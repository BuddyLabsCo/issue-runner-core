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
import type { ImplementationProgress } from "../recovery.ts";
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
  const conversation = new NativeConversation(context.manualAdapter);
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
    let identity: unknown = await conversation.open(
      {
        cwd: progress.worktree,
        label: `issue-${input.number} ${role} (manual)`,
      },
      profile,
      saved.sessionid,
    );
    if (identity === undefined) {
      await conversation.observe((error) =>
        context.operator.write(
          `Manual Session subscription retained: ${String(error)}`,
        ),
      );
      const directory = path.join(loaded.directory, "handoffs");
      await mkdir(directory, { recursive: true });
      identity = await boundedOperation(
        () =>
          probeSession({
            conversation,
            issue: input.number,
            nextPath: async () => {
              const file = path.join(
                directory,
                `${input.number}-manual-probe-${randomUUID()}.json`,
              );
              context.retained?.set(file, undefined);
              await audit("started", null, file);
              return file;
            },
            submit: (text, id, file) => conversation.submit(text, id, file),
            waitForHandoffPoll: () =>
              conversation.waitForHandoffPoll(context.clock),
            rejected: (file, reason) =>
              context.operator.write(
                `Invalid manual Probe: ${reason}; retained handoff=${file}`,
              ),
          }),
        "Manual Session Probe",
      );
    }
    verifyNativeIdentity(identity, saved.sessionid, progress, context.runId);
    conversation.check();
    await conversation.unsubscribeEvents();
    await audit("succeeded", null);
  } catch (error) {
    conversation.revoke();
    const reason = error instanceof Error ? error.message : String(error);
    context.operator.write(`Unable to reopen ${role} tab: ${reason}`);
    try {
      await audit("failed", reason);
    } finally {
      try {
        // Never close a handle that did not transfer to this conversation.
        await conversation.close();
      } catch (error) {
        context.operator.write(
          `Rejected manual Session retained: ${String(error)}`,
        );
        await audit("failed", String(error));
      }
    }
    if (!context.signal?.aborted) {
      const response = await context.operator.pause(
        "Manual takeover failed. s to skip takeover and retain the PR and Worktree, or q to exit Runner. No Session will be reopened automatically.",
        context.signal,
        undefined,
        false,
        { action: "skip", operation: "manual_takeover" },
      );
      if (response === "q" || response === null)
        throw new OperatorCancelled("operator cancelled");
    }
  }
}
