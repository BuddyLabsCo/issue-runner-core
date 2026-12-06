import path from "node:path";
import { randomUUID } from "node:crypto";
import { copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { LoadedProject } from "../config.ts";
import {
  checkpointVersion,
  executionCheckpointPath,
  sameRepositoryName,
  type ImplementationProgress,
} from "../recovery.ts";
import {
  nonempty,
  object,
  parsePRExecution,
  readHandoff,
} from "../agent/handoff.ts";
import {
  isCurrentProbePath,
  pendingProbe,
  validateNativeSessions,
} from "../agent/native-identity.ts";
import { validateReviewContext } from "./review.ts";
import { validateNoChangeContext } from "./no-change-validation.ts";
import { validateRepairContext } from "./repair.ts";
import type { OperatorIO } from "./contracts.ts";
import type { ReadOperation } from "./discovery.ts";
import type { runStandalone } from "./standalone.ts";
import type { RunSummary } from "./run.ts";
import { OperatorCancelled } from "./operations.ts";
import type { RunScope } from "./scope.ts";

export function recoverIssue(
  attempt: Parameters<typeof runStandalone>[0],
  execute: (
    input: Parameters<typeof runStandalone>[0],
    restarting: boolean,
  ) => Promise<RunSummary>,
): Promise<RunSummary> {
  let restarting = false;
  const start = () =>
    execute(
      {
        ...attempt,
        ...(attempt.deferIntegration
          ? {
              deferIntegration: (pullRequest, complete) =>
                attempt.deferIntegration!(pullRequest, () => recover(complete)),
            }
          : {}),
      },
      restarting,
    );
  const recover = async (
    action: () => Promise<RunSummary>,
  ): Promise<RunSummary> => {
    for (;;) {
      try {
        return await action();
      } catch (error) {
        attempt.context.signal?.throwIfAborted();
        if (
          attempt.documentation ||
          !(error instanceof Error) ||
          !error.message.startsWith("unable to recover")
        )
          throw error;
        const { context, loaded, number } = attempt;
        await restartUnrecoverable(
          context.operator,
          `Issue #${number}`,
          error.message,
          context.signal,
        );
        const file = executionCheckpointPath(
          loaded.directory,
          context.inputHash,
          number,
        );
        const archive = `${file}.${randomUUID()}.retained`;
        // Keep recovery ownership until the replacement saves its first checkpoint.
        await attempt.read(
          "retain_unrecoverable_issue",
          `ticket:${number}`,
          () => copyFile(file, archive),
        );
        context.retained?.set(archive, context.retained.get(file));
        attempt = {
          ...attempt,
          context: { ...context, ownershipId: randomUUID() },
        };
        restarting = true;
        action = start;
      }
    }
  };
  return recover(start);
}

export async function restartUnrecoverable(
  operator: OperatorIO,
  scope: string,
  reason: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  operator.write("unable to recover");
  for (;;) {
    signal?.throwIfAborted();
    const response = await operator.pause(
      `Enter to restart the entire ${scope}, or q to exit Runner.`,
      signal,
      scope.startsWith("Issue #") ? "" : undefined,
      false,
      { action: "restart", operation: "restart_unrecoverable", reason },
    );
    signal?.throwIfAborted();
    if (response === "q" || response === null)
      throw new OperatorCancelled("operator cancelled");
    if (response === "") return;
    operator.write("Unsupported input.");
  }
}

export function recoveringRead(input: {
  read: ReadOperation;
  current: () => ImplementationProgress | undefined;
  persist: (progress: ImplementationProgress) => Promise<void>;
  operator: OperatorIO;
}): ReadOperation {
  return (operation, target, action, settings) => {
    const progress = input.current();
    return input.read(operation, target, action, {
      operator: input.operator,
      ...(progress &&
      settings?.gateExemption !== "persistence" &&
      settings?.retry !== "never"
        ? {
            recovery: {
              states: (progress.operations ??= {}),
              key: JSON.stringify([operation, target]),
              persist: () => input.persist(progress),
            },
          }
        : {}),
      ...settings,
    });
  };
}

export async function restoreExecution(input: {
  file: string;
  loaded: LoadedProject;
  project: string;
  number: number;
  repository: string;
  targetBranch: string;
  documentation: boolean;
  ownershipId: string;
  inputHash: string;
  now: number;
  scope: RunScope;
  restarting?: boolean;
}): Promise<ImplementationProgress | undefined> {
  if (input.restarting) return;
  const {
    file,
    loaded,
    project,
    number,
    repository,
    targetBranch,
    documentation,
    ownershipId,
  } = input;
  const purpose = documentation ? "documentation" : "implement";
  try {
    const previous = await readHandoff(file);
    if (previous !== undefined) {
      const saved = object(JSON.parse(previous.text) as unknown);
      const reservation = object(saved.reservation ?? {});
      if (
        saved.input_hash !== input.inputHash ||
        saved.checkpoint_version !== checkpointVersion ||
        JSON.stringify(saved.run_scope) !== JSON.stringify(input.scope) ||
        saved.project !== project ||
        saved.ticket !== number ||
        !sameRepositoryName(saved.repository, repository) ||
        saved.target_branch !== targetBranch ||
        saved.purpose !== (documentation ? "documentation" : undefined) ||
        (documentation
          ? saved.reservation !== undefined
          : !["issueId", "repositoryId", "labelId", "runnerId"].every((key) =>
              nonempty(reservation[key]),
            )) ||
        !nonempty(saved.execution_id) ||
        !nonempty(saved.ownership_id) ||
        !nonempty(saved.worktree) ||
        !path.isAbsolute(saved.worktree) ||
        saved.worktree !==
          path.join(
            loaded.directory,
            "worktrees",
            saved.execution_id,
            `ticket-${number}`,
          ) ||
        saved.branch !==
          `issue-runner/${saved.ownership_id}/ticket-${number}` ||
        !nonempty(saved.base) ||
        (![
          "implementing",
          "documenting",
          "worktree_created",
          "reserved",
          "probing",
        ].includes(String(saved.phase)) &&
          saved.result === undefined) ||
        ![
          "implementing",
          "implementation_completed",
          "documenting",
          "documentation_completed",
          "worktree_created",
          "reserved",
          "probing",
          "reviewing",
          "review_completed",
          "fixing_review",
          "fix_review_completed",
          "repairing_ci",
          "ci_repair_completed",
          "repairing_conflict",
          "conflict_repair_completed",
          "publication_eligible",
        ].includes(String(saved.phase))
      )
        throw new Error(
          "unable to recover: incomplete or invalid implementation checkpoint",
        );
      const roles = object(saved.roles);
      const implement = object(roles[purpose] ?? {});
      const reserved = saved.phase === "reserved";
      const owned = (value: unknown): value is string =>
        nonempty(value) &&
        path.isAbsolute(value) &&
        path.dirname(value) === path.join(loaded.directory, "handoffs");
      const restored = saved as unknown as ImplementationProgress;
      const probing = saved.phase === "probing";
      if (
        probing &&
        (saved.invocation !== undefined ||
          saved.result !== undefined ||
          saved.assignmentId !== undefined ||
          saved.pendingPrompt !== undefined ||
          saved.publication !== undefined ||
          saved.noChange !== undefined ||
          saved.noChangeClosure !== undefined ||
          saved.reviews !== undefined ||
          Object.keys(roles).some((role) => role !== purpose) ||
          saved.pr_title !== undefined ||
          saved.pr_body !== undefined ||
          saved.cleanup !== undefined ||
          !restored.probe ||
          (!pendingProbe(restored) && !nonempty(implement.sessionid)))
      )
        throw new Error(
          "unable to recover: invalid pre-Assignment Probe checkpoint",
        );
      const early =
        reserved ||
        probing ||
        (saved.phase === "worktree_created" &&
          (documentation || nonempty(implement.sessionid)));
      const invocation = object(saved.invocation ?? {});
      if (
        ((!early || saved.result !== undefined) &&
          (!nonempty(implement.sessionid) ||
            !nonempty(invocation.invocation_id) ||
            !nonempty(invocation.path) ||
            path.dirname(invocation.path) !==
              path.join(loaded.directory, "handoffs"))) ||
        (saved.pendingPrompt !== undefined && !nonempty(saved.pendingPrompt)) ||
        !Array.isArray(saved.superseded) ||
        !saved.superseded.every(owned) ||
        (restored.probe !== undefined &&
          !isCurrentProbePath(
            restored.probe.path,
            loaded.directory,
            number,
            purpose,
            restored.superseded,
          ))
      )
        throw new Error(
          "unable to recover: missing native implementation context",
        );
      if (
        reserved &&
        (Object.keys(roles).length > 0 ||
          (saved.superseded as unknown[]).length > 0 ||
          [
            "probe",
            "invocation",
            "pendingPrompt",
            "sessionid",
            "launchPending",
            "assignmentId",
            "uncertainSubmission",
            "manualProbe",
            "resume",
            "result",
            "pr_title",
            "pr_body",
            "publication",
            "reviews",
            "noChange",
            "noChangeClosure",
            "cleanup",
          ].some((key) => saved[key] !== undefined))
      )
        throw new Error(
          "unable to recover: reserved checkpoint contains Agent or delivery progress",
        );
      if (restored.manualProbe !== undefined) {
        const probe = object(restored.manualProbe);
        const pending =
          probe.uncertainSubmission === undefined
            ? undefined
            : object(probe.uncertainSubmission);
        if (
          !restored.result ||
          !owned(probe.path) ||
          !path.basename(probe.path).startsWith(`${number}-manual-probe-`) ||
          !probe.path.endsWith(".json") ||
          !nonempty(probe.assignmentId) ||
          (pending &&
            (pending.assignmentId !== probe.assignmentId ||
              pending.handoffPath !== probe.path ||
              !nonempty(pending.messageId) ||
              !nonempty(pending.text) ||
              !nonempty(pending.error)))
        )
          throw new Error("unable to recover: invalid manual Probe checkpoint");
      }
      if (restored.result !== undefined) {
        restored.result = parsePRExecution(JSON.stringify(restored.result));
        if (
          restored.pr_title !== restored.result.pr_title ||
          restored.pr_body !== restored.result.pr_body
        )
          throw new Error(
            "unable to recover: PR metadata does not match the accepted business handoff",
          );
      }

      if (documentation) {
        if (
          saved.ownership_id !== ownershipId ||
          saved.reviews !== undefined ||
          saved.noChange !== undefined ||
          (restored.invocation !== undefined &&
            (!nonempty(restored.invocation.invocation_id) ||
              !owned(restored.invocation.path))) ||
          (saved.noChangeClosure !== undefined &&
            ((saved.noChangeClosure !== "pending" &&
              saved.noChangeClosure !== "completed") ||
              restored.result?.outcome !== "no_change" ||
              restored.phase !== "documentation_completed" ||
              restored.publication !== undefined))
        )
          throw new Error(
            "unable to recover: invalid documentation execution ownership or closure",
          );
      }
      if (
        restored.phase !== "reserved" &&
        restored.noChangeClosure !== "completed" &&
        restored.noChange?.delivery?.phase !== "delivered" &&
        restored.publication?.phase !== "delivered" &&
        !existsSync(restored.worktree)
      )
        throw new Error(
          `unable to recover: original ${documentation ? "documentation " : ""}Worktree is missing`,
        );
      if (!documentation) {
        validateNoChangeContext(restored, loaded);
        validateReviewContext(restored, loaded);
      }
      validateRepairContext(restored, loaded);
      await validateNativeSessions(restored, loaded);
      validateRetryProgress(restored);
      applyCurrentTimeouts(restored, loaded, input.now);
      return restored;
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("unable to recover"))
      throw error;
    throw new Error(
      `unable to recover: invalid ${documentation ? "documentation" : "implementation"} execution context`,
      { cause: error },
    );
  }
}

function applyCurrentTimeouts(
  progress: ImplementationProgress,
  loaded: LoadedProject,
  now: number,
): void {
  const publication = progress.publication;
  if (!publication) return;
  const { requiredChecksMinutes, mergeQueueMinutes } = loaded.config.timeouts;
  const valid = (value: number) => Number.isFinite(value) && value >= 0;
  if (
    publication.checksStartedAt !== undefined &&
    !valid(publication.checksStartedAt)
  )
    throw new Error("unable to recover: invalid checks timeout basis");
  if (
    publication.mergeStartedAt !== undefined &&
    !valid(publication.mergeStartedAt)
  )
    throw new Error("unable to recover: invalid merge timeout basis");
  if (publication.checksDeadline !== undefined) {
    publication.checksStartedAt ??= now;
    publication.checksDeadline =
      publication.checksStartedAt + requiredChecksMinutes * 60_000;
  }
  if (publication.mergeDeadline !== undefined) {
    publication.mergeStartedAt ??= now;
    publication.mergeDeadline =
      publication.mergeStartedAt + mergeQueueMinutes * 60_000;
  }
}

function validateRetryProgress(progress: ImplementationProgress): void {
  try {
    const stages = [
      progress,
      ...(progress.noChange?.review ? [progress.noChange.review] : []),
      ...(progress.noChange?.fix ? [progress.noChange.fix] : []),
      ...(progress.reviews ?? []).flatMap((round) => [
        round,
        ...(round.fix ? [round.fix] : []),
      ]),
      ...(progress.publication?.ciRepair?.attempts ?? []),
      ...(progress.publication?.conflictRepair?.attempts ?? []),
    ];
    // Ignore obsolete Agent policy without discarding unrelated saved progress.
    for (const stage of stages) {
      if (stage.assignmentId !== undefined && !nonempty(stage.assignmentId))
        throw new Error(
          "unable to recover: invalid persisted Assignment identity",
        );
      for (const [pending, id, file] of [
        [stage.uncertainSubmission, stage.assignmentId, stage.invocation?.path],
        [
          stage.probe?.uncertainSubmission,
          stage.probe?.assignmentId,
          stage.probe?.path,
        ],
      ] as const) {
        if (pending === undefined) continue;
        const saved = object(pending);
        if (
          stage.result !== undefined ||
          !nonempty(id) ||
          !nonempty(file) ||
          saved.assignmentId !== id ||
          saved.handoffPath !== file ||
          stage.superseded.includes(file) ||
          !nonempty(saved.messageId) ||
          !nonempty(saved.text) ||
          !nonempty(saved.error) ||
          (pending === stage.uncertainSubmission &&
            stage.pendingPrompt !== undefined)
        )
          throw new Error(
            "unable to recover: invalid persisted uncertain submission",
          );
      }
      for (const key of [
        "corrections",
        "correctionNotBefore",
        "correctionExhausted",
        "probeRetries",
      ])
        delete object(stage)[key];
    }
    for (const value of Object.values(object(progress.operations ?? {}))) {
      const retry = object(value);
      if (
        !Number.isSafeInteger(retry.consumed) ||
        (retry.consumed as number) < 1 ||
        typeof retry.error !== "string" ||
        (retry.notBefore !== undefined &&
          (!Number.isFinite(retry.notBefore) ||
            (retry.notBefore as number) < 0))
      )
        throw new Error("invalid operation budget or delay");
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("unable to recover"))
      throw error;
    throw new Error("unable to recover: invalid retry progress", {
      cause: error,
    });
  }
}
