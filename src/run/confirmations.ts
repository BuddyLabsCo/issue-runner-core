import { stripVTControlCharacters } from "node:util";
import { randomUUID } from "node:crypto";
import type { PauseAction, PauseDetails, WorkScope } from "../adapter.ts";
import type { OperatorIO } from "./contracts.ts";
import {
  cancellableOperation,
  OperatorCancelled,
  PauseInvalidated,
  TicketSkipped,
} from "./operations.ts";

interface ConfirmationIdentity {
  id: string;
  message: string;
}

export interface ConfirmationStatus {
  active: ConfirmationIdentity | undefined;
  pending: readonly ConfirmationIdentity[];
}

interface ConfirmationRequest extends ConfirmationIdentity {
  accepts(response: string): boolean;
  signal?: AbortSignal;
  details?: Omit<PauseDetails, "state">;
}

interface PendingConfirmation {
  request: ConfirmationRequest;
  signal: AbortSignal;
  input: AbortController;
  finished: Promise<Error | undefined>;
  resolve(response: string | null): void;
  reject(reason: unknown): void;
  cancel(this: void): void;
}

function actionFor(
  line: string | null,
  actions: readonly PauseAction[],
): PauseAction | undefined {
  if (line === null || line === "q") return "cancel";
  if (line === "s") return "skip";
  if (line === "c") return "continue";
  if (line === "r") return "retry";
  if (line === "" && !actions.includes("continue")) {
    const defaults = actions.filter(
      (action) => action === "retry" || action === "restart",
    );
    if (defaults.length === 1) return defaults[0];
  }
}

function sanitizePauseText(message: string): string {
  return stripVTControlCharacters(message)
    .replace(/https?:\/\/[^\s/@]+@/giu, "https://[redacted]@")
    .replace(/(?:gh[pousr]_[a-z0-9_]+|github_pat_[a-z0-9_]+)/giu, "[redacted]")
    .replace(
      /(Bearer\s+|(?:token|password|secret)=)[^\s&]+/giu,
      "$1[redacted]",
    );
}

class PauseResponseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export class TerminalConfirmations {
  private readonly pending: PendingConfirmation[] = [];
  private reading = false;
  private completed = false;
  private cancelTask: Promise<void> | undefined;
  private readonly skippedIssues = new Set<number>();

  private readonly operator: Pick<
    OperatorIO,
    "pause" | "write" | "confirmationStatus"
  >;
  private readonly signal: AbortSignal;
  readonly runId: string;
  private readonly cancelRun: (() => void) | undefined;

  constructor(
    operator: Pick<OperatorIO, "pause" | "write" | "confirmationStatus">,
    signal: AbortSignal,
    runId: string = randomUUID(),
    cancelRun?: () => void,
  ) {
    this.operator = operator;
    this.signal = signal;
    this.runId = runId;
    this.cancelRun = cancelRun;
  }

  get status(): ConfirmationStatus {
    const identities = this.pending.map(({ request }) => ({
      id: request.id,
      message: request.message,
    }));
    return { active: identities[0], pending: identities.slice(1) };
  }

  get pauses(): PauseDetails[] {
    return this.pending.flatMap(({ request }, index) =>
      request.details
        ? [
            {
              ...structuredClone(request.details),
              state: index === 0 ? ("active" as const) : ("queued" as const),
            },
          ]
        : [],
    );
  }

  open(
    details: Omit<PauseDetails, "pauseId" | "state">,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (
      details.scope.kind === "issue" &&
      this.skippedIssues.has(details.scope.issue.issueNumber)
    )
      return Promise.reject(
        new TicketSkipped(`skipped Issue #${details.scope.issue.issueNumber}`),
      );
    const id = randomUUID();
    const message = sanitizePauseText(details.message);
    return this.request({
      id,
      message,
      accepts: () => false,
      details: {
        ...structuredClone(details),
        message,
        reason: {
          ...details.reason,
          message: sanitizePauseText(details.reason.message),
        },
        pauseId: id,
      },
      ...(signal ? { signal } : {}),
    });
  }

  respondToPause(
    runId: string,
    pauseId: string,
    action: PauseAction,
  ): Promise<void> {
    if (runId !== this.runId)
      return Promise.reject(
        new PauseResponseError("RUN_NOT_FOUND", "Unknown Run"),
      );
    if (this.completed)
      return Promise.reject(
        new PauseResponseError("RUN_COMPLETED", "Run has finished"),
      );
    if (this.signal.aborted || this.cancelTask)
      return Promise.reject(
        new PauseResponseError("RUN_CANCELLING", "Run is cancelling"),
      );
    const entry = this.pending.find(
      ({ request }) => request.id === pauseId && request.details,
    );
    const scope = entry?.request.details?.scope;
    if (
      !entry ||
      (scope?.kind === "issue" &&
        this.skippedIssues.has(scope.issue.issueNumber))
    )
      return Promise.reject(
        new PauseResponseError(
          "PAUSE_NOT_FOUND",
          "Pause is no longer unresolved",
        ),
      );
    const actions = entry.request.details!.allowedActions;
    if (!actions.includes(action))
      return Promise.reject(
        new PauseResponseError(
          "ACTION_NOT_ALLOWED",
          "Action is not allowed for this Pause",
        ),
      );
    const line = {
      retry: "",
      restart: "",
      skip: "s",
      cancel: "q",
      continue: "c",
    }[action];
    if (action === "cancel") {
      const invalidated = this.pending.filter((other) => other !== entry);
      // Cancellation is accepted now; stop admitting work before executing it.
      this.cancelTask = new Promise<void>((resolve) => {
        setImmediate(() => {
          this.cancelRun?.();
          for (const other of invalidated)
            other.reject(new OperatorCancelled("operator cancelled"));
          entry.resolve(line);
          resolve();
        });
      });
      for (const other of [...this.pending]) this.remove(other, false);
      this.operator.confirmationStatus?.(this.status);
    } else {
      if (action === "skip" && scope?.kind === "issue") {
        this.skippedIssues.add(scope.issue.issueNumber);
        this.remove(entry, false);
        this.invalidateIssue(scope.issue.issueNumber);
        this.operator.confirmationStatus?.(this.status);
      } else this.remove(entry);
      // Accept the decision before the waiting workflow can execute it.
      setImmediate(() => entry.resolve(line));
    }
    return Promise.resolve();
  }

  async advance<T>(
    scope: WorkScope,
    action: () => Promise<T>,
    signal = this.signal,
  ): Promise<T> {
    for (;;) {
      if (this.cancelTask) {
        await this.cancelTask;
        throw new OperatorCancelled("operator cancelled");
      }
      signal.throwIfAborted();
      this.signal.throwIfAborted();
      if (this.completed) throw new PauseInvalidated("Run completed");
      if (
        scope.kind === "issue" &&
        this.skippedIssues.has(scope.issue.issueNumber)
      )
        throw new TicketSkipped(`skipped Issue #${scope.issue.issueNumber}`);
      const blocked = this.pending.find(({ request }) => {
        const paused = request.details?.scope;
        return (
          paused?.kind === "run" ||
          (paused?.kind === "issue" &&
            scope.kind === "issue" &&
            paused.issue.issueNumber === scope.issue.issueNumber)
        );
      });
      if (!blocked) return action();
      const failure = await cancellableOperation(
        () => blocked.finished,
        AbortSignal.any([signal, this.signal]),
      );
      if (failure) throw failure;
    }
  }

  finish(): void {
    this.completed = true;
    for (const entry of [...this.pending]) {
      this.remove(entry);
      entry.reject(new PauseInvalidated("Run completed"));
    }
  }

  invalidateIssue(number: number): void {
    for (const entry of [...this.pending]) {
      const scope = entry.request.details?.scope;
      if (scope?.kind !== "issue" || scope.issue.issueNumber !== number)
        continue;
      this.remove(entry);
      entry.reject(new PauseInvalidated("Issue ended"));
    }
  }

  request(request: ConfirmationRequest): Promise<string | null> {
    const signal = AbortSignal.any(
      request.signal ? [this.signal, request.signal] : [this.signal],
    );
    if (signal.aborted)
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error(String(signal.reason)),
      );
    if (this.completed)
      return Promise.reject(new PauseInvalidated("Run completed"));
    if (this.cancelTask)
      return Promise.reject(new OperatorCancelled("operator cancelled"));
    return new Promise((resolve, reject) => {
      let finished!: (error?: Error) => void;
      const entry: PendingConfirmation = {
        request,
        signal,
        input: new AbortController(),
        finished: new Promise<Error | undefined>((done) => {
          finished = done;
        }),
        resolve: (response) => {
          finished();
          resolve(response);
        },
        reject: (reason) => {
          const error =
            reason instanceof Error ? reason : new Error(String(reason));
          finished(error);
          reject(error);
        },
        cancel: () => {
          this.remove(entry);
          entry.reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error(String(signal.reason)),
          );
        },
      };
      signal.addEventListener("abort", entry.cancel, { once: true });
      this.pending.push(entry);
      this.operator.confirmationStatus?.(this.status);
      void this.display();
    });
  }

  private remove(entry: PendingConfirmation, notify = true): void {
    const index = this.pending.indexOf(entry);
    if (index < 0) return;
    this.pending.splice(index, 1);
    entry.signal.removeEventListener("abort", entry.cancel);
    entry.input.abort();
    if (notify) this.operator.confirmationStatus?.(this.status);
  }

  private async display(): Promise<void> {
    if (this.reading) return;
    const entry = this.pending[0];
    if (!entry) return;
    this.reading = true;
    const { request } = entry;
    const signal = AbortSignal.any([entry.signal, entry.input.signal]);
    try {
      for (;;) {
        const response = await cancellableOperation(
          () =>
            Promise.resolve().then(() => {
              signal.throwIfAborted();
              return this.operator.pause(request.message, signal);
            }),
          signal,
        );
        if (request.details) {
          const action = actionFor(response, request.details.allowedActions);
          if (action && request.details.allowedActions.includes(action)) {
            await this.respondToPause(this.runId, request.id, action);
            return;
          }
        } else if (response === null || request.accepts(response)) {
          this.remove(entry);
          entry.resolve(response);
          return;
        }
        this.operator.write("Unsupported input.");
      }
    } catch (error) {
      if (this.pending.includes(entry)) {
        this.remove(entry);
        entry.reject(error);
      }
    } finally {
      this.reading = false;
      void this.display();
    }
  }
}
