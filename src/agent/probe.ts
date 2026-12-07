import { randomUUID } from "node:crypto";
import { object } from "./handoff.ts";
import { renderPrompt } from "../prompts/load.ts";
import {
  probeInstructions,
  probeCorrectionInstructions,
} from "../prompts/session.ts";
import type { ProbeProgress } from "../recovery.ts";
import {
  assignmentSubmission,
  validateAssignmentHandoff,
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
    next: (id: string) => Promise<ProbeProgress>;
    validateIdentity: (ref: unknown) => string | Promise<string>;
    waitForHandoffPoll: () => Promise<void>;
    observe?: (
      action: () => Promise<string | undefined>,
    ) => Promise<string | undefined>;
    rejected: (path: string, reason: string) => void;
  },
): Promise<string> {
  const id = input.restored?.assignmentId ?? randomUUID();
  let restored = input.restored;
  let reason: string | undefined;
  for (;;) {
    input.conversation.check();
    const state = restored ?? (await input.next(id));
    const file = state.path;
    let reconciled: string | undefined;
    const validate = () =>
      validateAssignmentHandoff(input.conversation, file, (text) =>
        input.validateIdentity(probeReference(text)),
      );
    const submission = assignmentSubmission({
      ...input,
      state,
      recheck: async () => {
        if (reconciled !== undefined) return true;
        const observed = await validate();
        if (observed.kind !== "valid") return false;
        reconciled = observed.result;
        return true;
      },
    });
    if (restored) {
      await submission.resolve();
      restored = undefined;
    } else {
      const text = renderPrompt(probeInstructions, {
        correction: reason
          ? renderPrompt(probeCorrectionInstructions, { reason })
          : "",
        issue: String(input.issue),
        temporary: JSON.stringify(`${file}.tmp`),
        path: JSON.stringify(file),
      });
      await submission.submit({ text, assignmentId: id, handoffPath: file });
    }
    const observe = async () => {
      for (;;) {
        input.conversation.check();
        const observed =
          reconciled === undefined
            ? await validate()
            : { kind: "valid" as const, result: reconciled };
        if (observed.kind === "valid") {
          input.conversation.settleAssignment();
          return observed.result;
        }
        if (observed.kind === "invalid") {
          if (
            observed.error instanceof Error &&
            observed.error.message.startsWith("unable to recover")
          )
            throw observed.error;
          reason =
            observed.error instanceof Error
              ? observed.error.message
              : String(observed.error);
          input.conversation.settleAssignment();
          input.rejected(file, reason);
          return undefined;
        }
        await input.waitForHandoffPoll();
      }
    };
    const result = await (input.observe ? input.observe(observe) : observe());
    if (result !== undefined) return result;
  }
}
