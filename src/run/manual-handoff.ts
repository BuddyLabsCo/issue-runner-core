import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { NativeConversation } from "../agent/conversation.ts";
import { probeSession } from "../agent/probe.ts";
import {
  boundedOperation,
  OperatorCancelled,
  supervisedAuditWrite,
} from "./operations.ts";
import {
  isNativeSessionReference,
  nativeSession,
  verifyNativeIdentity,
} from "../agent/native-identity.ts";
import {
  executionCheckpointPath,
  saveProgress,
  type ImplementationProgress,
} from "../recovery.ts";
import { recoverIssue } from "./execution-recovery.ts";
import { reportTicket, type TicketReport } from "./report.ts";
import type { RunSummary } from "./run.ts";
import type { runStandalone } from "./standalone.ts";

export async function runWithManualHandoff(
  input: Parameters<typeof runStandalone>[0],
  execute: (
    input: Parameters<typeof runStandalone>[0],
    report: TicketReport,
    restarting: boolean,
    handoff: ManualHandoff,
  ) => Promise<RunSummary>,
): Promise<RunSummary> {
  const handoff: ManualHandoff = {};
  try {
    return await reportTicket(input, (issue, report) =>
      recoverIssue(issue, async (attempt, restarting) => {
        delete handoff.progress;
        delete handoff.primaryTabOpen;
        try {
          return await execute(attempt, report, restarting, handoff);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith("unable to recover")
          )
            delete handoff.progress;
          throw error;
        }
      }),
    );
  } finally {
    if (!input.autoMerge) await reopenPrimaryTab(input, handoff);
  }
}

export interface ManualHandoff {
  progress?: ImplementationProgress;
  primaryTabOpen?: boolean;
}

export async function reopenPrimaryTab(
  input: Parameters<typeof runStandalone>[0],
  { progress, primaryTabOpen }: ManualHandoff,
): Promise<void> {
  if (!progress?.result || primaryTabOpen || !existsSync(progress.worktree))
    return;
  const { loaded, context } = input;
  const role = input.documentation ? "documentation" : "implement";
  const last = progress.reviews?.at(-1);
  if (
    !input.documentation &&
    loaded.config.workflow.review &&
    !progress.publication &&
    (progress.result.outcome === "no_change"
      ? progress.noChange?.review?.result?.outcome !== "passed"
      : last?.result?.outcome !== "passed" &&
        !(
          last &&
          last.round === loaded.config.workflow.maxReviewRounds &&
          last.fix?.result
        ))
  )
    return;
  const saved = progress.roles[role];
  const profile = loaded.config.agents[role];
  const persist = () =>
    saveProgress(
      executionCheckpointPath(
        loaded.directory,
        context.inputHash,
        input.number,
        input.documentation,
      ),
      progress,
    );
  const audit = (
    result: string,
    error: string | null,
    target = `ticket:${input.number}`,
  ) => {
    const write = () =>
      context.audit.append({
        timestamp: context.clock.now().toISOString(),
        runId: context.runId,
        project: input.summary.project,
        parentTicket: input.summary.parentTicket,
        phase: "manual_takeover",
        operation: "verify_native_identity",
        target,
        attempt: 1,
        result,
        error,
      });
    return context.signal?.aborted
      ? write().catch((error: unknown) =>
          context.operator.write(
            `Manual takeover audit failed: ${String(error)}`,
          ),
        )
      : supervisedAuditWrite(write, context.operator, context.signal);
  };
  const alreadyCancelled = context.signal?.aborted;
  for (;;) {
    const conversation = new NativeConversation(
      context.manualAdapter,
      alreadyCancelled ? undefined : context.signal,
      alreadyCancelled ? undefined : context.operator,
    );
    let opened = false;
    try {
      if (
        !saved ||
        !profile ||
        !isNativeSessionReference(saved.sessionid, progress, context.runId)
      )
        throw new Error("Missing native conversation identity");
      const expected = nativeSession(profile, saved.sessionid);
      if (saved.resume !== expected.resume)
        throw new Error("Native conversation identity changed");
      const verify = (ref: unknown) =>
        verifyNativeIdentity(ref, saved.sessionid, progress, context.runId);
      const open = async (observeProbe = false) => {
        if (opened) return undefined;
        const identity = await conversation.open(
          {
            cwd: progress.worktree,
            label: `issue-${input.number} ${role} (manual)`,
          },
          profile,
          saved.sessionid,
        );
        opened = true;
        if (identity !== undefined) verify(identity);
        if (identity === undefined || observeProbe)
          await conversation.observe((error) =>
            context.operator.write(
              `Manual Session subscription retained: ${String(error)}`,
            ),
          );
        return identity;
      };
      const retained = progress.manualProbe;
      if (retained) context.retained?.set(retained.path, undefined);
      let identity = retained ? undefined : await open();
      let restoring = retained;
      while (identity === undefined) {
        const directory = path.join(loaded.directory, "handoffs");
        await mkdir(directory, { recursive: true });
        const probe = () =>
          probeSession({
            conversation,
            operator: context.operator,
            persist,
            ...(context.signal ? { decisionSignal: context.signal } : {}),
            issue: input.number,
            limits: loaded.config,
            ...(restoring ? { restored: restoring } : {}),
            scope: (assignmentId) => ({
              kind: "issue",
              issue: {
                issueNumber: input.number,
                executionId: progress.execution_id,
                worktree: progress.worktree,
                stage: role,
                nativeSessionReference: saved.sessionid,
                assignmentId,
              },
            }),
            validateIdentity: verify,
            prepareRetry: async () => {
              await open(true);
              return true;
            },
            next: (assignmentId, previous) => {
              const file = path.join(
                directory,
                `${input.number}-manual-probe-${randomUUID()}.json`,
              );
              progress.manualProbe = Object.assign(previous ?? {}, {
                path: file,
                assignmentId,
              });
              context.retained?.set(file, undefined);
              return progress.manualProbe;
            },
            allocated: (file) => audit("started", null, file),
            submit: (action) => action(),
            waitForHandoffPoll: () =>
              conversation.waitForHandoffPoll(context.clock),
            rejected: (file, reason) =>
              context.operator.write(
                `Invalid manual Probe: ${reason}; retained handoff=${file}`,
              ),
          });
        // Cancellation permits only a bounded best-effort takeover; live Pauses have no deadline.
        if (alreadyCancelled)
          await boundedOperation(
            probe,
            "Cancelled manual Session Probe",
            conversation.signal,
          );
        else await probe();
        if (opened) break;
        // The retained result proves the old conversation, not ownership of a new live handle.
        delete progress.manualProbe;
        await persist();
        restoring = undefined;
        identity = await open();
      }
      if (progress.manualProbe) {
        delete progress.manualProbe;
        await persist();
      }
      conversation.check();
      await conversation.unsubscribeEvents();
      await audit("succeeded", null);
      return;
    } catch (error) {
      conversation.revoke();
      const reason = error instanceof Error ? error.message : String(error);
      context.operator.write(`Unable to reopen ${role} tab: ${reason}`);
      const uncertain = progress.manualProbe?.uncertainSubmission !== undefined;
      try {
        await audit("failed", reason);
      } finally {
        if (uncertain) {
          await conversation.revokeAndUnsubscribe((error) =>
            context.operator.write(
              `Manual Session subscription retained: ${String(error)}`,
            ),
          );
        } else {
          try {
            await conversation.close();
          } catch (error) {
            context.operator.write(
              `Rejected manual Session retained: ${String(error)}`,
            );
            await audit("failed", String(error));
          }
        }
      }
      if (context.signal?.aborted) {
        if (alreadyCancelled) return;
        context.signal.throwIfAborted();
      }
      if (uncertain) throw error;
      const response = await context.operator.pause(
        "Manual takeover failed. Enter to retry takeover, or q to exit Runner retaining the PR and Worktree.",
        context.signal,
        undefined,
        false,
        {
          operation: "manual_takeover",
          scope: {
            kind: "issue",
            issue: {
              issueNumber: input.number,
              executionId: progress.execution_id,
              worktree: progress.worktree,
            },
          },
          allowedActions: ["retry", "cancel"],
        },
      );
      if (response === "q" || response === null)
        throw new OperatorCancelled("operator cancelled");
    }
  }
}
