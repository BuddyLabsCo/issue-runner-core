import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import type {
  AgentConfig,
  PlatformAdapter,
  OpenedSession,
  SessionOptions,
  SessionHandle,
} from "../adapter.ts";
import { boundedOperation } from "../run/operations.ts";

// A single registry covers every Issue and manual takeover in the Run.
export function ownSessions(adapter: PlatformAdapter) {
  const live = new Map<
    SessionHandle,
    { closing?: Promise<void>; revoked: boolean }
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
        live.set(session.handle, { revoked: false });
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
      return adapter.sendMessage(handle, message);
    },
    async closeSession(handle: SessionHandle, signal?: AbortSignal) {
      const state = live.get(handle);
      if (!state) throw new Error("Unknown owned Session");
      state.revoked = true;
      // A timed-out caller must not release ownership before closure is acknowledged.
      await boundedOperation(
        () =>
          (state.closing ??= Promise.resolve()
            .then(() => adapter.closeSession(handle))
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

  private readonly adapter: PlatformAdapter;

  constructor(adapter: PlatformAdapter, signal?: AbortSignal) {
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

  submit(text: string, assignmentId: string): Promise<void> {
    const next = this.queue.then(async () => {
      this.check();
      await this.adapter.sendMessage(this.opened!.handle, {
        messageId: randomUUID(),
        assignmentId,
        text: text.replace(/\r\n?/gu, "\n"),
      });
    });
    this.queue = next.catch(() => undefined);
    return boundedOperation(
      () => next,
      "Agent message delivery is uncertain",
      this.signal,
    );
  }

  check() {
    this.signal.throwIfAborted();
  }

  revoke() {
    this.controller.abort();
  }

  async close() {
    this.revoke();
    if (this.opened) await this.adapter.closeSession(this.opened.handle);
  }
}
