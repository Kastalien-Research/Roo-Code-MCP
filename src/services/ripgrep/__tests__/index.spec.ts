// npx vitest run src/services/ripgrep/__tests__/index.spec.ts

import * as path from "node:path"

import { fileExistsAtPath } from "../../../utils/fs"
import { getBinPath, truncateLine } from "../index"

vi.mock("../../../utils/fs", () => ({ fileExistsAtPath: vi.fn() }))

describe("Ripgrep binary lookup", () => {
	const appRoot = path.resolve("vscode-app")
	const binary = process.platform === "win32" ? "rg.exe" : "rg"

	it.each([
		["the legacy package", ["node_modules.asar.unpacked", "@vscode", "ripgrep", "bin"]],
		[
			"the unpacked universal package",
			[
				"node_modules.asar.unpacked",
				"@vscode",
				"ripgrep-universal",
				"bin",
				`${process.platform}-${process.arch}`,
			],
		],
		[
			"the universal package in node_modules",
			["node_modules", "@vscode", "ripgrep-universal", "bin", `${process.platform}-${process.arch}`],
		],
	])("finds the executable in %s", async (_layout, segments) => {
		const expected = path.join(appRoot, ...segments, binary)
		vi.mocked(fileExistsAtPath).mockImplementation(async (candidate) => candidate === expected)

		await expect(getBinPath(appRoot)).resolves.toBe(expected)
	})
})

describe("Ripgrep line truncation", () => {
	// The default MAX_LINE_LENGTH is 500 in the implementation
	const MAX_LINE_LENGTH = 500

	it("should truncate lines longer than MAX_LINE_LENGTH", () => {
		const longLine = "a".repeat(600) // Line longer than MAX_LINE_LENGTH
		const truncated = truncateLine(longLine)

		expect(truncated).toContain("[truncated...]")
		expect(truncated.length).toBeLessThan(longLine.length)
		expect(truncated.length).toEqual(MAX_LINE_LENGTH + " [truncated...]".length)
	})

	it("should not truncate lines shorter than MAX_LINE_LENGTH", () => {
		const shortLine = "Short line of text"
		const truncated = truncateLine(shortLine)

		expect(truncated).toEqual(shortLine)
		expect(truncated).not.toContain("[truncated...]")
	})

	it("should correctly truncate a line at exactly MAX_LINE_LENGTH characters", () => {
		const exactLine = "a".repeat(MAX_LINE_LENGTH)
		const exactPlusOne = exactLine + "x"

		// Should not truncate when exactly MAX_LINE_LENGTH
		expect(truncateLine(exactLine)).toEqual(exactLine)

		// Should truncate when exceeding MAX_LINE_LENGTH by even 1 character
		expect(truncateLine(exactPlusOne)).toContain("[truncated...]")
	})

	it("should handle empty lines without errors", () => {
		expect(truncateLine("")).toEqual("")
	})

	it("should allow custom maximum length", () => {
		const customLength = 100
		const line = "a".repeat(customLength + 50)

		const truncated = truncateLine(line, customLength)

		expect(truncated.length).toEqual(customLength + " [truncated...]".length)
		expect(truncated).toContain("[truncated...]")
	})
})
