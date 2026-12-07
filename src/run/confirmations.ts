import { randomUUID } from "node:crypto";
import type { PauseAction, PauseDetails, WorkScope } from "../adapter.ts";
import type { OperatorIO } from "./contracts.ts";
import {
  cancellableOperation,
  sanitizePauseText,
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

interface PendingConfirmation {
  details: Omit<PauseDetails, "state">;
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

export class PauseResponseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

export class TerminalConfirmations {
  private readonly pending: PendingConfirmation[] = [];
  private reading = false;
  private revision = 0;
  private completed = false;
  private readonly exit = new AbortController();
  private cancelTask: Promise<void> | undefined;
  private readonly skippedIssues = new Set<number>();

  private readonly operator: Pick<
    OperatorIO,
    "pause" | "write" | "confirmationStatus"
  >;
  private readonly signal: AbortSignal;
  readonly runId: string;
  private readonly cancelRun: (() => void) | undefined;
  private readonly onOpened: ((pause: PauseDetails) => void) | undefined;

  constructor(
    operator: Pick<OperatorIO, "pause" | "write" | "confirmationStatus">,
    signal: AbortSignal,
    runId: string = randomUUID(),
    cancelRun?: () => void,
    onOpened?: (pause: PauseDetails) => void,
  ) {
    this.operator = operator;
    this.signal = signal;
    this.runId = runId;
    this.cancelRun = cancelRun;
    this.onOpened = onOpened;
  }

  get exitSignal(): AbortSignal {
    return this.exit.signal;
  }

  get cancellationRequested(): boolean {
    return (
      this.cancelTask !== undefined ||
      this.signal.reason instanceof OperatorCancelled
    );
  }

  get cancelling(): boolean {
    return this.signal.aborted || this.cancelTask !== undefined;
  }

  end(): Promise<void> {
    if (!this.completed && !this.cancelling) this.cancel();
    // Do not interrupt the exit wait until the write is acknowledged.
    setImmediate(() => this.exit.abort());
    return Promise.resolve();
  }

  // Evidence spanning an asynchronous admission must be refreshed if a Pause opened.
  get admissionRevision(): number {
    return this.revision;
  }

  get status(): ConfirmationStatus {
    const identities = this.pending.map(({ details }) => ({
      id: details.pauseId,
      message: details.message,
    }));
    return { active: identities[0], pending: identities.slice(1) };
  }

  get pauses(): PauseDetails[] {
    return this.pending.map(({ details }, index) => ({
      ...structuredClone(details),
      state: index === 0 ? "active" : "queued",
    }));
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
    return this.enqueue(
      {
        ...structuredClone(details),
        message,
        reason: {
          ...details.reason,
          message: sanitizePauseText(details.reason.message),
        },
        pauseId: id,
      },
      signal,
    );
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
      ({ details }) => details.pauseId === pauseId,
    );
    const scope = entry?.details.scope;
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
    const actions = entry.details.allowedActions;
    if (!actions.includes(action))
      return Promise.reject(
        new PauseResponseError(
          "ACTION_NOT_ALLOWED",
          "Action is not allowed for this Pause",
        ),
      );
    const line = {
      retry: actions.includes("continue") ? "r" : "",
      restart: "",
      skip: "s",
      cancel: "q",
      continue: "c",
    }[action];
    if (action === "cancel") {
      this.cancel(entry);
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

  private cancel(accepted?: PendingConfirmation): void {
    const invalidated = this.pending.filter((other) => other !== accepted);
    // Cancellation is accepted now; stop admitting work before executing it.
    this.cancelTask = new Promise<void>((resolve) => {
      setImmediate(() => {
        this.cancelRun?.();
        for (const other of invalidated)
          other.reject(new OperatorCancelled("operator cancelled"));
        accepted?.resolve("q");
        resolve();
      });
    });
    for (const other of [...this.pending]) this.remove(other, false);
    this.operator.confirmationStatus?.(this.status);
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
      const blocked = this.pending.find(({ details }) => {
        const paused = details.scope;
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

  finish(cancelled = false): void {
    if (cancelled) {
      if (!this.cancelling) this.cancel();
      return;
    }
    this.completed = true;
    for (const entry of [...this.pending]) {
      this.remove(entry);
      entry.reject(new PauseInvalidated("Run completed"));
    }
  }

  invalidateIssue(number: number): void {
    for (const entry of [...this.pending]) {
      const scope = entry.details.scope;
      if (scope?.kind !== "issue" || scope.issue.issueNumber !== number)
        continue;
      this.remove(entry);
      entry.reject(new PauseInvalidated("Issue ended"));
    }
  }

  private enqueue(
    details: Omit<PauseDetails, "state">,
    requestSignal?: AbortSignal,
  ): Promise<string | null> {
    const signal = AbortSignal.any(
      requestSignal ? [this.signal, requestSignal] : [this.signal],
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
        details,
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
      this.revision++;
      this.pending.push(entry);
      this.operator.confirmationStatus?.(this.status);
      this.onOpened?.({
        ...structuredClone(details),
        state: this.pending.length === 1 ? "active" : "queued",
      });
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
    const { details } = entry;
    const signal = AbortSignal.any([entry.signal, entry.input.signal]);
    try {
      for (;;) {
        const response = await cancellableOperation(
          () =>
            Promise.resolve().then(() => {
              signal.throwIfAborted();
              return this.operator.pause(details.message, signal);
            }),
          signal,
        );
        const action = actionFor(response, details.allowedActions);
        if (action && details.allowedActions.includes(action)) {
          await this.respondToPause(this.runId, details.pauseId, action);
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
