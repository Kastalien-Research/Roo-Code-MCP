/**
 * Local copy of the `RooCodeEventName` members used by the e2e suites.
 *
 * The extension host cannot `require` the CommonJS build of `@roo-code/types`
 * (it pulls in an ESM-only subpath), so e2e code must only import types from it.
 * Each value is type-checked against the real enum member.
 */
import type { RooCodeEventName as Names } from "@roo-code/types"

type Used = "Message" | "TaskStarted" | "TaskCompleted" | "TaskAborted" | "TaskSpawned" | "TaskModeSwitched"

const values: { [K in Used]: `${(typeof Names)[K]}` } = {
	Message: "message",
	TaskStarted: "taskStarted",
	TaskCompleted: "taskCompleted",
	TaskAborted: "taskAborted",
	TaskSpawned: "taskSpawned",
	TaskModeSwitched: "taskModeSwitched",
}

export const RooCodeEventName = values as unknown as Pick<typeof Names, Used>
