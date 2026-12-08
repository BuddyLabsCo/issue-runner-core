import { randomUUID } from "node:crypto";
import type {
  AssignmentSubmission,
  SubmissionProgress,
  FollowupKind,
  UncertainSubmission,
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
  prepareObservation?: () => Promise<boolean>;
  prepareRetry: () => Promise<boolean>;
  prepareAttempt?: () => void;
  afterIntent?: () => Promise<void>;
  decisionSignal?: AbortSignal;
}) {
  const { state, conversation, persist, operator } = input;
  const send = async (
    message: AssignmentSubmission | (() => AssignmentSubmission),
    shouldSend?: () => Promise<boolean>,
    afterPersist?: {
      shouldDeliver: () => Promise<boolean>;
      refund: () => void;
    },
  ) => {
    conversation.check();
    let uncertain = false;
    try {
      await input.submit(async () => {
        let attempt: UncertainSubmission | undefined;
        let recorded = false;
        const record = async (value: AssignmentSubmission) => {
          input.prepareAttempt?.();
          attempt = {
            ...value,
            text: value.text.replace(/\r\n?/gu, "\n"),
            messageId: randomUUID(),
            error: "Submission acknowledgement not recorded",
          };
          state.uncertainSubmission = attempt;
          await persist();
          recorded = true;
          await input.afterIntent?.();
          return attempt;
        };
        try {
          const sent = await conversation.submit(
            typeof message === "function"
              ? () => record(message())
              : await record(message),
            shouldSend,
            afterPersist?.shouldDeliver,
          );
          if (recorded && !sent) afterPersist?.refund();
        } catch (error) {
          if (!recorded || !attempt) throw error;
          attempt.error = sanitizePauseText(String(error));
          await persist();
          uncertain = true;
          throw error;
        }
        if (recorded) {
          delete state.uncertainSubmission;
          await persist();
        }
      });
    } catch (error) {
      conversation.check();
      if (!uncertain) throw error;
    }
  };
  const restoreObservation = async (file: string) => {
    conversation.restoreAssignment(file);
    if (!(await (input.prepareObservation ?? input.prepareRetry)()))
      throw new Error(
        "unable to recover: missing exact native Session for confirmed delivery",
      );
    // Native identity verification may have temporarily observed a Probe.
    conversation.restoreAssignment(file);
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
      const accepted = await input.recheck();
      if (accepted || response === "c") {
        delete state.uncertainSubmission;
        await persist();
        if (!accepted) await restoreObservation(pending.handoffPath);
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
      await send(
        { text, assignmentId, handoffPath },
        async () => !(await input.recheck()),
      );
    }
  };
  return {
    resolve,
    async submit(message: AssignmentSubmission, recheck = false) {
      await send(
        message,
        recheck ? async () => !(await input.recheck()) : undefined,
      );
      await resolve();
    },
    async followup<R>(options: {
      kind: FollowupKind;
      limit: number;
      assignmentId: string;
      file: string;
      observe: () => Promise<HandoffObservation<R>>;
      message: (reason?: string) => AssignmentSubmission;
    }): Promise<boolean> {
      const { kind, limit, assignmentId, file, observe } = options;
      const budget = (state.budget ??= { recovery: 0, correction: 0 });
      let reason: string | undefined;
      const required = async () => {
        const observed = await observe();
        if (kind === "recovery") return observed.kind === "missing";
        if (observed.kind !== "invalid") return false;
        reason =
          observed.error instanceof Error
            ? observed.error.message
            : String(observed.error);
        return true;
      };
      if (!budget.exhausted && !(await required())) return true;
      const exhausted = budget.exhausted === kind || budget[kind] >= limit;
      if (exhausted) {
        budget.exhausted = kind;
        await persist();
        input.decisionSignal?.throwIfAborted();
        await pauseForOperator(
          operator,
          `Agent Handoff ${kind} budget exhausted (limit ${limit}). Retry the ${kind} after checking the Handoff.`,
          conversation.signal,
          true,
          {
            operation:
              kind === "recovery" ? "agent_recovery" : "handoff_correction",
            scope: input.scope(assignmentId),
            references: { ...operator.pauseReferences?.(), handoffPath: file },
          },
        );
      }
      const reset = async () => {
        if (exhausted) {
          budget[kind] = 0;
          delete budget.exhausted;
          await persist();
        }
      };
      if (!(await required())) {
        await reset();
        return true;
      }
      if (!(await input.prepareRetry())) return false;
      let charged = false;
      await send(
        () => {
          // Admission has reconciled the old path; publish the transition and intent together.
          if (exhausted) budget[kind] = 0;
          delete budget.exhausted;
          budget[kind]++;
          charged = true;
          if (kind === "correction") conversation.settleAssignment();
          return options.message(reason);
        },
        required,
        kind === "recovery"
          ? {
              shouldDeliver: required,
              refund: () => {
                budget.recovery--;
              },
            }
          : undefined,
      );
      if (!charged) await reset();
      await resolve();
      return true;
    },
  };
}

type HandoffObservation<R> =
  | { kind: "missing" }
  | { kind: "invalid"; error: unknown }
  | { kind: "valid"; result: R };

export async function validateAssignmentHandoff<R>(
  conversation: NativeConversation,
  file: string,
  accept: (text: string) => R | Promise<R>,
): Promise<HandoffObservation<R>> {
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
  rejectInvalid?: (error: unknown) => void,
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
    if (observed.kind === "invalid") rejectInvalid?.(observed.error);
    return observed;
  };
  return {
    get result() {
      return result;
    },
    observe,
    async recheck() {
      const current = await observe();
      return current.kind === "valid";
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
