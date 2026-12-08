import { stripVTControlCharacters } from "node:util";
import type { PauseAction, WorkScope } from "../adapter.ts";
import type { AuditEvent, AuditLog } from "../audit.ts";
import type { TerminalConfirmations } from "./confirmations.ts";
import type { OperationProgress } from "../recovery.ts";
import type { Clock, OperatorIO, RetryPolicy } from "./contracts.ts";

export function sanitizePauseText(message: unknown): string {
  let text: string;
  try {
    text = String(message);
  } catch {
    return "Unprintable diagnostic";
  }
  return stripVTControlCharacters(text)
    .replace(/https?:\/\/[^\s/@]+@/giu, "https://[redacted]@")
    .replace(/(?:gh[pousr]_[a-z0-9_]+|github_pat_[a-z0-9_]+)/giu, "[redacted]")
    .replace(
      /(Bearer\s+|(?:token|password|secret)=)[^\s&]+/giu,
      "$1[redacted]",
    );
}

export class OperatorCancelled extends Error {}
export class PauseInvalidated extends Error {}
export class OperationStopped extends Error {}
export class TicketSkipped extends Error {}
export class RunFault extends Error {}

export async function cancellableSleep(
  clock: Clock,
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  return cancellableOperation(() => clock.sleep(milliseconds, signal), signal);
}

export async function cancellableOperation<T>(
  action: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([action(), cancelled]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export interface OperationOptions<T> {
  operator?: OperatorIO;
  gateExemption?: "observation" | "persistence" | "cleanup";
  retry?: "automatic" | "manual" | "never";
  auditResult?: (result: T) => "succeeded" | "skipped";
  reconcile?: () => Promise<
    { outcome: "pending" } | { outcome: "completed"; result: T }
  >;
  recovery?: {
    states: Record<string, OperationProgress>;
    key: string;
    persist: () => Promise<void>;
  };
}

// A rejected bound cannot cancel the underlying I/O or prove that no effect occurred.
export async function boundedOperation<T>(
  action: () => Promise<T>,
  description: string,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `${description} timed out after 60000ms; operation may be partial`,
          ),
        ),
      60_000,
    );
    abort = () => {
      const reason: unknown = signal?.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([action(), stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function scopeOperator(
  operator: OperatorIO,
  scope: string | undefined = operator.skipScope,
  identity: () => string = () => scope ?? "Run",
  pauseScope: () => WorkScope = () =>
    operator.pauseScope?.() ?? { kind: "run" },
  references = operator.pauseReferences,
): OperatorIO {
  return {
    ...(scope === undefined ? {} : { skipScope: scope }),
    pauseScope,
    ...(operator.admissionRevision
      ? { admissionRevision: () => operator.admissionRevision!() }
      : {}),
    ...(references ? { pauseReferences: references } : {}),
    ...(operator.intervene ? { intervene: () => operator.intervene!() } : {}),
    ...(operator.advance
      ? {
          advance: <T>(
            action: () => Promise<T>,
            target?: WorkScope,
            signal?: AbortSignal,
          ) => operator.advance!(action, target ?? pauseScope(), signal),
        }
      : {}),
    write: (message) => operator.write(message),
    pause: (message, signal, origin, allowsSkip, details) =>
      operator.pause(
        message,
        signal,
        origin ?? identity(),
        allowsSkip ?? Boolean(scope),
        {
          scope: pauseScope(),
          ...(references ? { references: references() } : {}),
          ...details,
        },
      ),
  };
}

export function serializeOperator(
  operator: OperatorIO,
  controller: AbortController,
  signal: AbortSignal,
  confirmations: TerminalConfirmations,
  {
    clock = { now: () => new Date() },
    logPath,
  }: { clock?: Pick<Clock, "now">; logPath?: string } = {},
): OperatorIO & {
  advance<T>(
    action: () => Promise<T>,
    scope?: WorkScope,
    requestSignal?: AbortSignal,
  ): Promise<T>;
} {
  let holds = 0;
  let resumed: Promise<void>;
  let resume!: () => void;
  const intervene = () => {
    if (holds++ === 0)
      resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
    return () => {
      if (--holds === 0) resume();
    };
  };
  const advance = async <T>(
    action: () => Promise<T>,
    scope: WorkScope = { kind: "run" },
    requestSignal = signal,
  ): Promise<T> => {
    if (holds) await cancellableOperation(() => resumed, requestSignal);
    return confirmations.advance(
      scope,
      () => (holds ? advance(action, scope, requestSignal) : action()),
      requestSignal,
    );
  };
  return {
    intervene,
    advance,
    admissionRevision: () => confirmations.admissionRevision,
    write: (message) => operator.write(message),
    async pause(message, requestSignal, identity, allowsSkip = false, details) {
      const scope = details?.scope ?? { kind: "run" };
      const legal: PauseAction[] = [
        ...(details?.allowedActions ?? [details?.action ?? "retry", "cancel"]),
      ];
      if (!details?.allowedActions && allowsSkip && scope.kind === "issue")
        legal.splice(1, 0, "skip");
      const operation = details?.operation ?? "workflow_intervention";
      try {
        const response = await confirmations.open(
          {
            scope,
            message: !identity
              ? message
              : `[Operator Pause] ${identity}: ${message}`,
            allowedActions: legal,
            operation,
            reason: {
              code: "INTERVENTION_REQUIRED",
              message: details?.reason ?? message,
            },
            openedAt: clock.now().toISOString(),
            ...(logPath ? { logPath } : {}),
            ...details?.references,
          },
          requestSignal,
        );
        if (response === "q" || response === null)
          controller.abort(new OperatorCancelled("operator cancelled"));
        return response;
      } catch (error) {
        if (
          !requestSignal?.aborted &&
          !(error instanceof PauseInvalidated || error instanceof TicketSkipped)
        )
          controller.abort(error);
        throw error;
      }
    },
  };
}

export async function supervisedAuditWrite(
  action: () => Promise<void>,
  operator: OperatorIO,
  signal?: AbortSignal,
): Promise<void> {
  let release: (() => void) | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      try {
        await action();
        return;
      } catch {
        release ??= operator.intervene?.();
        await pauseForOperator(
          operator,
          "Audit write failed. Retry the same log action.",
          signal,
          false,
          { scope: { kind: "run" }, operation: "audit_write" },
        );
      }
    }
  } finally {
    release?.();
  }
}

export async function pauseForOperator(
  operator: OperatorIO,
  reason: string,
  signal?: AbortSignal,
  allowsSkip = false,
  details?: Parameters<OperatorIO["pause"]>[4],
): Promise<void> {
  for (;;) {
    signal?.throwIfAborted();
    const skip =
      allowsSkip &&
      Boolean(operator.skipScope) &&
      operator.pauseScope?.().kind !== "run";
    const response = await operator.pause(
      `${reason} Enter to retry, ${skip ? `s to skip ${operator.skipScope}, ` : ""}q/EOF to cancel. Other input is unsupported.`,
      signal,
      undefined,
      skip,
      { ...details, reason },
    );
    signal?.throwIfAborted();
    if (response === "q" || response === null)
      throw new OperatorCancelled("operator cancelled");
    if (response === "") return;
    if (response === "s" && skip)
      throw new TicketSkipped(
        `skipped ${operator.skipScope}; side effects may remain, including unknown resources from unobserved writes`,
      );
    operator.write("Unsupported input.");
  }
}

interface ExternalOperation<T> extends OperationOptions<T> {
  action: () => Promise<T>;
  audit: AuditLog;
  event: (attempt: number) => Omit<AuditEvent, "result" | "error">;
  clock: Clock;
  operator: OperatorIO;
  retryPolicy: RetryPolicy;
  signal?: AbortSignal;
}

async function attemptOperation<T>(
  operation: ExternalOperation<T>,
  attempt: number,
  recheck: boolean,
): Promise<
  { outcome: "succeeded"; result: T } | { outcome: "failed"; error: unknown }
> {
  const { signal, operator } = operation;
  signal?.throwIfAborted();
  const event = operation.event(attempt);
  const record = (result: string, error: string | null) =>
    supervisedAuditWrite(
      () => operation.audit.append({ ...event, result, error }),
      operator,
      signal,
    );
  await record("started", null);
  let result: T;
  try {
    const observed = recheck ? await operation.reconcile?.() : undefined;
    result =
      observed?.outcome === "completed"
        ? observed.result
        : await operation.action();
  } catch (error) {
    signal?.throwIfAborted();
    await record(
      "failed",
      error instanceof Error ? error.message : String(error),
    );
    if (
      error instanceof OperatorCancelled ||
      error instanceof OperationStopped ||
      error instanceof RunFault ||
      error instanceof TicketSkipped
    )
      throw error;
    const state = await operation.reconcile?.();
    if (state?.outcome !== "completed") {
      if (operation.retry === "never") throw error;
      return { outcome: "failed", error };
    }
    result = state.result;
  }
  // Logging recovery must never replay the completed business action.
  await record(operation.auditResult?.(result) ?? "succeeded", null);
  signal?.throwIfAborted();
  return { outcome: "succeeded", result };
}

// Source policy: additional attempts, last delay reused, then non-Agent pause.
export async function externalRead<T>(
  operation: ExternalOperation<T>,
): Promise<T> {
  const { signal, operator, retryPolicy: policy } = operation;
  const retries =
    operation.retry === undefined || operation.retry === "automatic"
      ? policy.operationRetry
      : 0;
  const recovery = operation.recovery;
  const persist = async (state?: OperationProgress) => {
    if (!recovery) return;
    if (state) recovery.states[recovery.key] = state;
    else delete recovery.states[recovery.key];
    await recovery.persist();
  };
  let progress = recovery?.states[recovery.key] ?? { consumed: 0, error: "" };
  let recheck = false;
  for (;;) {
    if (progress.consumed > retries) {
      await pauseForOperator(
        operator,
        `Operation failed: ${progress.error || "previous attempt did not complete"}`,
        signal,
        true,
        { operation: operation.event(1).operation },
      );
      recheck = true;
      progress = { consumed: 0, error: "" };
      await persist();
      continue;
    }
    signal?.throwIfAborted();
    if (progress.notBefore !== undefined) {
      const remaining = progress.notBefore - operation.clock.now().getTime();
      if (remaining > 0) await operation.clock.sleep(remaining);
      signal?.throwIfAborted();
      delete progress.notBefore;
    }
    const attempt = progress.consumed + 1;
    // Manual creation first reconciles any retained resource on recovery.
    if (operation.retry !== "manual") {
      progress.consumed = attempt;
      await persist(progress);
    }
    const result = await attemptOperation(operation, attempt, recheck);
    recheck = false;
    if (result.outcome === "succeeded") {
      if (progress.consumed) await persist();
      return result.result;
    }
    progress.consumed = attempt;
    progress.error =
      result.error instanceof Error
        ? result.error.message
        : String(result.error);
    if (progress.consumed <= retries) {
      const delay =
        policy.operationRetryDelay[
          Math.min(progress.consumed - 1, policy.operationRetryDelay.length - 1)
        ]!;
      progress.notBefore = operation.clock.now().getTime() + delay * 1000;
    }
    await persist(progress);
  }
}
