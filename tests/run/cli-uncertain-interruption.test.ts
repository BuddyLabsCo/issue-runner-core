/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import fs, { access, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import test from "node:test";
import type {
  AgentMessage,
  AgentEvent,
  PlatformAdapter,
} from "../../src/adapter.ts";
import { testPause } from "../support/pause.ts";
import { observeNotifications } from "../support/scripted-adapter.ts";
import { child, parentDeliveryRun } from "../support/parent-run.ts";
import type { TerminalConfirmations } from "../../src/run/confirmations.ts";
import {
  committed,
  deferred,
  implementationRun,
  implementationProgress,
  publish,
} from "../support/implementation-run.ts";

for (const decision of ["dispatch", "cancel", "timeout"] as const) {
  await test(
    `ordinary Assignment delivery after a Run Pause: ${decision}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      const blocked = deferred<void>();
      const dispatched = deferred<void>();
      const ack = deferred<void>();
      let control!: TerminalConfirmations;
      let gateOpened = false;
      Object.assign(fixture.dependencies, {
        onPauseControl(value: TerminalConfirmations) {
          control = value;
          const advance = value.advance.bind(value);
          value.advance = (scope, action, signal) => {
            if (gateOpened && value.pauses.some((p) => p.scope.kind === "run"))
              blocked.resolve();
            return advance(scope, action, signal);
          };
        },
      });
      const notifications = observeNotifications(fixture.dependencies);
      fixture.dependencies.operator.pause = async (message) => {
        if (message.includes("Hold Assignment admission"))
          return new Promise(() => {
            /* Core control supplies the response. */
          });
        assert.match(message, /Agent message delivery is uncertain.*timed out/);
        return "q";
      };
      if (decision === "timeout")
        fixture.state.onTask = async () => {
          dispatched.resolve();
          await ack.promise;
        };

      const rename = fs.rename.bind(fs);
      t.mock.method(
        fs,
        "rename",
        async (...args: Parameters<typeof fs.rename>) => {
          await rename(...args);
          if (
            !gateOpened &&
            path.dirname(String(args[1])) ===
              path.join(fixture.directory, "recovery") &&
            String(args[1]).endsWith("-50.json") &&
            (await fixture.snapshot()).uncertainSubmission
          ) {
            gateOpened = true;
            void testPause(control, "Hold Assignment admission").catch(
              () => undefined,
            );
          }
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const running = fixture.run();
      try {
        await blocked.promise;
        const original = control.pauses[0]!;
        assert.equal(original.scope.kind, "run");
        const intent = (await fixture.snapshot()).uncertainSubmission!;
        assert.match(intent.text, /^Implementation assignment/u);
        assert.equal(fixture.state.taskCount, 0);

        t.mock.timers.tick(60_001);
        await setImmediate();
        assert.deepEqual(control.pauses, [original]);
        assert.equal(fixture.state.taskCount, 0);
        assert.deepEqual(
          (await fixture.snapshot()).uncertainSubmission,
          intent,
        );
        await control.respondToPause(
          control.runId,
          original.pauseId,
          decision === "cancel" ? "cancel" : "retry",
        );

        if (decision === "timeout") {
          await dispatched.promise;
          t.mock.timers.tick(60_000);
        }
        const result = await running;
        const saved = await fixture.snapshot();
        const pauses = notifications.filter(
          ({ notification }) => notification.type === "pause",
        );
        assert.equal(pauses.length, decision === "timeout" ? 2 : 1);
        assert.equal(fixture.state.taskCount, decision === "cancel" ? 0 : 1);
        if (decision === "dispatch") {
          assert.match(result.summary.tickets![0]!.detail, /CI-ready/u);
          assert.deepEqual(saved.result, committed());
          assert.equal(saved.uncertainSubmission, undefined);
        } else {
          assert.equal(result.summary.outcome, "cancelled");
          assert.equal(saved.result, undefined);
          const pending = saved.uncertainSubmission;
          assert.ok(pending);
          assert.deepEqual(pending, { ...intent, error: pending.error });
          assert.match(
            pending.error,
            decision === "timeout"
              ? /timed out after 60000ms/u
              : /cancel|abort/iu,
          );
        }
      } finally {
        ack.resolve();
        fixture.controller.abort();
        await running;
      }
    },
  );
}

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
