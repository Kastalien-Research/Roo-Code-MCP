import * as os from "os"
import * as path from "path"
import Mocha from "mocha"
import { glob } from "glob"
import * as vscode from "vscode"

import type { RooCodeAPI, RooCodeSettings } from "@roo-code/types"

import { sleep, waitFor } from "./utils"

/**
 * Set the provider for the tests and make sure the extension kept the API key.
 *
 * During startup the code index rereads all secrets, and a read that began
 * before the key was stored can finish afterwards and drop it from the cache,
 * so every request is then refused with a 401. `getConfiguration()` omits
 * secrets, hence the look at the provider itself.
 */
async function configureProvider(api: RooCodeAPI) {
	const key = process.env.OPENROUTER_API_KEY

	if (!key) {
		throw new Error("OPENROUTER_API_KEY is not set")
	}

	const { sidebarProvider } = api as unknown as { sidebarProvider: { getValues(): RooCodeSettings } }

	await waitFor(async () => {
		await api.setConfiguration({
			apiProvider: "openrouter" as const,
			openRouterApiKey: key,
			openRouterModelId: "openai/gpt-4.1",
		})

		// Give a reread that is already under way time to finish.
		await sleep(2_000)
		return sidebarProvider.getValues().openRouterApiKey === key
	})
}

/** Refuse to run if the user's own configuration could reach the tests. */
function assertIsolated(api: RooCodeAPI) {
	const home = os.homedir()

	if (!process.env.ROO_E2E_HOME || home !== process.env.ROO_E2E_HOME) {
		throw new Error("The test host's home directory is not isolated; start the tests with runTest")
	}

	const { sidebarProvider } = api as unknown as {
		sidebarProvider: { getSkillsManager(): { getAllSkills(): unknown[] } | undefined }
	}

	const skills = sidebarProvider.getSkillsManager()?.getAllSkills()

	if (skills?.length !== 0) {
		throw new Error(`Expected no skills in the isolated home, found ${skills?.length ?? "no skills manager"}`)
	}

	console.log(`Isolated home: ${home} (0 skills)`)
}

export async function run() {
	const extension = vscode.extensions.getExtension<RooCodeAPI>("RooVeterinaryInc.roo-cline")

	if (!extension) {
		throw new Error("Extension not found")
	}

	const api = extension.isActive ? extension.exports : await extension.activate()

	await vscode.commands.executeCommand("roo-cline.SidebarProvider.focus")
	await waitFor(() => api.isReady())
	assertIsolated(api)
	await configureProvider(api)

	globalThis.api = api

	const mochaOptions: Mocha.MochaOptions = {
		ui: "tdd",
		timeout: 20 * 60 * 1_000, // 20m
	}

	if (process.env.TEST_GREP) {
		mochaOptions.grep = process.env.TEST_GREP
		console.log(`Running tests matching pattern: ${process.env.TEST_GREP}`)
	}

	const mocha = new Mocha(mochaOptions)
	const cwd = path.resolve(__dirname, "..")

	let testFiles: string[]

	if (process.env.TEST_FILE) {
		const specificFile = process.env.TEST_FILE.endsWith(".js")
			? process.env.TEST_FILE
			: `${process.env.TEST_FILE}.js`

		testFiles = await glob(`**/${specificFile}`, { cwd })
		console.log(`Running specific test file: ${specificFile}`)
	} else {
		testFiles = await glob("**/**.test.js", { cwd })
	}

	if (testFiles.length === 0) {
		throw new Error(`No test files found matching criteria: ${process.env.TEST_FILE || "all tests"}`)
	}

	testFiles.forEach((testFile) => mocha.addFile(path.resolve(cwd, testFile)))

	return new Promise<void>((resolve, reject) =>
		mocha.run((failures) => (failures === 0 ? resolve() : reject(new Error(`${failures} tests failed.`)))),
	)
}
