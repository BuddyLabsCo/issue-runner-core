import { randomUUID } from "node:crypto";
import { object } from "./handoff.ts";
import { renderPrompt } from "../prompts/load.ts";
import {
  probeInstructions,
  probeCorrectionInstructions,
  probeRecoveryInstructions,
} from "../prompts/session.ts";
import type { ProbeProgress } from "../recovery.ts";
import {
  assignmentSubmission,
  requiredFollowup,
  observeAssignment,
} from "./submission.ts";

export function probeReference(text: string): unknown {
  const probe = object(JSON.parse(text) as unknown);
  if (Object.keys(probe).join(",") !== "sessionid")
    throw new Error("Probe requires actual native identity only");
  return probe.sessionid;
}

export async function probeSession(
  input: Omit<
    Parameters<typeof assignmentSubmission>[0],
    "state" | "recheck"
  > & {
    issue: number;
    restored?: ProbeProgress;
    resumeHandoffPath?: string;
    next: (id: string, previous?: ProbeProgress) => ProbeProgress;
    allocated?: (file: string) => Promise<void>;
    limits: { agentRecoveryLimit: number; handoffCorrectionLimit: number };
    validateIdentity: (ref: unknown) => string | Promise<string>;
    waitForHandoffPoll: () => Promise<void>;
    rejected: (path: string, reason: string) => void;
  },
): Promise<string> {
  const id = input.restored?.assignmentId ?? randomUUID();
  const state = input.restored ?? input.next(id);
  let allocated = input.restored ? undefined : state.path;
  const evidence = observeAssignment(
    input.conversation,
    () => state.path,
    (text) => input.validateIdentity(probeReference(text)),
    (error) => {
      if (
        error instanceof Error &&
        error.message.startsWith("unable to recover")
      )
        throw error;
    },
  );
  const submission = assignmentSubmission({
    ...input,
    state,
    recheck: () => evidence.recheck(),
    afterIntent: async () => {
      if (allocated) await input.allocated?.(allocated);
      allocated = undefined;
    },
  });
  const submit = (text: string, check = false) =>
    submission.submit(
      { text, assignmentId: id, handoffPath: state.path },
      check,
    );
  const prompt = (reason?: string) =>
    renderPrompt(probeInstructions, {
      correction: reason
        ? renderPrompt(probeCorrectionInstructions, { reason })
        : "",
      issue: String(input.issue),
      temporary: JSON.stringify(`${state.path}.tmp`),
      path: JSON.stringify(state.path),
    });
  const recoveryPrompt = () =>
    renderPrompt(probeRecoveryInstructions, {
      temporary: JSON.stringify(`${state.path}.tmp`),
      path: JSON.stringify(state.path),
    });
  let resumeIfMissing =
    input.restored !== undefined &&
    !state.uncertainSubmission &&
    !state.budget?.exhausted;
  if (state.uncertainSubmission) await submission.resolve();
  else if (!input.restored) await submit(prompt());
  const observe = async () => {
    for (;;) {
      input.conversation.check();
      const observed = await evidence.observe();
      const kind = requiredFollowup(state, input.conversation, observed);
      if (kind) {
        resumeIfMissing = false;
        if (
          !(await submission.followup({
            kind,
            limit:
              kind === "recovery"
                ? input.limits.agentRecoveryLimit
                : input.limits.handoffCorrectionLimit,
            assignmentId: id,
            file: state.path,
            observe: evidence.observe,
            message: (reason) => {
              if (kind === "correction") {
                input.rejected(state.path, reason!);
                input.next(id, state);
                allocated = state.path;
              }
              return {
                assignmentId: id,
                handoffPath: state.path,
                text: kind === "correction" ? prompt(reason) : recoveryPrompt(),
              };
            },
          }))
        )
          throw new Error(
            "unable to recover: missing exact native Session for Probe recovery",
          );
        continue;
      }
      if (observed.kind === "valid") {
        if (input.resumeHandoffPath)
          input.conversation.restoreAssignment(input.resumeHandoffPath);
        else input.conversation.settleAssignment();
        return observed.result;
      }
      if (resumeIfMissing) {
        resumeIfMissing = false;
        if (!(await input.prepareRetry()))
          throw new Error(
            "unable to recover: missing exact native Session for Probe continuation",
          );
        await submit(recoveryPrompt(), true);
        continue;
      }
      await input.waitForHandoffPoll();
    }
  };
  return observe();
}
