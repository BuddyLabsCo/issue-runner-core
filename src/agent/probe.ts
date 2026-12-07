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
  authorizeFollowup,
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
    next: (id: string, previous?: ProbeProgress) => Promise<ProbeProgress>;
    limits: { agentRecoveryLimit: number; handoffCorrectionLimit: number };
    validateIdentity: (ref: unknown) => string | Promise<string>;
    waitForHandoffPoll: () => Promise<void>;
    observe?: (
      action: () => Promise<string | undefined>,
    ) => Promise<string | undefined>;
    rejected: (path: string, reason: string) => void;
  },
): Promise<string> {
  const id = input.restored?.assignmentId ?? randomUUID();
  let state = input.restored ?? (await input.next(id));
  const evidence = observeAssignment(
    input.conversation,
    () => state.path,
    (text) => input.validateIdentity(probeReference(text)),
  );
  const submission = () =>
    assignmentSubmission({
      ...input,
      state,
      recheck: () => evidence.recheck(),
    });
  const submit = (
    text: string,
    check: boolean | (() => Promise<boolean>) = false,
    onSkipped?: () => void,
  ) =>
    submission().submit(
      { text, assignmentId: id, handoffPath: state.path },
      check,
      onSkipped,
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
  if (state.uncertainSubmission) await submission().resolve();
  else if (!input.restored) await submit(prompt());
  const observe = async () => {
    for (;;) {
      input.conversation.check();
      const observed = await evidence.observe();
      const kind = requiredFollowup(state, input.conversation, observed);
      if (kind) {
        resumeIfMissing = false;
        if (
          observed.kind === "invalid" &&
          observed.error instanceof Error &&
          observed.error.message.startsWith("unable to recover")
        )
          throw observed.error;
        const reason =
          observed.kind === "invalid"
            ? observed.error instanceof Error
              ? observed.error.message
              : String(observed.error)
            : "Invalid Probe Handoff";
        if (
          !(await authorizeFollowup({
            ...input,
            state,
            kind,
            limit:
              kind === "recovery"
                ? input.limits.agentRecoveryLimit
                : input.limits.handoffCorrectionLimit,
            scope: input.scope(id),
            file: state.path,
            prepare: async () => {
              if (!(await input.prepareRetry()))
                throw new Error(
                  "unable to recover: missing exact native Session for Probe recovery",
                );
            },
            recheck: () => evidence.recheck(kind),
          }))
        )
          continue;
        if (kind === "correction") {
          input.conversation.settleAssignment();
          input.rejected(state.path, reason);
          state = await input.next(id, state);
          await submit(prompt(reason), true, () => {
            state.budget!.correction--;
          });
        } else {
          await submit(
            recoveryPrompt(),
            () => evidence.recheck("recovery"),
            () => {
              state.budget!.recovery--;
            },
          );
        }
        continue;
      }
      if (observed.kind === "valid") {
        input.conversation.settleAssignment();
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
  return (await (input.observe ? input.observe(observe) : observe()))!;
}
