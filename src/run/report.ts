import { existsSync } from "node:fs";
import { executionCheckpointPath } from "../recovery.ts";
import type { RunSetup, RunSummary } from "./run.ts";
import type { runStandalone } from "./standalone.ts";
import {
  OperatorCancelled,
  sanitizePauseText,
  TicketSkipped,
  supervisedAuditWrite,
} from "./operations.ts";
import type { AuditLog } from "../audit.ts";
import type { TerminalConfirmations } from "./confirmations.ts";
import type { Clock, OperatorIO } from "./contracts.ts";

export interface TicketReport {
  ticket: number;
  kind: "delivery" | "maintenance";
  status:
    | "completed"
    | "PR ready"
    | "no_change"
    | "no_work"
    | "incomplete"
    | "cancelled"
    | "failed";
  pullRequest: number | null;
  pullRequestUrl: string | null;
  pullRequestTitle: string | null;
  detail: string;
  retainedWorktrees: string[];
}

export interface RetainedEvidence {
  ticket?: number;
  executionId?: string;
  recordedBranches: string[];
  worktrees: string[];
  paths: string[];
}

export async function reportTicket(
  input: Parameters<typeof runStandalone>[0],
  execute: (
    input: Parameters<typeof runStandalone>[0],
    report: TicketReport,
  ) => Promise<RunSummary>,
): Promise<RunSummary> {
  const report: TicketReport = {
    ticket: input.number,
    kind: input.documentation ? "maintenance" : "delivery",
    status: "incomplete",
    pullRequest: null,
    pullRequestUrl: null,
    pullRequestTitle: null,
    detail: "Delivery remains incomplete",
    retainedWorktrees: [],
  };
  input.context.reports?.push(report);
  const executionFile = executionCheckpointPath(
    input.loaded.directory,
    input.context.inputHash,
    input.number,
    input.documentation,
  );
  input.context.progress?.executionPaths.set(input.number, executionFile);
  let deferred = false;
  const capture = async (action: () => Promise<RunSummary>) => {
    let result: RunSummary | undefined;
    deferred = false;
    try {
      result = await action();
      report.status =
        result.outcome === "succeeded" ? "completed" : result.outcome;
      return result;
    } catch (error) {
      report.status =
        error instanceof TicketSkipped
          ? "incomplete"
          : error instanceof OperatorCancelled || input.context.signal?.aborted
            ? "cancelled"
            : "failed";
      report.detail = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      if (!deferred) input.context.progress?.settled.add(report);
      if (input.documentation && result?.outcome === "succeeded")
        input.context.progress?.maintenanceCleanup.add(input.number);
      const progress = input.context.retained?.get(executionFile);
      const publication = progress?.publication;
      report.pullRequest = publication?.pullRequest?.number ?? null;
      report.pullRequestUrl = publication?.pullRequest?.url ?? null;
      report.pullRequestTitle = publication?.pullRequest
        ? publication.title
        : null;
      const resources = progress
        ? [
            progress,
            ...(publication?.ciRepair?.attempts ?? []),
            ...(publication?.conflictRepair?.attempts ?? []),
          ]
        : [];
      report.retainedWorktrees = resources
        .map((resource) => resource.worktree)
        .filter(existsSync);
      if (
        progress?.result?.outcome === "no_change" &&
        result &&
        (input.documentation || result.outcome !== "succeeded")
      )
        report.status = "no_change";
      else if (
        result?.outcome === "incomplete" &&
        publication?.phase === "checks_ready"
      )
        report.status = "PR ready";
    }
  };
  return capture(() =>
    execute(
      {
        ...input,
        ...(input.deferIntegration
          ? {
              deferIntegration: (pullRequest, complete) => {
                deferred = true;
                input.deferIntegration!(pullRequest, () => capture(complete));
              },
            }
          : {}),
      },
      report,
    ),
  );
}

export function reportRetained(context: RunSetup, summary: RunSummary): void {
  for (const report of summary.tickets ?? [])
    report.retainedWorktrees = report.retainedWorktrees.filter(existsSync);
  for (const [snapshot, progress] of context.retained ?? []) {
    const repairs = [
      ...(progress?.publication?.ciRepair?.attempts ?? []),
      ...(progress?.publication?.conflictRepair?.attempts ?? []),
    ];
    const resources = progress ? [progress, ...repairs] : [];
    const stages = [
      ...resources,
      progress?.noChange?.review,
      progress?.noChange?.fix,
      ...(progress?.reviews ?? []).flatMap((round) => [round, round.fix]),
    ];
    const paths = [
      snapshot,
      `${snapshot}.tmp`,
      ...resources.map((resource) => resource.worktree),
      ...(progress?.manualProbe
        ? [progress.manualProbe.path, `${progress.manualProbe.path}.tmp`]
        : []),
      ...stages.flatMap((stage) =>
        [
          stage?.probe?.path,
          stage?.invocation?.path,
          ...(stage?.superseded ?? []),
        ]
          .filter((file) => file !== undefined)
          .flatMap((file) => [file, `${file}.tmp`]),
      ),
      ...(progress?.reviews ?? []).flatMap((round) => [
        round.findings,
        `${round.findings}.tmp`,
      ]),
      ...(progress?.noChange?.review
        ? [
            progress.noChange.review.findings,
            `${progress.noChange.review.findings}.tmp`,
          ]
        : []),
    ].filter(existsSync);
    if (paths.length === 0) continue;
    (summary.retainedEvidence ??= []).push({
      ...(progress
        ? { ticket: progress.ticket, executionId: progress.execution_id }
        : {}),
      recordedBranches: resources.map((resource) => resource.branch),
      worktrees: resources
        .map((resource) => resource.worktree)
        .filter(existsSync),
      paths: paths.filter(
        (file) => !resources.some((resource) => resource.worktree === file),
      ),
    });
  }
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

// Align the visible PR text before wrapping it in an OSC 8 hyperlink.
function hyperlink(target: string, text: string): string {
  return `\u001b]8;;${target}\u001b\\${text}\u001b]8;;\u001b\\`;
}

function pullRequestCell(ticket: TicketReport): {
  text: string;
  target?: string;
} {
  if (ticket.pullRequest === null) return { text: "-" };
  return {
    text: `#${ticket.pullRequest}`,
    ...(ticket.pullRequestUrl === null
      ? {}
      : { target: ticket.pullRequestUrl }),
  };
}

function table(tickets: TicketReport[]): string[] {
  const rows = tickets.map((ticket) => {
    const pullRequest = pullRequestCell(ticket);
    const detail = oneLine(
      sanitizePauseText(ticket.pullRequestTitle ?? ticket.detail),
    );
    return {
      cells: [
        String(ticket.ticket),
        ticket.status,
        pullRequest.text,
        ticket.kind === "maintenance" && ticket.pullRequest === null
          ? `Documentation: ${detail}`
          : detail,
      ] as const,
      pullRequestTarget: pullRequest.target,
    };
  });
  const headings = ["Issue", "Status", "PR", "Detail"];
  const widths = headings.map((heading, column) =>
    Math.max(heading.length, ...rows.map((row) => row.cells[column]!.length)),
  );
  const render = (cells: readonly string[], target?: string) =>
    cells
      .map((value, column) => {
        const padded =
          column === cells.length - 1 ? value : value.padEnd(widths[column]!);
        return column === 2 && target !== undefined
          ? hyperlink(target, padded)
          : padded;
      })
      .join("  ");
  return [
    render(headings),
    render(widths.map((width) => "-".repeat(width))),
    ...rows.map((row) => render(row.cells, row.pullRequestTarget)),
  ];
}

export async function recordRunCompletion(
  summary: RunSummary,
  {
    audit,
    clock,
    control,
    operator,
    signal,
    externalSignal,
  }: {
    audit: AuditLog;
    clock: Pick<Clock, "now">;
    control: TerminalConfirmations;
    operator: OperatorIO;
    signal: AbortSignal;
    externalSignal: AbortSignal | undefined;
  },
): Promise<void> {
  const writeFinal = () =>
    audit.append({
      timestamp: clock.now().toISOString(),
      runId: control.runId,
      project: summary.project,
      parentTicket: summary.parentTicket,
      phase: "complete",
      operation: "run",
      target: summary.targetBranch,
      attempt: 1,
      result: summary.outcome,
      error: null,
    });
  const bestEffort = () =>
    writeFinal().catch((error: unknown) =>
      operator.write(`Final audit write failed: ${String(error)}`),
    );
  const writeAllowed = !externalSignal?.aborted;
  if (!signal.aborted) await supervisedAuditWrite(writeFinal, operator, signal);
  // Cancellation or a shared fault has invalidated all further Pauses.
  else if (writeAllowed) await bestEffort();

  if (
    summary.outcome !== "cancelled" &&
    (control.cancellationRequested || externalSignal?.aborted)
  ) {
    summary.outcome = "cancelled";
    summary.failure = "operator cancelled";
    // A successful append may already have recorded the earlier delivery outcome.
    if (writeAllowed) await bestEffort();
  }
  control.finish(summary.outcome === "cancelled" || externalSignal?.aborted);
}

export function renderRunReport(summary: RunSummary): string {
  const tickets = summary.tickets ?? [];
  const lines =
    tickets.length === 0 ? ["No issues processed."] : table(tickets);
  if (summary.outcome === "failed") {
    lines.push(
      "",
      "Run failed:",
      ...sanitizePauseText(summary.failure ?? "Unknown failure")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => `- ${line}`),
    );
  }
  const evidence = summary.retainedEvidence ?? [];
  const worktrees = [
    ...new Set([
      ...tickets.flatMap((ticket) => ticket.retainedWorktrees),
      ...evidence.flatMap((entry) => entry.worktrees),
    ]),
  ];
  if (worktrees.length > 0)
    lines.push(
      "",
      "Retained Worktrees:",
      ...worktrees.map((file) => `- ${file}`),
    );
  if (summary.outcome === "cancelled") lines.push("", "Run cancelled.");
  return lines.join("\n");
}
