import type { RooCodeEventName as Events } from "@roo-code/types"

// The suites must not import runtime values from `@roo-code/types`: the test runner
// loads its CommonJS build, which `require()`s `ai-sdk-provider-poe/code`, and that
// subpath only has an `import` export condition. Type-only imports are fine.

// `value` only accepts the string that the real enum member holds.
const event = <K extends keyof typeof Events>(value: `${(typeof Events)[K]}`) => value as (typeof Events)[K]

export const RooCodeEventName = {
	Message: event<"Message">("message"),
	TaskAborted: event<"TaskAborted">("taskAborted"),
	TaskCompleted: event<"TaskCompleted">("taskCompleted"),
	TaskModeSwitched: event<"TaskModeSwitched">("taskModeSwitched"),
	TaskSpawned: event<"TaskSpawned">("taskSpawned"),
	TaskStarted: event<"TaskStarted">("taskStarted"),
} as const
