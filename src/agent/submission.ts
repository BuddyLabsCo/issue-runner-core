import { randomUUID } from "node:crypto";
import type {
  AssignmentSubmission,
  SubmissionProgress,
  FollowupKind,
} from "../recovery.ts";
import type { WorkScope } from "../adapter.ts";
import type { OperatorIO } from "../run/contracts.ts";
import {
  OperatorCancelled,
  TicketSkipped,
  sanitizePauseText,
  pauseForOperator,
} from "../run/operations.ts";
import type { NativeConversation } from "./conversation.ts";
import { nonempty, object } from "./handoff.ts";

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
  const send = async (
    message: AssignmentSubmission,
    recheck: boolean | (() => Promise<boolean>) = false,
    onSkipped?: () => void,
  ) => {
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
          const sent = await conversation.submit(
            attempt,
            recheck
              ? async () =>
                  !(await (
                    typeof recheck === "function" ? recheck : input.recheck
                  )())
              : undefined,
          );
          if (!sent) onSkipped?.();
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
    async submit(
      message: AssignmentSubmission,
      recheck: boolean | (() => Promise<boolean>) = false,
      onSkipped?: () => void,
    ) {
      await send(
        { ...message, text: message.text.replace(/\r\n?/gu, "\n") },
        recheck,
        onSkipped,
      );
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

export async function authorizeFollowup(input: {
  state: SubmissionProgress;
  kind: FollowupKind;
  limit: number;
  conversation: NativeConversation;
  persist: () => Promise<void>;
  operator: OperatorIO;
  scope: WorkScope;
  file: string;
  recheck: () => Promise<boolean>;
  prepare?: () => Promise<void>;
}): Promise<boolean> {
  const { state, kind, limit, conversation, persist, operator, scope, file } =
    input;
  const budget = (state.budget ??= { recovery: 0, correction: 0 });
  // Reconcile before opening a new Pause, but an existing Pause needs a decision.
  if (!budget.exhausted && (await input.recheck())) return false;
  const exhausted = budget.exhausted === kind || budget[kind] >= limit;
  if (exhausted) {
    conversation.settleAssignment();
    budget.exhausted = kind;
    await persist();
    await pauseForOperator(
      operator,
      `Agent Handoff ${kind} budget exhausted (limit ${limit}). Retry the ${kind} after checking the Handoff.`,
      conversation.signal,
      true,
      {
        operation:
          kind === "recovery" ? "agent_recovery" : "handoff_correction",
        scope,
        references: { ...operator.pauseReferences?.(), handoffPath: file },
      },
    );
  }
  conversation.check();
  if (exhausted) budget[kind] = 0;
  if (exhausted && (await input.recheck())) {
    delete budget.exhausted;
    return false;
  }
  await input.prepare?.();
  conversation.check();
  if (input.prepare && (await input.recheck())) {
    delete budget.exhausted;
    return false;
  }
  delete budget.exhausted;
  budget[kind]++;
  return true;
}

export function requiredFollowup(
  state: SubmissionProgress,
  conversation: NativeConversation,
  observed: { kind: "missing" | "invalid" | "valid" },
): FollowupKind | undefined {
  return (
    state.budget?.exhausted ??
    (observed.kind === "invalid"
      ? "correction"
      : observed.kind === "missing" && conversation.takeReadiness()
        ? "recovery"
        : undefined)
  );
}

export function observeAssignment<R>(
  conversation: NativeConversation,
  file: () => string,
  accept: (text: string) => R | Promise<R>,
) {
  let result: R | undefined;
  const observe = async () => {
    if (result !== undefined) return { kind: "valid" as const, result };
    const observed = await validateAssignmentHandoff(
      conversation,
      file(),
      accept,
    );
    if (observed.kind === "valid") result = observed.result;
    return observed;
  };
  return {
    get result() {
      return result;
    },
    observe,
    async recheck(kind?: FollowupKind) {
      const current = await observe();
      return (
        current.kind === "valid" ||
        (kind === "recovery" && current.kind === "invalid")
      );
    },
  };
}

export function validateAssignmentBudget(
  state:
    | (SubmissionProgress & {
        assignmentId?: string;
        completed?: boolean;
        result?: unknown;
      })
    | undefined,
) {
  if (!state) return;
  if (state.completed !== undefined && typeof state.completed !== "boolean")
    throw new Error("unable to recover: invalid Probe completion state");
  if (state.budget === undefined) return;
  const budget = object(state.budget);
  if (
    !nonempty(state.assignmentId) ||
    !Number.isSafeInteger(budget.recovery) ||
    (budget.recovery as number) < 0 ||
    !Number.isSafeInteger(budget.correction) ||
    (budget.correction as number) < 0 ||
    (budget.exhausted !== undefined &&
      budget.exhausted !== "recovery" &&
      budget.exhausted !== "correction") ||
    (budget.exhausted !== undefined &&
      (state.uncertainSubmission !== undefined ||
        state.completed === true ||
        state.result !== undefined))
  )
    throw new Error("unable to recover: invalid Assignment budget");
}

export function validSubmission(pending: unknown, id: unknown, file: unknown) {
  if (pending === undefined) return true;
  const saved = object(pending);
  return (
    saved.assignmentId === id &&
    saved.handoffPath === file &&
    [id, file, saved.messageId, saved.text, saved.error].every(nonempty)
  );
}
