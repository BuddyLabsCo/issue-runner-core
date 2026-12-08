import { randomUUID } from "node:crypto";
import {
  reportRetained,
  type TicketReport,
  type RetainedEvidence,
} from "./report.ts";
import type { LoadedProject } from "../config.ts";
import type { RepairPauseContext } from "./pause-context.ts";
import type { TerminalConfirmations } from "./confirmations.ts";
import type {
  Tracker,
  CodeHost,
  Clock,
  OperatorIO,
  GitWorkspace,
  Ticket,
} from "./contracts.ts";
import type { PlatformAdapter, RunIdentity } from "../adapter.ts";
import type { RunProgress } from "./status.ts";
import { ownSessions } from "../agent/conversation.ts";
import type { AuditLog } from "../audit.ts";
import type { ImplementationProgress } from "../recovery.ts";
import {
  cancellableSleep,
  externalRead,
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
  setRepairPauseContext?: (value: RepairPauseContext | undefined) => void;
  git: GitWorkspace;
  adapter: PlatformAdapter;
  manualAdapter: PlatformAdapter;
  signal?: AbortSignal;
  progress?: RunProgress;
  batchCompleted?: (
    completedIssues: readonly number[],
    message: string,
  ) => void;
  retained?: Map<string, ImplementationProgress | undefined>;
  reports?: TicketReport[];
  viewer?: ViewerLookup;
}

export type RunSetup = Omit<
  RunContext,
  "scope" | "inputHash" | "manualAdapter" | "ownershipId"
> & { controller: AbortController; onTargetBranch?(branch: string): void };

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

export function liveRunIdentity(
  options: RunOptions,
  repository: string,
  runId: RunId,
  startedAt: string,
): RunIdentity {
  return {
    runId,
    project: options.project,
    repository,
    selection:
      options.selector === "parent"
        ? { kind: "parent", issueNumber: options.parentTicket! }
        : options.selector === "issue"
          ? {
              kind: "issue",
              ...(options.issueTicket === undefined
                ? {}
                : { issueNumber: options.issueTicket }),
            }
          : { kind: "document" },
    autoMerge: options.autoMerge,
    startedAt,
  };
}

export async function runProject(
  options: RunOptions,
  loaded: LoadedProject,
  tracker: Tracker,
  codeHost: CodeHost,
  context: RunSetup,
): Promise<RunSummary> {
  const retained =
    context.progress?.retained ??
    new Map<string, ImplementationProgress | undefined>();
  let summary: RunSummary = {
    outcome: "incomplete",
    runId: context.runId,
    project: options.project,
    parentTicket: options.parentTicket ?? options.issueTicket ?? 0,
    targetBranch: loaded.config.targetBranch ?? "unresolved",
    tickets: context.progress?.reports ?? [],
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
      error instanceof OperatorCancelled ||
      (context.signal?.aborted && !context.controller.signal.aborted)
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
  const { controller, operator } = context;
  const signal = context.signal ?? controller.signal;
  const advance = <T>(action: () => Promise<T>) => operator.advance!(action);
  const issueAdvance = <T>(issueNumber: number, action: () => Promise<T>) =>
    operator.advance!(action, { kind: "issue", issue: { issueNumber } });
  // These writes can occur after an awaited eligibility read inside an operation.
  const tracking = tracker;
  tracker = {
    createLabel: (...args) => advance(() => tracking.createLabel(...args)),
    listLabelsPage: (...args) => tracking.listLabelsPage(...args),
    createMaintenanceTicket: (...args) =>
      advance(() => tracking.createMaintenanceTicket(...args)),
    closeTicket: (repository, number) =>
      issueAdvance(number, () => tracking.closeTicket(repository, number)),
    commentTicket: (repository, number, body) =>
      issueAdvance(number, () =>
        tracking.commentTicket(repository, number, body),
      ),
    getTicket: (...args) => tracking.getTicket(...args),
    listBlockersPage: (...args) => tracking.listBlockersPage(...args),
    readIssueStart: (...args) => tracking.readIssueStart(...args),
    readViewer: (...args) => tracking.readViewer(...args),
    reserveIssue: (...args) => tracking.reserveIssue(...args),
    getParent: (...args) => tracking.getParent(...args),
    readParentCompletion: (...args) => tracking.readParentCompletion(...args),
    closeParent: (...args) => advance(() => tracking.closeParent(...args)),
    discoverParent: (...args) => tracking.discoverParent(...args),
    listChildrenPage: (...args) => tracking.listChildrenPage(...args),
  };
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
    createPullRequest: (input) => advance(() => host.createPullRequest(input)),
    observeDelivery: (input, signal) => host.observeDelivery(input, signal),
    requestSquashMerge: (input) =>
      advance(() => host.requestSquashMerge(input)),
  };
  const { clock, git } = context;
  const adapter = ownSessions(context.adapter);
  context = {
    ...context,
    signal,
    operator,
    advance: (action) => advance(action),
    clock: {
      now: () => clock.now(),
      sleep: (ms, waitSignal = signal) =>
        cancellableSleep(clock, ms, waitSignal),
    },
    git: {
      cleanupWorktree: (input) => git.cleanupWorktree(input),
      push: (worktree, branch, headSha) =>
        advance(() => git.push(worktree, branch, headSha)),
      fetchTargetBranch: (checkout, branch) =>
        git.fetchTargetBranch(checkout, branch),
      inspect: (input) => git.inspect(input),
      createWorktree: (input) => advance(() => git.createWorktree(input)),
      withAgentEnvironment: (directory, action) =>
        advance(() => git.withAgentEnvironment(directory, action)),
    },
    adapter: {
      startSession: (options) =>
        advance(() => {
          options.signal.throwIfAborted();
          return adapter.startSession(options);
        }),
      resumeSession: (options) =>
        advance(() => {
          options.signal.throwIfAborted();
          return adapter.resumeSession(options);
        }),
      // NativeConversation admits the final evidence check and transport together.
      sendMessage: (handle, message) => adapter.sendMessage(handle, message),
      closeSession: (handle) => adapter.closeSession(handle, signal),
      ...(adapter.subscribeSessionEvents
        ? {
            subscribeSessionEvents: (handle, callback) =>
              adapter.subscribeSessionEvents!(handle, callback),
          }
        : {}),
      dispose: () => adapter.dispose(),
    },
  };
  const read: ReadOperation = (operation, target, action, settings) =>
    externalRead({
      ...context,
      ...settings,
      action: () => {
        if (settings?.gateExemption) return action();
        return (settings?.operator ?? operator).advance!(action);
      },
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
      if (!signal.aborted) controller.abort(error);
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
  context.onTargetBranch?.(targetBranch);
  const scope = runScope(options, loaded, targetBranch);
  const scoped: RunContext = {
    ...context,
    scope,
    ownershipId: randomUUID(),
    inputHash: runScopeId(scope),
    manualAdapter: adapter,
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
  ) {
    const result = await attemptIssue({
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
    if (result.outcome === "succeeded")
      context.batchCompleted?.([options.issueTicket], "Batch completed");
    return result;
  }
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
      project: summary.project,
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
    for (const ticket of tickets)
      context.progress?.discover(ticket.number, ticket.state === "closed");
    for (const number of selection?.batch ?? [])
      context.progress?.discover(number);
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
      onDiscovery: (tickets) => {
        for (const ticket of tickets)
          context.progress?.discover(ticket.number, ticket.state === "closed");
      },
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
  if (options.issueTicket !== undefined)
    return batch([await readTicket(options.issueTicket)]);
  return runIssueList(loaded.config.issueList, readTicket, batch, selectBatch);
}

async function runIssueList(
  numbers: number[],
  readTicket: (number: number) => Promise<Ticket>,
  batch: (
    tickets: Ticket[],
    selection: Awaited<ReturnType<typeof selectIssueBatch>>,
  ) => Promise<RunSummary>,
  selectBatch: (tickets: Ticket[]) => ReturnType<typeof selectIssueBatch>,
): Promise<RunSummary> {
  while (true) {
    const tickets: Ticket[] = [];
    for (const number of numbers) tickets.push(await readTicket(number));
    const selection = await selectBatch(tickets);
    const result = await batch(tickets, selection);
    if (result.outcome !== "succeeded")
      return selection.deliveredWork && result.outcome === "no_work"
        ? { ...result, outcome: "succeeded" }
        : result;
  }
}
