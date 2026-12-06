import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import type {
  AgentConfig,
  PlatformAdapter,
  OpenedSession,
  SessionOptions,
} from "../adapter.ts";
import { boundedOperation } from "../run/operations.ts";

export class NativeConversation {
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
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
