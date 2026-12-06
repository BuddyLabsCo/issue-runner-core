import { randomUUID } from "node:crypto";
import {
  reportRetained,
  type TicketReport,
  type RetainedEvidence,
} from "./report.ts";
import type { LoadedProject } from "../config.ts";
import { TerminalConfirmations } from "./confirmations.ts";
import type {
  Tracker,
  CodeHost,
  Clock,
  OperatorIO,
  GitWorkspace,
  Ticket,
} from "./contracts.ts";
import type { CreateTabOptions, TerminalPlugin } from "../terminal.ts";
import type { AuditLog } from "../audit.ts";
import type { ImplementationProgress } from "../recovery.ts";
import {
  boundedOperation,
  cancellableOperation,
  cancellableSleep,
  externalRead,
  serializeOperator,
  TicketSkipped,
  OperatorCancelled,
} from "./operations.ts";
import { runBatch } from "./batch.ts";
import { runStandalone } from "./standalone.ts";
import { runParent } from "./parent.ts";
import { runDocumentation } from "./documentation.ts";
import {
  eligibleIssueNumbers,
  selectIssueBatch,
  type BatchTicket,
  type ReadOperation,
} from "./discovery.ts";
import { cachedViewer, type ViewerLookup } from "./viewer.ts";
import { runScope, runScopeId, type RunScope } from "./scope.ts";

export type RunId = string;

export interface RunContext {
  audit: AuditLog;
  readonly runId: RunId;
  ownershipId: string;
  scope: RunScope;
  inputHash: string;
  runArguments: readonly string[];
  clock: Clock;
  operator: OperatorIO;
  advance?: <T>(action: () => Promise<T>) => Promise<T>;
  confirmations?: TerminalConfirmations;
  git: GitWorkspace;
  terminal: TerminalPlugin;
  resumeManually: (
    options: Omit<CreateTabOptions, "env" | "signal">,
    command: string,
  ) => Promise<string | void>;
  enhancements?: Readonly<
    Record<string, import("../terminal.ts").EnhancementModule>
  >;
  signal?: AbortSignal;
  retained?: Map<string, ImplementationProgress | undefined>;
  reports?: TicketReport[];
  viewer?: ViewerLookup;
}

export type RunSetup = Omit<
  RunContext,
  "scope" | "inputHash" | "resumeManually" | "ownershipId"
>;

export interface RunSummary {
  runId?: RunId;
  outcome: "succeeded" | "no_work" | "incomplete" | "cancelled" | "failed";
  project: string;
  parentTicket: number;
  targetBranch: string;
  tickets?: TicketReport[];
  failure?: string;
  retainedEvidence?: RetainedEvidence[];
}

export interface RunOptions {
  project: string;
  selector: "parent" | "issue" | "document";
  parentTicket?: number;
  issueTicket?: number;
  autoMerge: boolean;
}

export async function runProject(
  options: RunOptions,
  loaded: LoadedProject,
  tracker: Tracker,
  codeHost: CodeHost,
  context: RunSetup,
): Promise<RunSummary> {
  const retained = new Map<string, ImplementationProgress | undefined>();
  let summary: RunSummary = {
    outcome: "incomplete",
    runId: context.runId,
    project: options.project,
    parentTicket: options.parentTicket ?? options.issueTicket ?? 0,
    targetBranch: loaded.config.targetBranch ?? "unresolved",
    tickets: [],
  };
  try {
    return (summary = await executeProject(
      options,
      loaded,
      tracker,
      codeHost,
      {
        ...context,
        retained,
        reports: summary.tickets!,
      },
      summary,
    ));
  } catch (error) {
    summary.outcome =
      error instanceof OperatorCancelled || context.signal?.aborted
        ? "cancelled"
        : "failed";
    const reason = error instanceof Error ? error.message : String(error);
    summary.failure = reason;
    return summary;
  } finally {
    reportRetained({ ...context, retained }, summary);
  }
}

async function executeProject(
  options: RunOptions,
  loaded: LoadedProject,
  tracker: Tracker,
  codeHost: CodeHost,
  context: RunSetup,
  summary: RunSummary,
): Promise<RunSummary> {
  const controller = new AbortController();
  const signal = context.signal
    ? AbortSignal.any([context.signal, controller.signal])
    : controller.signal;
  const confirmations = new TerminalConfirmations(context.operator, signal);
  const operator = serializeOperator(
    context.operator,
    controller,
    signal,
    confirmations,
  );
  const host = codeHost;
  codeHost = {
    resolveTargetBranch: (repository) => host.resolveTargetBranch(repository),
    observeBranch: (repository, branch) =>
      host.observeBranch(repository, branch),
    observePublication: (input, signal) =>
      host.observePublication(input, signal),
    observePullRequest: (input, signal) =>
      host.observePullRequest(input, signal),
    observeActionsRun: (input) => host.observeActionsRun(input),
    rerunFailedJobs: (input) => host.rerunFailedJobs(input),
    createPullRequest: (input) =>
      operator.advance(() => host.createPullRequest(input)),
    observeDelivery: (input, signal) => host.observeDelivery(input, signal),
    requestSquashMerge: (input) =>
      operator.advance(() => host.requestSquashMerge(input)),
  };
  const { clock, git, terminal } = context;
  context = {
    ...context,
    signal,
    operator,
    advance: (action) => operator.advance(action),
    confirmations,
    clock: {
      now: () => clock.now(),
      sleep: (ms) => cancellableSleep(clock, ms, signal),
    },
    git: {
      cleanupWorktree: (input) =>
        operator.advance(() => git.cleanupWorktree(input)),
      push: (worktree, branch, headSha) =>
        operator.advance(() => git.push(worktree, branch, headSha)),
      fetchTargetBranch: (checkout, branch) =>
        git.fetchTargetBranch(checkout, branch),
      inspect: (input) => git.inspect(input),
      createWorktree: (input) =>
        operator.advance(() => git.createWorktree(input)),
      withAgentEnvironment: (directory, action) =>
        operator.advance(() => git.withAgentEnvironment(directory, action)),
    },
    terminal: {
      createTab: (options) =>
        operator.advance(() =>
          boundedOperation(
            async () => {
              const tab = await terminal.createTab(options);
              return {
                handle: tab.handle,
                io: tab.io,
              };
            },
            `terminal createTab ${options.label}`,
            signal,
          ),
        ),
      execute: (tab, command) =>
        operator.advance(() =>
          cancellableOperation(() => terminal.execute(tab, command), signal),
        ),
      closeTab: (tab) =>
        operator.advance(() =>
          boundedOperation(
            () => terminal.closeTab(tab),
            "terminal closeTab; cleanup is unresolved",
            signal,
          ),
        ),
    },
  };
  const read: ReadOperation = (operation, target, action, settings) =>
    externalRead({
      ...context,
      ...settings,
      action: () => operator.advance(action),
      retryPolicy: loaded.config,
      event: (attempt) => ({
        timestamp: context.clock.now().toISOString(),
        runId: context.runId,
        project: options.project,
        parentTicket: options.parentTicket ?? 0,
        phase: settings?.phase ?? "discover",
        operation,
        target,
        attempt,
      }),
    });
  const shared = <T>(operation: Promise<T>): Promise<T> =>
    operation.catch((error: unknown) => {
      controller.abort(error);
      throw error;
    });
  const cached = cachedViewer(() =>
    read("read_viewer", "authenticated gh viewer", () =>
      tracker.readViewer(signal),
    ),
  );
  const viewer: ViewerLookup = {
    ...cached,
    read: () => shared(cached.read()),
  };
  context = { ...context, viewer };
  context.signal?.throwIfAborted();
  const targetBranch =
    loaded.config.targetBranch ??
    (await read("resolve_target_branch", loaded.config.repository, () =>
      codeHost.resolveTargetBranch(loaded.config.repository),
    ));
  if (!targetBranch.trim()) throw new Error("Target Branch must not be empty");
  summary.targetBranch = targetBranch;
  const scope = runScope(options, loaded, targetBranch);
  const scoped: RunContext = {
    ...context,
    scope,
    ownershipId: randomUUID(),
    inputHash: runScopeId(scope),
    resumeManually: (options, command) =>
      git.withAgentEnvironment(loaded.directory, async (env) => {
        // Manual takeover is independent of the cancelled Run signal.
        const tab = await boundedOperation(
          () => terminal.createTab({ ...options, env }),
          "Open manual takeover tab",
        );
        return boundedOperation(
          () => terminal.execute(tab.handle, command),
          "Resume native conversation",
        );
      }),
  };
  let base: Promise<string> | undefined;
  const fetchBase = () =>
    (base ??= shared(
      read("fetch_target_branch", targetBranch, () =>
        context.git.fetchTargetBranch(loaded.config.checkout, targetBranch),
      ),
    ));
  const attemptIssue = async (input: Parameters<typeof runStandalone>[0]) => {
    try {
      return await runStandalone(input);
    } catch (error) {
      if (error instanceof TicketSkipped) return summary;
      throw error;
    }
  };
  const trigger = loaded.config.workflow.docMaintainTriggerLabel;
  if (
    options.selector === "issue" &&
    options.issueTicket !== undefined &&
    !trigger
  )
    return attemptIssue({
      number: options.issueTicket,
      loaded,
      tracker,
      context: scoped,
      summary,
      read,
      fetchBase,
      codeHost,
      autoMerge: options.autoMerge,
    });
  let maintenancePending = false;
  const document = async (batch?: string, ownershipId = scoped.ownershipId) => {
    base = undefined;
    maintenancePending = Boolean(batch);
    const result = await runDocumentation({
      loaded,
      tracker,
      codeHost,
      context: { ...scoped, ownershipId },
      summary,
      read,
      fetchBase,
      autoMerge: options.autoMerge,
      ...(batch ? { batch } : {}),
    });
    maintenancePending &&= result.outcome !== "succeeded";
    return result;
  };
  if (options.selector === "document") return document();
  const selectBatch = (tickets?: BatchTicket[], eligible?: number[]) =>
    selectIssueBatch({
      tickets,
      loaded,
      tracker,
      context: scoped,
      read,
      targetBranch,
      ...(eligible ? { eligible } : {}),
      ...(options.issueTicket !== undefined
        ? { issueTicket: options.issueTicket }
        : {}),
    });
  const batch = (
    tickets: BatchTicket[],
    selection?: Awaited<ReturnType<typeof selectBatch>>,
  ) => {
    base = undefined;
    return runBatch({
      tickets,
      ...(selection ? { selection } : {}),
      loaded,
      tracker,
      context: scoped,
      read,
      summary,
      codeHost,
      fetchBase,
      autoMerge: options.autoMerge,
      options,
      controller,
      document,
    });
  };
  const readTicket = async (number: number) => {
    const ticket = await read("read_issue", `ticket:${number}`, () =>
      tracker.getTicket(loaded.config.repository, number),
    );
    if (
      ticket.number !== number ||
      (ticket.repository !== undefined &&
        ticket.repository.toLowerCase() !==
          loaded.config.repository.toLowerCase())
    )
      throw new Error("Unexpected Issue ownership");
    return ticket;
  };
  const pending = await selectBatch();
  if (pending.batch.length > 0) {
    const result = await batch(
      pending.documentation || options.selector === "parent"
        ? []
        : await Promise.all(pending.batch.map(readTicket)),
      pending,
    );
    if (result.outcome !== "succeeded" || options.issueTicket !== undefined)
      return result;
  }
  if (options.selector === "parent") {
    return runParent({
      repository: loaded.config.repository,
      parentTicket: summary.parentTicket,
      tracker,
      read,
      markers: loaded.config.tracker,
      viewer,
      signal,
      summary,
      recoveredBatch: pending.batch.length > 0 || pending.completedCheckpoint,
      eligibleIssues: (tickets) =>
        eligibleIssueNumbers({
          tickets,
          loaded,
          tracker,
          context: scoped,
          read,
        }),
      runBatch: async (tickets, eligible) => {
        const selection = await selectBatch(tickets, eligible);
        return {
          result: await batch(tickets, selection),
          selected: selection.batch,
        };
      },
      maintenancePending: () => maintenancePending,
    });
  }
  const tickets: Ticket[] = [];
  for (const number of options.issueTicket !== undefined
    ? [options.issueTicket]
    : loaded.config.issueList) {
    tickets.push(await readTicket(number));
  }
  const result = await batch(tickets);
  return {
    ...result,
    outcome:
      pending.batch.length > 0 && result.outcome === "no_work"
        ? "succeeded"
        : result.outcome,
  };
}
