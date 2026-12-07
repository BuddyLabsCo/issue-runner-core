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
import { sanitizePauseText } from "../run/operations.ts";
import type { PlatformAdapter, Stage, WorkScope } from "../adapter.ts";
import { NativeConversation } from "./conversation.ts";
import {
  assignmentSubmission,
  authorizeFollowup,
  requiredFollowup,
  observeAssignment,
} from "./submission.ts";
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
  recoveryInstructions,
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
  const conversation = new NativeConversation(input.adapter, signal, operator);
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
    const restoredProbe =
      stage.probe &&
      (stage.probe.uncertainSubmission ||
        stage.probe.budget?.exhausted ||
        (expected !== undefined && stage.probe.completed === false))
        ? stage.probe
        : undefined;

    const validateIdentity = (ref: unknown) =>
      input.read(
        "verify_native_identity",
        `ticket:${progress.ticket}:${purpose}`,
        () =>
          Promise.resolve(
            verifyNativeIdentity(ref, expected, progress, input.runId),
          ),
        { retry: "never", gateExemption: "observation" },
      );
    const saveIdentity = (verified: string) => {
      const identity = nativeSession(profile, verified);
      if (repairRole) {
        stage.sessionid = identity.sessionid;
        stage.resume = identity.resume;
      } else progress.roles[role] = identity;
      delete stage.launchPending;
    };
    let identityVerified = false;
    const openSession = async () => {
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
        saveIdentity(await validateIdentity(identity));
        identityVerified = true;
        await persist();
        await conversation.observe(reportCleanup);
        return;
      }
      await conversation.observe(reportCleanup);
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
    const runProbe = async (restored?: typeof stage.probe) => {
      const ref = await probeSession({
        conversation,
        persist,
        operator,
        scope: submissionScope,
        submit,
        issue: progress.ticket,
        ...(restored ? { restored } : {}),
        limits: loaded.config,
        validateIdentity,
        prepareRetry: async () => {
          if (!opened && expected === undefined) return false;
          await openSession();
          return true;
        },
        next: async (id, previous) => {
          if (!opened) {
            if (!expected)
              throw new Error(
                "unable to recover: missing exact native Session for Probe correction",
              );
            await openSession();
          }
          if (stage.probe) stage.superseded.push(stage.probe.path);
          stage.probe = {
            ...previous,
            path: assignment(`${purpose}-probe`),
            assignmentId: id,
            completed: false,
          };
          return stage.probe;
        },
        waitForHandoffPoll: () => conversation.waitForHandoffPoll(clock),
        rejected: (path, reason) =>
          operator.write(`Invalid Probe: ${reason}; rejected handoff=${path}`),
      });
      stage.probe!.completed = true;
      saveIdentity(ref);
      identityVerified = opened;
      expected = sessionid();
      await persist();
    };
    const open = async (beforeProbe?: () => Promise<boolean>) => {
      await openSession();
      if (identityVerified || (await beforeProbe?.())) return;
      if (primaryExecution && !stage.invocation) progress.phase = "probing";
      await runProbe();
    };
    if (restoredProbe) {
      if (
        !isCurrentProbePath(
          restoredProbe.path,
          loaded.directory,
          progress.ticket,
          purpose,
          stage.superseded,
        )
      )
        throw new Error("unable to recover: Probe path is not current");
      await runProbe(restoredProbe);
    }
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
        saveIdentity(await validateIdentity(ref));
        stage.probe!.completed = true;
        expected = sessionid();
        await persist();
      }
    }
    if (repairRole && stage.probe && !sessionid())
      throw new Error(`unable to recover: missing native ${name} identity`);
    if (!sessionid()) {
      await open();
    }
    const business = observeAssignment(
      conversation,
      () => stage.invocation!.path,
      input.accept,
    );
    const recheckBusiness = () => business.recheck();
    const businessSubmission = assignmentSubmission({
      state: stage,
      conversation,
      persist,
      operator,
      scope: submissionScope,
      submit,
      recheck: recheckBusiness,
      prepareAttempt: () => {
        delete stage.pendingPrompt;
      },
      prepareRetry: async () => {
        await open(recheckBusiness);
        return (
          business.result !== undefined ||
          !input.beforeDispatch ||
          (await input.beforeDispatch())
        );
      },
    });
    const submitWork = async (text: string, recheck = false) => {
      await open(recheck ? recheckBusiness : undefined);
      if (business.result !== undefined) return true;
      if (input.beforeDispatch && !(await input.beforeDispatch())) return false;
      signal?.throwIfAborted();
      conversation.check();
      await businessSubmission.submit(
        {
          text,
          assignmentId: stage.assignmentId ?? stage.invocation!.invocation_id,
          handoffPath: stage.invocation!.path,
        },
        recheck,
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
      const observed = await business.observe();
      const kind = requiredFollowup(stage, conversation, observed);
      if (kind) {
        resumeIfMissing = false;
        const reason =
          observed.kind === "invalid"
            ? observed.error instanceof Error
              ? observed.error.message
              : String(observed.error)
            : "Invalid or missing Handoff";
        const file = stage.invocation.path;
        let eligible = true;
        const retry = await authorizeFollowup({
          state: stage,
          kind,
          limit:
            kind === "recovery"
              ? loaded.config.agentRecoveryLimit
              : loaded.config.handoffCorrectionLimit,
          conversation,
          persist,
          operator,
          scope: submissionScope(stage.assignmentId),
          file,
          prepare: async () => {
            await open(recheckBusiness);
            if (business.result === undefined && input.beforeDispatch)
              eligible = await input.beforeDispatch();
          },
          recheck: () => business.recheck(kind),
        });
        if (!eligible) return;
        if (!retry) continue;
        if (kind === "correction") {
          conversation.settleAssignment();
          operator.write(`Invalid ${name} handoff: ${reason}`);
          stage.superseded.push(file);
          stage.invocation = {
            invocation_id: randomUUID(),
            path: assignment(purpose),
          };
          stage.pendingPrompt = renderPrompt(handoffCorrectionInstructions, {
            name,
            reason,
            path: JSON.stringify(stage.invocation.path),
          });
          show(stage.invocation.path);
        } else {
          stage.pendingPrompt = renderPrompt(recoveryInstructions, {
            name,
            path: JSON.stringify(file),
          });
        }
        await persist();
        await businessSubmission.submit(
          {
            text: stage.pendingPrompt,
            assignmentId: stage.assignmentId,
            handoffPath: stage.invocation.path,
          },
          () => business.recheck(kind),
          () => {
            stage.budget![kind]--;
          },
        );
        continue;
      }
      if (observed.kind === "missing" && stage.pendingPrompt !== undefined) {
        if (!(await submitWork(stage.pendingPrompt, true))) return;
        resumeIfMissing = false;
        continue;
      }
      if (
        resumeIfMissing &&
        observed.kind === "missing" &&
        !(await submitWork(resumeInstructions, true))
      )
        return;
      resumeIfMissing = false;
      if (observed.kind === "valid") {
        conversation.revoke();
        stage.result = observed.result;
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
      if (business.result === undefined)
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
