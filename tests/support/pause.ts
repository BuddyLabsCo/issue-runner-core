import type { PauseAction } from "../../src/adapter.ts";
import type { TerminalConfirmations } from "../../src/run/confirmations.ts";

export function testPause(
  queue: TerminalConfirmations,
  message: string,
  signal?: AbortSignal,
  issueNumber?: number,
  allowedActions: readonly PauseAction[] = ["retry", "cancel"],
) {
  return queue.open(
    {
      scope:
        issueNumber === undefined
          ? { kind: "run" }
          : { kind: "issue", issue: { issueNumber } },
      message,
      reason: { code: "INTERVENTION_REQUIRED", message },
      operation: "test",
      openedAt: "2026-01-01T00:00:00.000Z",
      allowedActions,
    },
    signal,
  );
}
