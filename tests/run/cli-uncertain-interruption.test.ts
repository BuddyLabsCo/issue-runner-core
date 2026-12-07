/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type {
  AgentMessage,
  AgentEvent,
  PlatformAdapter,
} from "../../src/adapter.ts";
import { child, parentDeliveryRun } from "../support/parent-run.ts";
import type { TerminalConfirmations } from "../../src/run/confirmations.ts";
import {
  committed,
  deferred,
  implementationRun,
  implementationProgress,
  publish,
} from "../support/implementation-run.ts";

await test(
  "an outstanding send is checkpointed before dispatch and restored as uncertainty",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t);
    await writeFile(
      path.join(fixture.directory, "prompts", "implement.md"),
      "First line\r\nSecond line\r",
    );
    const entered = deferred<void>();
    const ack = deferred<void>();
    const messages: AgentMessage[] = [];
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      return {
        ...base,
        async sendMessage(handle, message) {
          if (!message.text.startsWith("Implementation assignment\n"))
            return base.sendMessage(handle, message);
          messages.push(message);
          assert.ok(message.text.includes("First line\nSecond line"));
          assert.doesNotMatch(message.text, /\r/u);
          if (messages.length === 1) {
            const saved = await fixture.snapshot();
            assert.deepEqual(saved.uncertainSubmission, {
              ...message,
              handoffPath: saved.invocation!.path,
              error: "Submission acknowledgement not recorded",
            });
            assert.equal(saved.pendingPrompt, undefined);
            entered.resolve();
            await ack.promise;
            return;
          }
          await base.sendMessage(handle, message);
        },
      };
    };
    const running = fixture.run();
    await entered.promise;
    fixture.controller.abort();
    assert.equal((await running).summary.outcome, "cancelled");
    const saved = await fixture.snapshot();
    assert.equal(saved.uncertainSubmission!.messageId, messages[0]!.messageId);
    fixture.dependencies.signal = new AbortController().signal;
    let decisions = 0;
    fixture.dependencies.operator.pause = async (message) => {
      decisions++;
      assert.match(message, /message delivery is uncertain/);
      assert.equal(messages.length, 1);
      assert.equal(
        (await fixture.snapshot()).uncertainSubmission!.messageId,
        messages[0]!.messageId,
      );
      return "r";
    };
    try {
      assert.match(
        (await fixture.run()).summary.tickets![0]!.detail,
        /CI-ready/,
      );
      assert.equal(decisions, 1);
      assert.equal(messages.length, 2);
      assert.equal(messages[0]!.text, messages[1]!.text);
      assert.equal(messages[0]!.assignmentId, messages[1]!.assignmentId);
      assert.notEqual(messages[0]!.messageId, messages[1]!.messageId);
      assert.equal((await fixture.snapshot()).uncertainSubmission, undefined);
    } finally {
      ack.resolve();
    }
  },
);

await test(
  "a valid Handoff published while retry waits behind a Run Pause prevents transport",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t);
    let messages = 0;
    let control!: TerminalConfirmations;
    Object.assign(fixture.dependencies, {
      onPauseControl(value: TerminalConfirmations) {
        control = value;
      },
    });
    const first = deferred<void>();
    const gated = deferred<void>();
    fixture.dependencies.operator.pause = async () => {
      first.resolve();
      return new Promise(() => {
        /* Core control supplies decisions. */
      });
    };
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      return {
        ...base,
        async sendMessage(handle, message) {
          if (
            message.text.startsWith("Implementation assignment\n") &&
            ++messages === 1
          )
            throw new Error("acknowledgement lost");
          await base.sendMessage(handle, message);
        },
      };
    };
    let rechecks = 0;
    let retrying = false;
    let gate: Promise<string | null> | undefined;
    const inspect = fixture.dependencies.gitWorkspace.inspect.bind(
      fixture.dependencies.gitWorkspace,
    );
    fixture.dependencies.gitWorkspace.inspect = async (input) => {
      const evidence = await inspect(input);
      if (retrying && ++rechecks === 3) {
        gate = control.open({
          scope: { kind: "run" },
          message: "Run gate",
          allowedActions: ["retry", "cancel"],
          operation: "test_gate",
          reason: { code: "TEST", message: "Run gate" },
          openedAt: new Date(0).toISOString(),
        });
        gated.resolve();
      }
      return evidence;
    };
    const running = fixture.run();
    try {
      await first.promise;
      const saved = await fixture.snapshot();
      // Schema-valid but not independently verified until after the Run Pause opens.
      await publish(saved.invocation!.path, committed());
      retrying = true;
      await control.respondToPause(
        control.runId,
        control.pauses[0]!.pauseId,
        "retry",
      );
      await gated.promise;
      assert.equal(messages, 1);
      fixture.state.evidence.commits = committed().commits;
      await publish(saved.invocation!.path, committed());
      await control.respondToPause(
        control.runId,
        control.pauses[0]!.pauseId,
        "retry",
      );
      await gate;
      assert.match((await running).summary.tickets![0]!.detail, /CI-ready/);
      assert.equal(messages, 1);
      assert.ok(rechecks >= 4);
    } finally {
      fixture.controller.abort();
      await running;
    }
  },
);

for (const failure of ["subscribe", "closed", "probe"] as const) {
  await test(
    `Session ${failure} failure retains evidence and lets a sibling deliver`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await parentDeliveryRun(t, [child(51), child(52)]);
      const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
        fixture.dependencies.adapter,
      );
      const callbacks = new Map<object, (event: AgentEvent) => void>();
      const failedHandles = new Set<object>();
      const closed = new Set<object>();
      const failedSubmission = deferred<void>();
      const failedSubmissionEntered = deferred<void>();
      const started: string[] = [];
      const resumed: string[] = [];
      let failing = true;
      let disposed = 0;
      fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
        const base = await factory(...args);
        const adapter: PlatformAdapter = {
          ...base,
          async startSession(options) {
            const opened = await base.startSession(options);
            started.push(options.label);
            if (options.label.startsWith("issue-51 ")) {
              failedHandles.add(opened.handle);
              if (failure === "subscribe")
                return { ...opened, nativeSessionReference: "native-51" };
            }
            return opened;
          },
          async subscribeSessionEvents(handle, callback) {
            if (failing && failure === "subscribe" && failedHandles.has(handle))
              throw new Error("subscription failed");
            callbacks.set(handle, callback);
            return async () => {
              callbacks.delete(handle);
            };
          },
          async resumeSession(options) {
            resumed.push(options.nativeSessionReference);
            return base.resumeSession(options);
          },
          async sendMessage(handle, message) {
            assert.ok(
              callbacks.has(handle),
              "subscribe before Probe or business input",
            );
            if (
              failing &&
              failure !== "subscribe" &&
              !failedHandles.has(handle) &&
              message.text.startsWith("Implementation assignment")
            )
              await failedSubmissionEntered.promise;
            await base.sendMessage(handle, message);
            if (
              failing &&
              failure !== "subscribe" &&
              failedHandles.has(handle) &&
              message.text.startsWith(
                failure === "probe"
                  ? "Session Probe"
                  : "Implementation assignment",
              )
            ) {
              callbacks.get(handle)!({ type: "session_closed" });
              failedSubmissionEntered.resolve();
              // The Issue must fail even before this submission is acknowledged.
              await failedSubmission.promise;
            }
          },
          async closeSession(handle) {
            assert.ok(!callbacks.has(handle), "unsubscribe before close");
            closed.add(handle);
            await base.closeSession(handle);
          },
          async dispose() {
            assert.equal(callbacks.size, 0);
            assert.ok(
              [...failedHandles].every((handle) => !closed.has(handle)),
            );
            disposed++;
          },
        };
        return adapter;
      };
      const result = await fixture.run();
      failedSubmission.resolve();
      assert.equal(result.summary.outcome, "failed", JSON.stringify(result));
      assert.match(
        result.summary.failure!,
        failure === "subscribe" ? /subscription failed/ : /Session.*closed/,
      );
      assert.deepEqual(fixture.closures, [52]);
      assert.equal(started.length, 2);
      assert.equal(disposed, 1);
      const saved = await implementationProgress(fixture.directory, 51);
      assert.equal(
        saved.roles.implement?.sessionid,
        failure === "probe" ? undefined : "native-51",
      );
      assert.equal(saved.result, undefined);
      await access(saved.worktree);
      if (failure === "closed") await access(saved.invocation!.path);
      if (failure === "probe") {
        assert.equal(saved.phase, "probing");
        assert.equal(saved.invocation, undefined);
        await access(saved.probe!.path);
      }
      failing = false;
      let decisions = 0;
      if (failure !== "subscribe") {
        const pending =
          failure === "probe"
            ? saved.probe!.uncertainSubmission
            : saved.uncertainSubmission;
        assert.ok(pending);
        fixture.dependencies.operator.pause = async (message) => {
          decisions++;
          assert.match(message, /Issue #51.*message delivery is uncertain/);
          assert.deepEqual(fixture.closures, [52]);
          return "c";
        };
      }
      const next = await fixture.run();
      assert.equal(decisions, failure === "subscribe" ? 0 : 1);
      assert.equal(next.summary.outcome, "succeeded", JSON.stringify(next));
      assert.deepEqual(fixture.closures, [52, 51, 48]);
      assert.equal(started.length, 2, "no automatic Session restart");
      assert.deepEqual(resumed, failure === "closed" ? [] : ["native-51"]);
      assert.equal(
        fixture.dispatched.filter((number) => number === 51).length,
        1,
      );
    },
  );
}
