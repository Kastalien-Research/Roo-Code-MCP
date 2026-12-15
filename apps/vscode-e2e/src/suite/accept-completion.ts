import type { RooCodeAPI, RooCodeEventName } from "@roo-code/types"

// Not part of the public API; reached at runtime because nothing public can answer this ask.
type ApiInternals = {
	sidebarProvider: { getCurrentTask(): { taskId: string; approveAsk(): void } | undefined }
}

/**
 * A task emits `TaskCompleted` only after its `completion_result` ask is answered with "yes".
 * Auto-approval does not cover that ask, and `pressPrimaryButton()` starts a new task instead,
 * so answer it here. Without this every `waitUntilCompleted` times out.
 */
export function acceptCompletionResults(api: RooCodeAPI, messageEvent: RooCodeEventName.Message) {
	api.on(messageEvent, ({ taskId, message }) => {
		if (message.type !== "ask" || message.ask !== "completion_result" || message.partial) {
			return
		}

		const task = (api as unknown as ApiInternals).sidebarProvider.getCurrentTask()

		if (task?.taskId === taskId) {
			task.approveAsk()
		}
	})
}
