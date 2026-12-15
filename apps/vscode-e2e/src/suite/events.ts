import type { RooCodeEventName as RooCodeEventNames } from "@roo-code/types"

// Local copy of the event names. These tests compile to CommonJS, and the CJS build of
// `@roo-code/types` fails to load (it requires `ai-sdk-provider-poe/code`, which is only
// exported under the "import" condition), so import nothing but types from that package.
// `satisfies` makes type checking fail if this list and the real enum differ.
const eventNames = {
	TaskCreated: "taskCreated",
	TaskStarted: "taskStarted",
	TaskCompleted: "taskCompleted",
	TaskAborted: "taskAborted",
	TaskFocused: "taskFocused",
	TaskUnfocused: "taskUnfocused",
	TaskActive: "taskActive",
	TaskInteractive: "taskInteractive",
	TaskResumable: "taskResumable",
	TaskIdle: "taskIdle",
	TaskPaused: "taskPaused",
	TaskUnpaused: "taskUnpaused",
	TaskSpawned: "taskSpawned",
	TaskDelegated: "taskDelegated",
	TaskDelegationCompleted: "taskDelegationCompleted",
	TaskDelegationResumed: "taskDelegationResumed",
	Message: "message",
	TaskModeSwitched: "taskModeSwitched",
	TaskAskResponded: "taskAskResponded",
	TaskUserMessage: "taskUserMessage",
	QueuedMessagesUpdated: "queuedMessagesUpdated",
	TaskTokenUsageUpdated: "taskTokenUsageUpdated",
	TaskToolFailed: "taskToolFailed",
	ModeChanged: "modeChanged",
	ProviderProfileChanged: "providerProfileChanged",
	CommandsResponse: "commandsResponse",
	ModesResponse: "modesResponse",
	ModelsResponse: "modelsResponse",
} satisfies { [K in keyof typeof RooCodeEventNames]: `${(typeof RooCodeEventNames)[K]}` }

export const RooCodeEventName = eventNames as unknown as typeof RooCodeEventNames
