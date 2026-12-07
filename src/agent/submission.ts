import { randomUUID } from "node:crypto";
import type { AssignmentSubmission, SubmissionProgress } from "../recovery.ts";
import type { WorkScope } from "../adapter.ts";
import type { OperatorIO } from "../run/contracts.ts";
import {
  OperatorCancelled,
  TicketSkipped,
  sanitizePauseText,
} from "../run/operations.ts";
import type { NativeConversation } from "./conversation.ts";

export function assignmentSubmission(input: {
  state: SubmissionProgress;
  conversation: NativeConversation;
  persist: () => Promise<void>;
  operator: OperatorIO;
  scope: (assignmentId: string) => WorkScope;
  submit: (action: () => Promise<void>) => Promise<void>;
  recheck: () => Promise<boolean>;
  prepareRetry: () => Promise<boolean>;
  prepareAttempt?: () => void;
  decisionSignal?: AbortSignal;
}) {
  const { state, conversation, persist, operator } = input;
  const send = async (message: AssignmentSubmission, retry = false) => {
    conversation.check();
    let uncertain = false;
    try {
      await input.submit(async () => {
        input.prepareAttempt?.();
        const attempt = {
          ...message,
          messageId: randomUUID(),
          error: "Submission acknowledgement not recorded",
        };
        state.uncertainSubmission = attempt;
        await persist();
        try {
          await conversation.submit(
            attempt,
            retry ? async () => !(await input.recheck()) : undefined,
          );
        } catch (error) {
          attempt.error = sanitizePauseText(String(error));
          await persist();
          uncertain = true;
          throw error;
        }
        delete state.uncertainSubmission;
        await persist();
      });
    } catch (error) {
      conversation.check();
      if (!uncertain) throw error;
    }
  };
  const resolve = async () => {
    while (state.uncertainSubmission) {
      input.decisionSignal?.throwIfAborted();
      const pending = state.uncertainSubmission;
      const reason = `Agent message delivery is uncertain: ${pending.error}`;
      const response = await operator.pause(
        `${reason}. c to confirm delivery and observe, r to confirm non-delivery and retry, q to cancel the Run.`,
        conversation.signal,
        undefined,
        false,
        {
          operation: "submit_text",
          allowedActions: ["continue", "retry", "cancel"],
          scope: input.scope(pending.assignmentId),
          reason,
          references: {
            ...operator.pauseReferences?.(),
            handoffPath: pending.handoffPath,
          },
        },
      );
      conversation.check();
      if (response === "q" || response === null)
        throw new OperatorCancelled("operator cancelled");
      if (response !== "c" && response !== "r") continue;
      if ((await input.recheck()) || response === "c") {
        delete state.uncertainSubmission;
        await persist();
        return;
      }
      if (!(await input.prepareRetry())) {
        operator.write(
          "Cannot retry without the exact native Session and dispatch eligibility; retain the Handoff and resolve delivery before proceeding.",
        );
        continue;
      }
      if (await input.recheck()) {
        delete state.uncertainSubmission;
        await persist();
        return;
      }
      const { text, assignmentId, handoffPath } = pending;
      await send({ text, assignmentId, handoffPath }, true);
    }
  };
  return {
    resolve,
    async submit(message: AssignmentSubmission) {
      await send({ ...message, text: message.text.replace(/\r\n?/gu, "\n") });
      await resolve();
    },
  };
}

export async function validateAssignmentHandoff<R>(
  conversation: NativeConversation,
  file: string,
  accept: (text: string) => R | Promise<R>,
): Promise<
  | { kind: "missing" }
  | { kind: "invalid"; error: unknown }
  | { kind: "valid"; result: R }
> {
  const observed = await conversation.readAssignmentHandoff(file);
  conversation.check();
  if (!observed) return { kind: "missing" };
  try {
    const result = await accept(observed.text);
    conversation.check();
    return { kind: "valid", result };
  } catch (error) {
    conversation.check();
    if (error instanceof OperatorCancelled || error instanceof TicketSkipped)
      throw error;
    return { kind: "invalid", error };
  }
}
