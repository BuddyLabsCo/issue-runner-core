import type {
  IssueOutcome,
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

function reportOutcome(
  report: TicketReport | undefined,
  progress: ImplementationProgress | undefined,
  unfinishedCleanup?: RunSummary,
): IssueOutcome {
  if (unfinishedCleanup)
    return unfinishedCleanup.outcome === "failed" ? "failed" : "incomplete";
  if (!report) return "incomplete";
  if (report.status === "PR ready") return "pr_ready";
  if (
    report.status === "completed" &&
    progress?.result?.outcome === "no_change"
  )
    return "no_change";
  return report.status;
}

// Project workflow facts, not a second execution state machine.
export class RunProgress {
  readonly retained = new Map<string, ImplementationProgress | undefined>();
  readonly reports: TicketReport[] = [];
  readonly settled = new Set<TicketReport>();
  readonly executionPaths = new Map<number, string>();
  readonly maintenanceCleanup = new Set<number>();
  readonly repairs = new Map<number, RepairPauseContext>();
  private readonly known = new Map<number, IssueStatus>();

  discover(
    number: number,
    closed = false,
    kind: IssueStatus["kind"] = "delivery",
  ): void {
    if (!Number.isSafeInteger(number) || number <= 0) return;
    if (!this.reports.some((report) => report.ticket === number))
      this.known.set(number, {
        issue: { issueNumber: number },
        kind,
        phase: closed ? "completed" : "pending",
        ...(closed
          ? {
              outcome:
                kind === "maintenance"
                  ? ("completed" as const)
                  : ("no_work" as const),
            }
          : {}),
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
    const reports = new Map(
      this.reports.map((report) => [report.ticket, report]),
    );
    for (const number of new Set([
      ...reports.keys(),
      ...this.maintenanceCleanup,
    ])) {
      const report = reports.get(number);
      const progress = this.retained.get(this.executionPaths.get(number) ?? "");
      const repair = this.repairs.get(number);
      const activeRepair = repair?.progress === progress ? repair : undefined;
      const { issue, references } = issuePauseContext(
        number,
        progress,
        activeRepair,
      );
      const cleaning = this.maintenanceCleanup.has(number);
      const done =
        final !== undefined ||
        (report && this.settled.has(report) && !cleaning);
      const unfinishedCleanup = cleaning ? final?.summary : undefined;
      const detail = unfinishedCleanup
        ? (unfinishedCleanup.failure ??
          "Maintenance cleanup remains incomplete")
        : report?.detail;
      issues.set(number, {
        issue,
        kind: report?.kind ?? "maintenance",
        phase: done
          ? "completed"
          : cleaning
            ? "cleanup"
            : activeRepair
              ? "agent"
              : phaseOf(progress),
        ...(references.pullRequest
          ? { pullRequest: references.pullRequest }
          : {}),
        ...(done
          ? {
              outcome: reportOutcome(report, progress, unfinishedCleanup),
              ...(detail ? { detail: sanitizePauseText(detail) } : {}),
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
