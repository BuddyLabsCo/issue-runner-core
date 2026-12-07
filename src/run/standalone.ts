import { randomUUID } from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import type { LoadedProject } from "../config.ts";
import { integrateImplementation } from "./integration.ts";
import {
  checkpointVersion,
  executionCheckpointPath,
  saveProgress,
  saveDispatchProgress,
  type ImplementationProgress,
} from "../recovery.ts";
import { runIssueStage, type IssueStageContext } from "../agent/stage.ts";
import { executionPrompt } from "../prompts/implement.ts";
import { reviewImplementation, verifiedImplementation } from "./review.ts";
import { verifyHandoffWorkspace, verifyWorkspace } from "./verification.ts";
import { parsePRExecution } from "../agent/handoff.ts";
import type {
  CodeHost,
  PullRequestIdentity,
  Ticket,
  Tracker,
  ViewerIdentity,
} from "./contracts.ts";
import { publishImplementation } from "./publication.ts";
import { recoveringRead, restoreExecution } from "./execution-recovery.ts";
import { cleanupExecution, executionAdapter } from "./cleanup.ts";
import type { RunContext, RunSummary } from "./run.ts";
import { viewerOf } from "./viewer.ts";
import type { TicketReport } from "./report.ts";
import { runWithManualHandoff, type ManualHandoff } from "./manual-handoff.ts";
import { hasOpenBlocker, readChildren } from "./discovery.ts";
import { startIssue } from "./issue-start.ts";
import { scopeIssue } from "./pause-context.ts";
import { completeNoChange } from "./no-change.ts";
import type { ReadOperation } from "./discovery.ts";
import { OperationStopped, OperatorCancelled, RunFault } from "./operations.ts";

export async function runStandalone(input: {
  number: number;
  documentation?: boolean;
  parentTicket?: number;
  loaded: LoadedProject;
  tracker: Tracker;
  context: RunContext;
  summary: RunSummary;
  read: ReadOperation;
  fetchBase: () => Promise<string>;
  codeHost: CodeHost;
  autoMerge: boolean;
  onDelivery?: (labels: string[]) => void;
  deferIntegration?: (
    pr: PullRequestIdentity,
    complete: () => Promise<RunSummary>,
  ) => void;
}): Promise<RunSummary> {
  try {
    return await runWithManualHandoff(scopeIssue(input), executeStandalone);
  } finally {
    input.context.confirmations?.invalidateIssue(input.number);
  }
}

async function executeStandalone(
  input: Parameters<typeof runStandalone>[0],
  report: TicketReport,
  restarting: boolean,
  handoff: ManualHandoff,
): Promise<RunSummary> {
  const { number, loaded, tracker, summary } = input;
  const purpose = input.documentation ? "documentation" : "implement";
  let execution: ImplementationProgress | undefined;
  const context = input.context;
  const read = recoveringRead({
    read: input.read,
    current: () => execution,
    persist: (progress) => persist(progress),
    operator: context.operator,
  });
  const { config, directory: root } = loaded;
  const { reservationLabel } = config.tracker;
  const isViewer = (viewer: ViewerIdentity, account: string) =>
    account.toLowerCase() === viewer.login.toLowerCase();
  const repository = config.repository;
  const accept = async (progress: ImplementationProgress, text: string) => {
    const result = parsePRExecution(text);
    const evidence = await read(
      "inspect_implementation",
      `ticket:${number}`,
      () => context.git.inspect(progress),
      { gateExemption: "observation" },
    );
    const verified = verifyHandoffWorkspace(progress, evidence, result);
    if (
      input.documentation &&
      result.outcome === "no_change" &&
      evidence.changed
    )
      throw new Error("Documentation no_change requires an unchanged Worktree");
    progress.pr_title = result.pr_title;
    progress.pr_body = result.pr_body;
    return verified;
  };
  const progressFile = executionCheckpointPath(
    root,
    context.inputHash,
    number,
    input.documentation,
  );
  // Cancellation must still retain known unsent work in the local checkpoint.
  const persist = (progress: ImplementationProgress) =>
    context.signal?.aborted
      ? saveProgress(progressFile, progress)
      : read(
          "save_implementation_checkpoint",
          `ticket:${number}`,
          () => saveProgress(progressFile, progress),
          { gateExemption: "persistence" },
        );
  if (existsSync(progressFile)) context.retained?.set(progressFile, undefined);
  const restored = await restoreExecution({
    file: progressFile,
    loaded,
    project: summary.project,
    number,
    repository,
    targetBranch: summary.targetBranch,
    documentation: input.documentation === true,
    ownershipId: context.ownershipId,
    inputHash: context.inputHash,
    now: context.clock.now().getTime(),
    scope: context.scope,
    restarting,
  });
  execution = restored;
  if (restored) handoff.progress = restored;
  if (restored) context.retained?.set(progressFile, restored);
  const inspect = async (): Promise<{ ticket: Ticket; reason?: string }> => {
    if (input.parentTicket !== undefined) {
      const parent = await read(
        "read_parent",
        `parent:${input.parentTicket}`,
        () => tracker.getParent(repository, input.parentTicket!),
      );
      if (parent.state === "closed") {
        if (parent.stateReason === "not_planned")
          throw new OperatorCancelled("Parent Ticket is cancelled");
        throw new RunFault("Parent Ticket changed to a terminal state");
      }
      const children = await readChildren(
        repository,
        input.parentTicket,
        tracker,
        read,
      );
      for (const child of children)
        context.progress?.discover(child.number, child.state === "closed");
      if (!children.some((child) => child.number === number))
        return {
          ticket: { number, state: "open", stateReason: null },
          reason: "Issue left Parent scope",
        };
    }
    const ticket = await read("read_issue", `ticket:${number}`, () =>
      tracker.getTicket(repository, number),
    );
    if (
      ticket.number !== number ||
      (ticket.repository !== undefined &&
        ticket.repository.toLowerCase() !== repository.toLowerCase())
    )
      throw new Error("Unexpected Issue ownership");
    if (ticket.state === "closed") {
      if (
        ticket.stateReason !== "completed" &&
        ticket.stateReason !== "not_planned"
      )
        throw new Error("closed Issue has no supported closure reason");
      return { ticket, reason: "Issue is already terminal" };
    }
    if (input.documentation) {
      if (
        ticket.assignees?.length ||
        !ticket.labels?.includes(config.maintenanceTicket.label) ||
        ticket.labels.includes(reservationLabel)
      )
        return {
          ticket,
          reason:
            "Maintenance Ticket lost its standalone markers or became externally owned",
        };
    } else if (config.issueLabel && !ticket.labels?.includes(config.issueLabel))
      return { ticket, reason: `Issue is missing ${config.issueLabel}` };
    const viewer = input.documentation
      ? undefined
      : await viewerOf(context).read();
    if (
      viewer &&
      ticket.assignees?.some((account) => !isViewer(viewer, account))
    )
      return { ticket, reason: "Issue is externally owned" };
    if (await hasOpenBlocker(repository, number, tracker, read))
      return { ticket, reason: "Issue is blocked" };
    return { ticket };
  };
  const started: Awaited<ReturnType<typeof startIssue>> = input.documentation
    ? await inspect()
    : await startIssue({
        number,
        config,
        tracker,
        read,
        viewer: viewerOf(context),
        restarting,
        onDiscovery: (children) => {
          for (const child of children)
            context.progress?.discover(child.number, child.state === "closed");
        },
        ...(context.advance ? { advance: context.advance } : {}),
        ...(input.parentTicket === undefined
          ? {}
          : { parentTicket: input.parentTicket }),
        ...(restored?.reservation ? { recorded: restored.reservation } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
      });
  let selected = started;
  const completed =
    (restored?.publication !== undefined ||
      restored?.noChange?.delivery !== undefined) &&
    selected.ticket.state === "closed" &&
    selected.ticket.stateReason === "completed";
  const beforeDispatch = async () => {
    selected = await inspect();
    if (!selected.reason && !input.documentation) {
      const viewer = await viewerOf(context).read();
      if (
        !selected.ticket.assignees?.some((account) =>
          isViewer(viewer, account),
        ) ||
        !selected.ticket.labels?.includes(reservationLabel)
      )
        selected.reason = "Reservation changed before dispatch";
    }
    return selected.reason === undefined;
  };
  let tabs: ReturnType<typeof executionAdapter> | undefined;
  const stageInput = (progress: ImplementationProgress): IssueStageContext => ({
    runId: context.runId,
    loaded,
    progress,
    ticket: selected.ticket,
    persist: () => persist(progress),
    ...(input.documentation ? { beforeDispatch } : {}),
    closeTab: (close) =>
      read(
        `close_${progress.phase.replace("_completed", "")}_tab`,
        `ticket:${number}`,
        close,
        { gateExemption: "cleanup" },
      ),
    onPrimaryTab: (open) => {
      handoff.primaryTabOpen = open;
    },
    read,
    adapter: (tabs ??= executionAdapter({
      adapter: context.adapter,
      progress,
      read,
    })).adapter,
    submitText: (action) => tabs!.submitText(action),
    clock: context.clock,
    operator: context.operator,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  const publish = (progress: ImplementationProgress, conflict = false) =>
    publishImplementation({
      ...stageInput(progress),
      context,
      codeHost: input.codeHost,
      read,
      persistDispatch: () => saveDispatchProgress(progressFile, progress),
      autoMerge: input.autoMerge,
      observedConflict: conflict,
    });
  const integrate = async (
    progress: ImplementationProgress,
    publicationReason?: string,
  ): Promise<RunSummary> => {
    if (
      publicationReason !== undefined &&
      progress.publication?.phase !== "merged" &&
      (!input.autoMerge || progress.publication?.phase === "checks_failed")
    ) {
      report.detail = publicationReason;
      return summary;
    }
    const complete = async (): Promise<RunSummary> => {
      try {
        const delivery = await integrateImplementation({
          ...stageInput(progress),
          context,
          codeHost: input.codeHost,
          tracker,
          read,
          autoMerge: input.autoMerge,
          issueClosureReason: started.ticket.stateReason,
          continuePublication: (conflict) => publish(progress, conflict),
        });
        if (delivery.outcome === "succeeded") {
          await tabs?.closeResidual();
          if (!input.documentation)
            await cleanupExecution({
              progress,
              loaded,
              retainWorktree: !input.autoMerge,
              git: context.git,
              read,
              persist: () => persist(progress),
            });
          input.onDelivery?.(progress.publication!.deliveryLabels!);
        }
        report.detail = delivery.reason;
        return { ...summary, outcome: delivery.outcome };
      } catch (error) {
        if (!(error instanceof OperationStopped)) throw error;
        report.detail = selected.reason ?? error.message;
        return summary;
      }
    };
    if (!input.deferIntegration) return complete();
    const pullRequest = progress.publication!.pullRequest!;
    input.deferIntegration(pullRequest, complete);
    report.detail = `CI-ready PR ${pullRequest.url} awaits Batch integration`;
    return summary;
  };
  if (
    restored?.publication &&
    (!selected.reason || selected.ticket.state === "closed") &&
    [
      "conflict_repair",
      "pending_merge",
      "merge_requested",
      "merged",
      "delivered",
    ].includes(restored.publication.phase)
  )
    return integrate(restored);
  if (
    selected.reason &&
    !completed &&
    !(
      input.documentation &&
      restored?.noChangeClosure !== undefined &&
      selected.ticket.stateReason === "completed"
    )
  ) {
    report.detail = selected.reason;
    return {
      ...summary,
      outcome: selected.ticket.state === "closed" ? "no_work" : "incomplete",
    };
  }
  async function run(progress: ImplementationProgress): Promise<RunSummary> {
    if (progress.result) {
      if (
        progress.noChange?.delivery?.phase !== "delivered" &&
        [
          "implementation_completed",
          "documentation_completed",
          "review_completed",
          "fix_review_completed",
          "publication_eligible",
        ].includes(progress.phase)
      )
        verifyWorkspace(
          progress,
          await read(
            "inspect_completed_implementation",
            `ticket:${number}`,
            () => context.git.inspect(progress),
          ),
          parsePRExecution(JSON.stringify(verifiedImplementation(progress))),
        );
    } else {
      await runIssueStage({
        ...stageInput(progress),
        stage: progress,
        purpose,
        task: (handoffPath) =>
          executionPrompt(root, purpose, number, handoffPath),
        accept: (text) => accept(progress, text),
      });
    }
    const needsReview =
      !input.documentation && config.workflow.review && !progress.publication;
    if (progress.result?.outcome === "no_change") {
      const result = await completeNoChange({
        ...stageInput(progress),
        checkDeliveryEligibility: beforeDispatch,
        git: context.git,
        tracker,
        read,
        inspectTicket: inspect,
        verify: async () => {
          await accept(progress, JSON.stringify(progress.result));
        },
        summary,
        report,
        closeResidual: () => tabs!.closeResidual(),
        retainWorktree: !input.autoMerge,
        ...(input.onDelivery ? { onDelivery: input.onDelivery } : {}),
      });
      if (result) return result;
    }
    const committed = progress.result?.outcome === "committed";
    if (committed && needsReview)
      await reviewImplementation({
        ...stageInput(progress),
        git: context.git,
        read,
      });
    if ((!selected.reason || completed) && committed) {
      try {
        return integrate(progress, await publish(progress));
      } catch (error) {
        if (!(error instanceof OperationStopped)) throw error;
        report.detail = selected.reason ?? error.message;
        return summary;
      }
    }
    report.detail =
      selected.reason ??
      "Implementation stage completed; Issue delivery remains incomplete";
    return summary;
  }
  if (restored && restored.phase !== "reserved") return run(restored);
  if (input.documentation && !(await beforeDispatch())) {
    report.detail =
      selected.reason ?? "Maintenance Ticket changed before dispatch";
    return summary;
  }
  const executionId = randomUUID();
  const progress: ImplementationProgress = (execution = restored ?? {
    checkpoint_version: checkpointVersion,
    run_scope: context.scope,
    ...(input.documentation ? { purpose: "documentation" } : {}),
    ...(started.reservation ? { reservation: started.reservation } : {}),
    ownership_id: context.ownershipId,
    run_arguments: context.runArguments,
    input_hash: context.inputHash,
    execution_id: executionId,
    project: summary.project,
    repository,
    ticket: number,
    target_branch: summary.targetBranch,
    worktree: path.join(root, "worktrees", executionId, `ticket-${number}`),
    branch: `issue-runner/${context.ownershipId}/ticket-${number}`,
    base: await input.fetchBase(),
    phase: "reserved",
    roles: {},
    superseded: [],
  });
  handoff.progress = progress;
  context.retained?.set(progressFile, progress);
  await persist(progress);
  if (!restored || !existsSync(progress.worktree))
    await read(
      "create_worktree",
      progress.worktree,
      () =>
        context.git.createWorktree({
          checkout: config.checkout,
          worktree: progress.worktree,
          branch: progress.branch,
          base: progress.base,
        }),
      { retry: "manual" },
    );
  verifyWorkspace(
    progress,
    await read("inspect_fresh_worktree", `ticket:${number}`, () =>
      context.git.inspect(progress),
    ),
    {
      outcome: "no_change",
      summary: "Fresh Worktree",
      commits: [],
      findings_file: null,
    },
  );
  progress.phase = "worktree_created";
  await persist(progress);
  return run(progress);
}
