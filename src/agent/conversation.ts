import { setImmediate } from "node:timers/promises";
import { stat } from "node:fs/promises";
import path from "node:path";
import type {
  AgentConfig,
  AgentEvent,
  PlatformAdapter,
  OpenedSession,
  SessionOptions,
  SessionHandle,
} from "../adapter.ts";
import { readHandoff } from "./handoff.ts";
import type { Clock, OperatorIO } from "../run/contracts.ts";
import type { AssignmentSubmission } from "../recovery.ts";
import { boundedOperation, cancellableOperation } from "../run/operations.ts";

// A single registry covers every Issue and manual takeover in the Run.
export function ownSessions(adapter: PlatformAdapter) {
  const live = new Map<
    SessionHandle,
    {
      closing?: Promise<void>;
      revoked: boolean;
      signal: AbortSignal;
      release?: () => Promise<void>;
      subscribing?: boolean;
    }
  >();
  const open = (
    options: SessionOptions,
    action: () => Promise<OpenedSession>,
  ) =>
    boundedOperation(
      async () => {
        const session = await action();
        if (
          !session ||
          typeof session.handle !== "object" ||
          session.handle === null ||
          live.has(session.handle)
        )
          throw new Error("Invalid or duplicate owned Session handle");
        live.set(session.handle, { revoked: false, signal: options.signal });
        return session;
      },
      "Agent Session launch is uncertain",
      options.signal,
    );
  return {
    startSession: (options) =>
      open(options, () => adapter.startSession(options)),
    resumeSession: (options) =>
      open(options, () => adapter.resumeSession(options)),
    sendMessage(handle, message) {
      const state = live.get(handle);
      if (!state || state.revoked)
        throw new Error("Unknown or revoked owned Session");
      state.signal.throwIfAborted();
      return adapter.sendMessage(handle, message);
    },
    ...(adapter.subscribeSessionEvents
      ? {
          async subscribeSessionEvents(
            handle: SessionHandle,
            onEvent: (event: AgentEvent) => void,
          ) {
            const state = live.get(handle);
            if (!state || state.revoked)
              throw new Error("Unknown or revoked owned Session");
            state.signal.throwIfAborted();
            state.subscribing = true;
            let unsubscribe;
            try {
              unsubscribe = await adapter.subscribeSessionEvents!(
                handle,
                (event) => {
                  if (!state.revoked && !state.signal.aborted) onEvent(event);
                },
              );
            } finally {
              delete state.subscribing;
            }
            let releasing: Promise<void> | undefined;
            return (state.release = () => {
              state.revoked = true;
              return (releasing ??= Promise.resolve()
                .then(unsubscribe)
                .catch((error: unknown) => {
                  releasing = undefined;
                  throw error;
                }));
            });
          },
        }
      : {}),
    async closeSession(handle: SessionHandle, signal?: AbortSignal) {
      const state = live.get(handle);
      if (!state) throw new Error("Unknown owned Session");
      state.revoked = true;
      if (state.subscribing)
        throw new Error(
          "Session subscription establishment is unresolved; retained owned Session",
        );
      // A timed-out caller must not release ownership before closure is acknowledged.
      await boundedOperation(
        () =>
          (state.closing ??= Promise.resolve()
            .then(async () => {
              await state.release?.();
              await adapter.closeSession(handle);
            })
            .catch((error: unknown) => {
              delete state.closing;
              throw error;
            })),
        "Session cleanup is unresolved",
        signal,
      );
      if (live.get(handle) === state) live.delete(handle);
    },
    dispose: () => adapter.dispose(),
  } satisfies PlatformAdapter;
}

export class NativeConversation {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private opened?: OpenedSession;
  private queue = Promise.resolve();
  private activeHandoff?: string;
  private observation?: Promise<Awaited<ReturnType<typeof readHandoff>>>;
  private recheckPending = false;
  private foregroundReadWaiting = false;
  private ready = false;
  private readiness = new AbortController();
  private unsubscribe?: () => Promise<void>;

  private readonly adapter: PlatformAdapter;

  private readonly operator:
    Pick<OperatorIO, "advance" | "admissionRevision"> | undefined;

  constructor(
    adapter: PlatformAdapter,
    signal?: AbortSignal,
    operator?: Pick<OperatorIO, "advance" | "admissionRevision">,
  ) {
    this.operator = operator;
    this.adapter = adapter;
    this.signal = signal
      ? AbortSignal.any([signal, this.controller.signal])
      : this.controller.signal;
  }

  async open(
    options: Omit<SessionOptions, "signal" | "command">,
    profile: AgentConfig,
    expected?: string,
  ) {
    this.check();
    if (
      !path.isAbsolute(options.cwd) ||
      !(await stat(options.cwd)).isDirectory()
    )
      throw new Error(
        "Session requires an absolute existing stage work directory",
      );
    const common = { ...options, signal: this.signal };
    const opened = await (expected === undefined
      ? this.adapter.startSession({ ...common, command: profile.start })
      : this.adapter.resumeSession({
          ...common,
          command: profile.resume.replaceAll("{sessionref}", () => expected),
          nativeSessionReference: expected,
        }));
    if (!opened || typeof opened.handle !== "object" || opened.handle === null)
      throw new Error("Invalid owned Session handle");
    this.opened = opened;
    this.check();
    return opened.nativeSessionReference;
  }

  async observe(reportCleanup: (error: unknown) => void) {
    this.check();
    if (!this.adapter.subscribeSessionEvents) return;
    try {
      await boundedOperation(
        async () => {
          this.unsubscribe = await this.adapter.subscribeSessionEvents!(
            this.opened!.handle,
            (event) => {
              if (this.signal.aborted) return;
              if (event.type === "session_closed")
                this.controller.abort(
                  new Error("Agent Session unexpectedly closed"),
                );
              else if (event.type === "input_ready" && this.activeHandoff) {
                this.ready = true;
                // Read independently of the submission acknowledgement.
                if (this.observation || this.foregroundReadWaiting)
                  this.recheckPending = true;
                else void this.startHandoffRead(this.activeHandoff);
                this.readiness.abort();
              }
            },
          );
          if (this.signal.aborted)
            await this.revokeAndUnsubscribe(reportCleanup);
        },
        "Session event subscription is unresolved",
        this.signal,
      );
      this.check();
    } catch (error) {
      this.check();
      throw new Error(`Session event subscription failed: ${String(error)}`, {
        cause: error,
      });
    }
  }

  async waitForHandoffPoll(clock: Clock) {
    this.check();
    if (!this.adapter.subscribeSessionEvents) {
      await cancellableOperation(
        () => clock.sleep(250, this.signal),
        this.signal,
      );
      return;
    }
    if (this.ready) return;
    const readiness = this.readiness;
    try {
      const signal = AbortSignal.any([this.signal, readiness.signal]);
      await cancellableOperation(() => clock.sleep(250, signal), signal);
    } catch (error) {
      this.check();
      if (!readiness.signal.aborted) throw error;
    } finally {
      this.readiness = new AbortController();
    }
  }

  async unsubscribeEvents() {
    const unsubscribe = this.unsubscribe;
    if (!unsubscribe) return;
    await boundedOperation(
      unsubscribe,
      "Session subscription cleanup is unresolved",
    );
    if (this.unsubscribe === unsubscribe) delete this.unsubscribe;
  }

  async revokeAndUnsubscribe(reportCleanup: (error: unknown) => void) {
    this.revoke();
    try {
      await this.unsubscribeEvents();
    } catch {
      try {
        await this.unsubscribeEvents();
      } catch (error) {
        reportCleanup(error);
      }
    }
  }

  private startHandoffRead(file: string) {
    this.recheckPending = false;
    const observation = readHandoff(file);
    this.observation = observation;
    const finished = () => {
      delete this.observation;
      if (
        this.recheckPending &&
        !this.foregroundReadWaiting &&
        !this.signal.aborted &&
        this.activeHandoff
      )
        void this.startHandoffRead(this.activeHandoff);
    };
    void observation.then(finished, finished);
    return observation;
  }

  async readAssignmentHandoff(file: string) {
    this.foregroundReadWaiting = true;
    try {
      while (this.observation) await this.observation.catch(() => undefined);
      // A publication may have changed while submission was outstanding.
      this.check();
      return this.startHandoffRead(file);
    } finally {
      this.foregroundReadWaiting = false;
    }
  }

  submit(
    message:
      | (AssignmentSubmission & { messageId: string })
      | (() => Promise<AssignmentSubmission & { messageId: string }>),
    shouldSend?: () => Promise<boolean>,
    shouldDeliver?: () => Promise<boolean>,
  ): Promise<boolean> {
    let expired = false;
    let acknowledged = false;
    let startDelivery!: () => void;
    const deliveryStarted = new Promise<void>((resolve) => {
      startDelivery = resolve;
    });
    const advance = <T>(action: () => Promise<T>) =>
      this.operator?.advance
        ? this.operator.advance(action, undefined, this.signal)
        : action();
    const admitted = async (
      guard: (() => Promise<boolean>) | undefined,
      action: () => Promise<boolean>,
    ): Promise<boolean> => {
      for (;;) {
        const revision = await advance(async () => {
          this.check();
          if (expired) return undefined;
          const revision = this.operator?.admissionRevision?.() ?? 0;
          if (guard && !(await guard())) return undefined;
          return revision;
        });
        if (revision === undefined) return false;
        const sent = await advance(async () => {
          this.check();
          if (expired) return false;
          if (guard && revision !== (this.operator?.admissionRevision?.() ?? 0))
            return undefined;
          return action();
        });
        if (sent !== undefined) return sent;
      }
    };
    const queued = this.queue;
    const next = cancellableOperation(() => queued, this.signal).then(() =>
      admitted(shouldSend, async () => {
        const prepared =
          typeof message === "function" ? await message() : message;
        const deliver = async () => {
          this.check();
          if (expired) return false;
          this.activeHandoff = prepared.handoffPath;
          this.ready = false;
          this.recheckPending = false;
          this.readiness = new AbortController();
          startDelivery();
          await this.adapter.sendMessage(this.opened!.handle, {
            messageId: prepared.messageId,
            assignmentId: prepared.assignmentId,
            text: prepared.text,
          });
          acknowledged = true;
          return true;
        };
        // Persistence can block admission or allow new evidence on a recovery path.
        return typeof message === "function"
          ? admitted(shouldDeliver, deliver)
          : deliver();
      }),
    );
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.queue = queued.then(() => settled);
    // An admitted deferred intent must finish persisting even on cancellation.
    const waiting =
      typeof message === "function"
        ? next
        : cancellableOperation(() => next, this.signal);
    const outcome = Promise.race([
      waiting,
      deliveryStarted.then(() =>
        boundedOperation(
          () => next,
          "Agent message delivery is uncertain",
          this.signal,
        ),
      ),
    ]);
    return outcome.catch(async (error: unknown) => {
      expired = true;
      // An acknowledgement already settling in this turn is evidence, even on cancellation.
      if (this.signal.aborted) {
        await setImmediate();
        if (acknowledged) return true;
      }
      throw error;
    });
  }

  check() {
    this.signal.throwIfAborted();
  }

  takeReadiness() {
    const ready = this.ready;
    this.ready = false;
    return ready;
  }

  restoreAssignment(file: string) {
    if (this.activeHandoff === file) return;
    // Switching observation does not dispatch input or invalidate Session readiness.
    this.recheckPending = false;
    this.activeHandoff = file;
  }

  settleAssignment() {
    this.ready = false;
    delete this.activeHandoff;
    this.recheckPending = false;
    this.readiness = new AbortController();
  }

  revoke() {
    this.controller.abort();
  }

  async close() {
    this.revoke();
    await this.unsubscribeEvents();
    if (this.opened) await this.adapter.closeSession(this.opened.handle);
  }
}
