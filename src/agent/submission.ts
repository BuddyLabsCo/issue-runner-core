import { randomUUID } from "node:crypto";
import type { SubmissionProgress, UncertainSubmission } from "../recovery.ts";
import type { WorkScope } from "../adapter.ts";
import type { OperatorIO } from "../run/contracts.ts";
import { OperatorCancelled, sanitizePauseText } from "../run/operations.ts";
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
}) {
  const { state, conversation, persist, operator } = input;
  const send = async (
    message: Omit<UncertainSubmission, "error" | "messageId">,
    retry = false,
  ) => {
    conversation.check();
    const messageId = randomUUID();
    let uncertain = false;
    try {
      await input.submit(async () => {
        try {
          await conversation.submit(
            message.text,
            message.assignmentId,
            message.handoffPath,
            messageId,
            retry ? async () => !(await input.recheck()) : undefined,
          );
        } catch (error) {
          conversation.check();
          state.uncertainSubmission = {
            ...message,
            messageId,
            error: sanitizePauseText(String(error)),
          };
          // Retain the failed submission before its audit acknowledgement or any Pause.
          await persist();
          uncertain = true;
          throw error;
        }
        if (state.uncertainSubmission) {
          delete state.uncertainSubmission;
          await persist();
        }
      });
    } catch (error) {
      conversation.check();
      if (!uncertain) throw error;
    }
  };
  const resolve = async () => {
    while (state.uncertainSubmission) {
      const pending = state.uncertainSubmission;
      const reason = `Agent message delivery is uncertain: ${pending.error}`;
      const response = await operator.pause(
        `${reason}. c to confirm delivery and observe, r to confirm non-delivery and retry, q to cancel the Run.`,
        conversation.signal,
        undefined,
        false,
        {
          operation: "submit_text",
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
          "Cannot retry without the exact native Session; retain the Handoff and resolve delivery before proceeding.",
        );
        continue;
      }
      if (await input.recheck()) {
        delete state.uncertainSubmission;
        await persist();
        return;
      }
      // Retain uncertainty until the newly authorized submission is acknowledged.
      await send(
        {
          text: pending.text,
          assignmentId: pending.assignmentId,
          handoffPath: pending.handoffPath,
        },
        true,
      );
    }
  };
  return {
    resolve,
    async submit(text: string, assignmentId: string, handoffPath: string) {
      await send({
        text: text.replace(/\r\n?/gu, "\n"),
        assignmentId,
        handoffPath,
      });
      await resolve();
    },
  };
}
