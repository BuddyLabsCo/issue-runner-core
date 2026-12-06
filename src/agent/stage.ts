import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { LoadedProject } from "../config.ts";
import type {
  ExecutionResult,
  ImplementationProgress,
  ReviewResult,
  StageProgress,
} from "../recovery.ts";
import type { Clock, OperatorIO, Ticket } from "../run/contracts.ts";
import {
  OperatorCancelled,
  TicketSkipped,
  sanitizePauseText,
} from "../run/operations.ts";
import type { PlatformAdapter, Stage, WorkScope } from "../adapter.ts";
import { NativeConversation } from "./conversation.ts";
import { assignmentSubmission } from "./submission.ts";
import { readHandoff } from "./handoff.ts";
import { probeReference, probeSession } from "./probe.ts";
import type { ReadOperation } from "../run/discovery.ts";
import {
  isCurrentProbePath,
  isNativeSessionReference,
  nativeSession,
  pendingProbe,
  verifyNativeIdentity,
} from "./native-identity.ts";
import { renderPrompt } from "../prompts/load.ts";
import {
  handoffCorrectionInstructions,
  resumeInstructions,
} from "../prompts/session.ts";

export interface IssueStageContext {
  runId: string;
  loaded: LoadedProject;
  progress: ImplementationProgress;
  ticket: Ticket;
  persist: () => Promise<void>;
  beforeDispatch?: () => Promise<boolean>;
  closeTab: (close: () => Promise<void>) => Promise<void>;
  onPrimaryTab?: (open: boolean) => void;
  adapter: PlatformAdapter;
  read: ReadOperation;
  submitText?: (action: () => Promise<void>) => Promise<void>;
  clock: Clock;
  operator: OperatorIO;
  signal?: AbortSignal;
}

export const stageDetails = {
  documentation: {
    name: "documentation",
    phase: "documenting",
    completed: "documentation_completed",
  },
  implement: {
    name: "implementation",
    phase: "implementing",
    completed: "implementation_completed",
  },
  review: {
    name: "Review",
    phase: "reviewing",
    completed: "review_completed",
  },
  fix_review: {
    name: "Review fix",
    phase: "fixing_review",
    completed: "fix_review_completed",
  },
  conflict_repair: {
    name: "Conflict repair",
    phase: "repairing_conflict",
    completed: "conflict_repair_completed",
  },
  ci_repair: {
    name: "CI repair",
    phase: "repairing_ci",
    completed: "ci_repair_completed",
  },
} as const;

export function stageForPhase(
  progress: ImplementationProgress,
): Stage | undefined {
  if (progress.phase === "probing") return progress.purpose ?? "implement";
  return (Object.keys(stageDetails) as Stage[]).find((stage) => {
    const { phase, completed } = stageDetails[stage];
    return phase === progress.phase || completed === progress.phase;
  });
}

export async function runIssueStage<R extends ExecutionResult | ReviewResult>(
  input: IssueStageContext & {
    stage: StageProgress<R>;
    purpose:
      | "implement"
      | "documentation"
      | "review"
      | "fix_review"
      | "ci_repair"
      | "conflict_repair";
    worktree?: string;
    progressLabel?: string;
    task: (handoffPath: string) => string | Promise<string>;
    accept: (text: string) => Promise<R>;
  },
): Promise<void> {
  const { loaded, progress, stage, purpose, signal, clock, operator } = input;
  const role =
    purpose === "review"
      ? "review"
      : purpose === "documentation"
        ? "documentation"
        : "implement";
  const primaryExecution =
    purpose === "implement" || purpose === "documentation";
  const { name, phase, completed } = stageDetails[purpose];
  const repairRole =
    purpose === "ci_repair"
      ? "ciRepair"
      : purpose === "conflict_repair"
        ? "conflictRepair"
        : undefined;
  const profile = loaded.config.agents[repairRole ?? role]!;
  const sessionid = () =>
    repairRole ? stage.sessionid : progress.roles[role]?.sessionid;
  const conversation = new NativeConversation(input.adapter, signal);
  const persist = input.persist;
  const assignment = (phase: string) =>
    path.join(
      loaded.directory,
      "handoffs",
      `${progress.ticket}-${phase}-${clock.now().toISOString().replace(/[:.]/gu, "")}-${randomUUID()}.json`,
    );
  const show = (file: string) =>
    operator.write(
      `Issue #${progress.ticket} ${input.progressLabel ?? purpose} sessionid=${sessionid()} handoff=${file}`,
    );
  const reportCleanup = (error: unknown) =>
    operator.write(
      `Issue #${progress.ticket} Session subscription retained: ${String(error)}`,
    );
  await mkdir(path.join(loaded.directory, "handoffs"), { recursive: true });
  try {
    let opened = false;
    let expected = sessionid();
    const saveIdentity = async (ref: unknown) => {
      const verified = await input.read(
        "verify_native_identity",
        `ticket:${progress.ticket}:${purpose}`,
        () =>
          Promise.resolve(
            verifyNativeIdentity(ref, expected, progress, input.runId),
          ),
        { retry: "never", gateExemption: "observation" },
      );
      const identity = nativeSession(profile, verified);
      if (repairRole) {
        stage.sessionid = identity.sessionid;
        stage.resume = identity.resume;
      } else progress.roles[role] = identity;
      delete stage.launchPending;
    };
    const open = async (
      recoveringProbe = false,
      beforeProbe?: () => Promise<boolean>,
    ) => {
      if (opened) return;
      if (expected !== undefined) {
        const saved = repairRole ? stage : progress.roles[role];
        if (
          !isNativeSessionReference(expected, progress, input.runId) ||
          saved?.resume !== nativeSession(profile, expected).resume
        )
          throw new Error("unable to recover: native resume command changed");
      }
      if (stage.launchPending && expected === undefined)
        throw new Error(
          "unable to recover: previous Session launch is uncertain; retained resources require inspection",
        );
      stage.launchPending = true;
      await persist();
      let identity: unknown;
      try {
        identity = await conversation.open(
          {
            cwd: input.worktree ?? progress.worktree,
            label: `issue-${progress.ticket} ${(input.progressLabel ?? purpose).replace(/_/gu, " ").replace(/ round /u, " r")}`,
          },
          profile,
          expected,
        );
        opened = true;
        if (!repairRole && role !== "review") input.onPrimaryTab?.(true);
      } catch (error) {
        const reason = `Agent Session launch is uncertain: ${String(error)}`;
        operator.write(sanitizePauseText(reason));
        signal?.throwIfAborted();
        throw new Error(`unable to recover: ${reason}`, { cause: error });
      }
      if (identity !== undefined) {
        await saveIdentity(identity);
        await persist();
        await conversation.observe(reportCleanup);
        return;
      }
      await conversation.observe(reportCleanup);
      if (recoveringProbe || (await beforeProbe?.())) return;
      if (primaryExecution && !stage.invocation) progress.phase = "probing";
      await runProbe();
    };
    const submit = (action: () => Promise<void>) =>
      input.submitText ? input.submitText(action) : action();
    const submissionScope = (assignmentId: string): WorkScope => ({
      kind: "issue",
      issue: {
        issueNumber: progress.ticket,
        executionId: progress.execution_id,
        stage: purpose,
        worktree: input.worktree ?? progress.worktree,
        assignmentId,
        ...(sessionid() ? { nativeSessionReference: sessionid()! } : {}),
      },
    });
    const runProbe = async () => {
      let reconciled: string | undefined;
      const probeSubmission = () =>
        assignmentSubmission({
          state: stage.probe!,
          conversation,
          persist,
          operator,
          scope: submissionScope,
          submit,
          recheck: async () => {
            if (reconciled !== undefined) return true;
            const observed = await conversation.readAssignmentHandoff(
              stage.probe!.path,
            );
            if (!observed) return false;
            try {
              reconciled = verifyNativeIdentity(
                probeReference(observed.text),
                expected,
                progress,
                input.runId,
              );
              return true;
            } catch {
              return false;
            }
          },
          prepareRetry: async () => {
            if (!opened && expected === undefined) return false;
            await open(true);
            return true;
          },
        });
      const retained = stage.probe?.uncertainSubmission;
      const ref = await probeSession({
        conversation,
        issue: progress.ticket,
        ...(retained
          ? {
              restored: {
                path: retained.handoffPath,
                id: retained.assignmentId,
                resolve: () => probeSubmission().resolve(),
              },
            }
          : {}),
        nextPath: async (id) => {
          if (!opened) {
            if (!expected)
              throw new Error(
                "unable to recover: missing exact native Session for Probe correction",
              );
            await open(true);
          }
          if (stage.probe) stage.superseded.push(stage.probe.path);
          stage.probe = {
            path: assignment(`${purpose}-probe`),
            assignmentId: id,
          };
          await persist();
          return stage.probe.path;
        },
        reconciled: () => reconciled,
        submit: (text, id, path) => probeSubmission().submit(text, id, path),
        waitForHandoffPoll: () => conversation.waitForHandoffPoll(clock),
        rejected: (path, reason) =>
          operator.write(`Invalid Probe: ${reason}; rejected handoff=${path}`),
      });
      await saveIdentity(ref);
      expected = sessionid();
      await persist();
    };
    if (stage.probe?.uncertainSubmission) await runProbe();
    // Reconcile an already published Probe before opening another Session.
    if (!expected && pendingProbe(stage)) {
      const file = stage.probe!.path;
      const probeName = repairRole ? `${name} Probe` : "Probe";
      let observed;
      try {
        if (
          !isCurrentProbePath(
            file,
            loaded.directory,
            progress.ticket,
            purpose,
            stage.superseded,
          )
        )
          throw new Error("Probe is not the current owned pre-Assignment path");
        observed = await readHandoff(file);
      } catch (cause) {
        throw new Error(`unable to recover: invalid native ${probeName}`, {
          cause,
        });
      }
      if (observed) {
        let ref: unknown;
        try {
          ref = probeReference(observed.text);
        } catch (error) {
          throw new Error(`unable to recover: invalid native ${probeName}`, {
            cause: error,
          });
        }
        await saveIdentity(ref);
        expected = sessionid();
        await persist();
      }
    }
    if (repairRole && stage.probe && !sessionid())
      throw new Error(`unable to recover: missing native ${name} identity`);
    if (!sessionid()) {
      await open();
    }
    let reconciled: R | undefined;
    const recheckBusiness = async () => {
      if (reconciled !== undefined) return true;
      const observed = await conversation.readAssignmentHandoff(
        stage.invocation!.path,
      );
      if (!observed) return false;
      try {
        reconciled = await input.accept(observed.text);
        conversation.check();
        return true;
      } catch (error) {
        conversation.check();
        if (
          error instanceof OperatorCancelled ||
          error instanceof TicketSkipped
        )
          throw error;
        return false;
      }
    };
    const businessSubmission = assignmentSubmission({
      state: stage,
      conversation,
      persist,
      operator,
      scope: submissionScope,
      submit,
      recheck: recheckBusiness,
      prepareRetry: async () => {
        await open(false, recheckBusiness);
        return (
          reconciled !== undefined ||
          !input.beforeDispatch ||
          (await input.beforeDispatch())
        );
      },
    });
    const submitWork = async (text: string) => {
      await open();
      const pending = stage.pendingPrompt;
      let allowed = false;
      try {
        if (pending !== undefined) {
          // An interrupted transport attempt must not blindly replay the prompt.
          delete stage.pendingPrompt;
          await persist();
        }
        const permitted =
          !input.beforeDispatch || (await input.beforeDispatch());
        signal?.throwIfAborted();
        allowed = permitted;
      } finally {
        if (!allowed && pending !== undefined) {
          stage.pendingPrompt = pending;
          await persist();
        }
      }
      if (!allowed) return false;
      conversation.check();
      await businessSubmission.submit(
        text,
        stage.assignmentId ?? stage.invocation!.invocation_id,
        stage.invocation!.path,
      );
      return true;
    };
    let resumeIfMissing = stage.invocation !== undefined;
    if (!stage.invocation) {
      stage.invocation = {
        invocation_id: randomUUID(),
        path: assignment(purpose),
      };
      stage.pendingPrompt = await input.task(stage.invocation.path);
    }
    stage.assignmentId ??= stage.invocation.invocation_id;
    progress.phase = phase;
    await persist();
    show(stage.invocation.path);
    if (stage.uncertainSubmission) {
      await businessSubmission.resolve();
      resumeIfMissing = false;
    }
    for (;;) {
      signal?.throwIfAborted();
      if (opened) conversation.check();
      const observed =
        reconciled === undefined
          ? await conversation.readAssignmentHandoff(stage.invocation.path)
          : undefined;
      if (opened) conversation.check();
      if (
        reconciled === undefined &&
        observed === undefined &&
        stage.pendingPrompt !== undefined
      ) {
        if (!(await submitWork(stage.pendingPrompt))) return;
        resumeIfMissing = false;
        continue;
      }
      if (
        reconciled === undefined &&
        resumeIfMissing &&
        observed === undefined &&
        !(await submitWork(resumeInstructions))
      )
        return;
      resumeIfMissing = false;
      if (reconciled !== undefined || observed !== undefined) {
        let result: R;
        try {
          result = reconciled ?? (await input.accept(observed!.text));
          conversation.check();
        } catch (error) {
          conversation.check();
          if (
            error instanceof OperatorCancelled ||
            error instanceof TicketSkipped
          )
            throw error;
          const reason = error instanceof Error ? error.message : String(error);
          conversation.settleAssignment();
          operator.write(`Invalid ${name} handoff: ${reason}`);
          stage.superseded.push(stage.invocation.path);
          stage.invocation = {
            invocation_id: randomUUID(),
            path: assignment(purpose),
          };
          stage.pendingPrompt = renderPrompt(handoffCorrectionInstructions, {
            name,
            reason,
            path: JSON.stringify(stage.invocation.path),
          });
          await persist();
          show(stage.invocation.path);
          continue;
        }
        conversation.revoke();
        stage.result = result;
        delete stage.pendingPrompt;
        delete stage.launchPending;
        progress.phase = completed;
        await persist();
        signal?.throwIfAborted();
        if (opened) {
          await input.closeTab(async () => {
            await conversation.close();
            if (!repairRole && role !== "review") input.onPrimaryTab?.(false);
          });
        }
        return;
      }
      await conversation.waitForHandoffPoll(clock);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("unable to recover"))
      operator.write(sanitizePauseText(error.message));
    throw error;
  } finally {
    await conversation.revokeAndUnsubscribe(reportCleanup);
  }
}
