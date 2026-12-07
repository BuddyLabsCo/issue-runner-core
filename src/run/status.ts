import type {
  IssuePhase,
  IssueStatus,
  RunIdentity,
  RunStatus,
} from "../adapter.ts";
import type { ImplementationProgress } from "../recovery.ts";
import type { TerminalConfirmations } from "./confirmations.ts";
import { issuePauseContext, type RepairPauseContext } from "./pause-context.ts";
import type { TicketReport } from "./report.ts";
import type { RunSummary } from "./run.ts";
import { sanitizePauseText } from "./operations.ts";

function phaseOf(progress: ImplementationProgress | undefined): IssuePhase {
  if (!progress) return "preparing";
  if (
    progress.cleanup ||
    progress.publication?.phase === "delivered" ||
    progress.noChange?.delivery?.phase === "delivered"
  )
    return "cleanup";
  if (
    [
      "probing",
      "implementing",
      "documenting",
      "reviewing",
      "fixing_review",
      "repairing_ci",
      "repairing_conflict",
    ].includes(progress.phase)
  )
    return "agent";
  switch (progress.publication?.phase) {
    case "pr_created":
    case "checks_failed":
      return "waiting_for_ci";
    case "checks_ready":
    case "pending_merge":
    case "merge_requested":
    case "merged":
      return "waiting_for_merge";
    case "pending_push":
    case "pushed":
    case "pending_pr":
      return "publishing";
  }
  return progress.phase === "reserved" || progress.phase === "worktree_created"
    ? "preparing"
    : "publishing";
}

// Project workflow facts, not a second execution state machine.
export class RunProgress {
  readonly retained = new Map<string, ImplementationProgress | undefined>();
  readonly reports: TicketReport[] = [];
  readonly settled = new Set<TicketReport>();
  readonly repairs = new Map<number, RepairPauseContext>();
  private readonly known = new Map<number, IssueStatus>();

  discover(
    number: number,
    closed = false,
    kind: IssueStatus["kind"] = "delivery",
  ): void {
    if (!Number.isSafeInteger(number) || number <= 0) return;
    const existing = this.known.get(number);
    if (!existing || (closed && existing.phase === "pending"))
      this.known.set(number, {
        issue: { issueNumber: number },
        kind,
        phase: closed ? "completed" : "pending",
        ...(closed ? { outcome: "no_work" as const } : {}),
      });
  }

  snapshot(
    run: RunIdentity,
    control: TerminalConfirmations,
    signal: AbortSignal,
    logPath: string | null,
    final?: { summary: RunSummary; finishedAt: string },
  ): RunStatus {
    const issues = new Map(this.known);
    for (const report of this.reports) {
      const progress = [...this.retained.values()]
        .reverse()
        .find(
          (saved) =>
            saved?.ticket === report.ticket &&
            (saved.purpose === "documentation") ===
              (report.kind === "maintenance"),
        );
      const repair = this.repairs.get(report.ticket);
      const activeRepair = repair?.progress === progress ? repair : undefined;
      const { issue, references } = issuePauseContext(
        report.ticket,
        progress,
        activeRepair,
      );
      const done = this.settled.has(report) || final !== undefined;
      const pullRequest =
        references.pullRequest ??
        (report.pullRequest !== null && report.pullRequestUrl !== null
          ? {
              number: report.pullRequest,
              url: report.pullRequestUrl,
              ...(report.pullRequestTitle
                ? { title: report.pullRequestTitle }
                : {}),
            }
          : undefined);
      issues.set(report.ticket, {
        issue,
        kind: report.kind,
        phase: done ? "completed" : activeRepair ? "agent" : phaseOf(progress),
        ...(pullRequest ? { pullRequest } : {}),
        ...(done
          ? {
              outcome:
                report.status === "PR ready"
                  ? "pr_ready"
                  : report.status === "completed" &&
                      progress?.result?.outcome === "no_change"
                    ? "no_change"
                    : report.status,
              detail: sanitizePauseText(report.detail),
            }
          : {}),
      });
    }
    const pauses = control.pauses;
    return structuredClone({
      run,
      state: final
        ? "completed"
        : signal.aborted
          ? "cancelling"
          : pauses.some(({ scope }) => scope.kind === "run")
            ? "paused"
            : "running",
      issues: [...issues.values()],
      pauses,
      ...(logPath ? { logPath } : {}),
      ...(final
        ? {
            outcome: final.summary.outcome,
            finishedAt: final.finishedAt,
            retainedEvidence: (final.summary.retainedEvidence ?? []).map(
              ({ ticket, ...entry }) => ({
                ...(ticket !== undefined ? { issueNumber: ticket } : {}),
                ...entry,
              }),
            ),
            ...(final.summary.failure
              ? {
                  failure: {
                    code: "RUN_FAILED",
                    message: sanitizePauseText(final.summary.failure),
                  },
                }
              : {}),
          }
        : {}),
    });
  }
}
