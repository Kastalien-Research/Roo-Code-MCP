import * as path from "path"
import * as os from "os"
import * as fs from "fs/promises"

import { runTests } from "@vscode/test-electron"

async function main() {
	// Everything VS Code and the extension persist or read globally lives here,
	// so none of the user's skills, rules, modes or settings can reach a run.
	// The name is short because macOS limits the length of VS Code's IPC socket
	// path, which is inside the user data directory.
	const isolated = await fs.mkdtemp(path.join(os.tmpdir(), "roo-e2e-"))
	let testWorkspace: string | undefined

	try {
		// The folder containing the Extension Manifest package.json
		// Passed to `--extensionDevelopmentPath`
		const extensionDevelopmentPath = path.resolve(__dirname, "../../../src")

		// The path to the extension test script
		// Passed to --extensionTestsPath
		const extensionTestsPath = path.resolve(__dirname, "./suite/index")

		// Create a temporary workspace folder for tests
		testWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-workspace-"))

		const home = path.join(isolated, "home")
		await fs.mkdir(home)

		// Resolved before HOME changes.
		process.env.RIPGREP_CONFIG_PATH ??= path.join(os.homedir(), ".claude/ripgreprc")

		// runTests() merges process.env into what it is given, so variables that
		// could point back at the user's configuration are removed from both.
		for (const name of Object.keys(process.env)) {
			if (/^(ROO_|XDG_)/.test(name)) {
				delete process.env[name]
			}
		}

		// Get test filter from command line arguments or environment variable
		// Usage examples:
		// - npm run test:e2e -- --grep "write-to-file"
		// - TEST_GREP="apply-diff" npm run test:e2e
		// - TEST_FILE="task.test.js" npm run test:e2e
		const testGrep = process.argv.find((arg, i) => process.argv[i - 1] === "--grep") || process.env.TEST_GREP
		const testFile = process.argv.find((arg, i) => process.argv[i - 1] === "--file") || process.env.TEST_FILE

		// Pass test filters as environment variables to the test runner
		const extensionTestsEnv = {
			...process.env,
			HOME: home,
			USERPROFILE: home,
			ROO_E2E_HOME: home,
			...(testGrep && { TEST_GREP: testGrep }),
			...(testFile && { TEST_FILE: testFile }),
		}

		// Download VS Code, unzip it and run the integration test
		await runTests({
			extensionDevelopmentPath,
			extensionTestsPath,
			launchArgs: [
				testWorkspace,
				`--user-data-dir=${path.join(isolated, "u")}`,
				`--extensions-dir=${path.join(isolated, "x")}`,
				// Keep VS Code from reading the login shell's environment or the
				// keychain, neither of which belongs to the isolated HOME.
				"--force-disable-user-env",
				"--use-inmemory-secretstorage",
				"--use-mock-keychain",
			],
			extensionTestsEnv,
			version: process.env.VSCODE_VERSION || "1.101.2",
		})
	} catch (error) {
		console.error("Failed to run tests", error)
		process.exitCode = 1
	} finally {
		for (const directory of [testWorkspace, isolated]) {
			if (directory) {
				await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 })
			}
		}
	}
}

main()
