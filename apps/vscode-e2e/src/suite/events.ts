import type { RooCodeEventName as Events } from "@roo-code/types"

/**
 * The event names the tests subscribe to.
 *
 * Import `@roo-code/types` as types only in this package. A value import loads
 * its CommonJS bundle in the test host, which fails on a dependency that is
 * published for `import` only (`ai-sdk-provider-poe/code`). The casts stop
 * compiling if a value here drifts from the enum.
 */
export const RooCodeEventName = {
	Message: "message" as Events.Message,
	TaskAborted: "taskAborted" as Events.TaskAborted,
	TaskCompleted: "taskCompleted" as Events.TaskCompleted,
	TaskModeSwitched: "taskModeSwitched" as Events.TaskModeSwitched,
	TaskSpawned: "taskSpawned" as Events.TaskSpawned,
	TaskStarted: "taskStarted" as Events.TaskStarted,
}
