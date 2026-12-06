/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type {
  AgentEvent,
  AgentMessage,
  PlatformAdapter,
} from "../../src/adapter.ts";
import { child, parentDeliveryRun } from "../support/parent-run.ts";
import { validConfig } from "../support/cli-project.ts";
import {
  deferred,
  implementationProgress,
  implementationRun,
} from "../support/implementation-run.ts";

for (const failure of ["subscribe", "closed"] as const) {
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
              failure === "closed" &&
              !failedHandles.has(handle) &&
              message.text.startsWith("Implementation assignment")
            )
              await failedSubmissionEntered.promise;
            await base.sendMessage(handle, message);
            if (
              failing &&
              failure === "closed" &&
              failedHandles.has(handle) &&
              message.text.startsWith("Implementation assignment")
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
      assert.equal(saved.roles.implement?.sessionid, "native-51");
      assert.equal(saved.result, undefined);
      await access(saved.worktree);
      if (failure === "closed") await access(saved.invocation!.path);
      failing = false;
      const next = await fixture.run();
      assert.equal(next.summary.outcome, "succeeded", JSON.stringify(next));
      assert.deepEqual(fixture.closures, [52, 51, 48]);
      assert.equal(started.length, 2, "no automatic Session restart");
      assert.deepEqual(resumed, failure === "subscribe" ? ["native-51"] : []);
      assert.equal(
        fixture.dispatched.filter((number) => number === 51).length,
        1,
      );
    },
  );
}

for (const readiness of ["reported", "suppressed"] as const) {
  await test(
    `Handoff observation with ${readiness} readiness ignores idle and revoked callbacks`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      await writeFile(
        path.join(fixture.directory, "prompts", "implement.md"),
        "Project instructions\r\nSecond line\rThird line",
      );
      const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
        fixture.dependencies.adapter,
      );
      const waiting = deferred<void>();
      const ready = deferred<void>();
      const probeReady = deferred<void>();
      const probeAck = deferred<void>();
      const messages: AgentMessage[] = [];
      let callback!: (event: AgentEvent) => void;
      let released = false;
      const task = fixture.state.onTask;
      fixture.state.onTask = async () => {
        // The Adapter can suppress readiness while handling external intervention.
      };
      fixture.state.onSleep = async (ms) => {
        if (ms !== 250) return;
        waiting.resolve();
        await ready.promise;
      };
      fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
        const base = await factory(...args);
        return {
          ...base,
          async subscribeSessionEvents(_handle, onEvent) {
            callback = onEvent;
            callback({ type: "input_ready" }); // Idle: no Assignment yet.
            return async () => {
              released = true;
              callback({ type: "session_closed" }); // Revoked.
            };
          },
          async sendMessage(handle, message) {
            assert.ok(!released);
            assert.ok(!message.text.includes("\r"));
            messages.push(message);
            await base.sendMessage(handle, message);
            if (message.text.startsWith("Session Probe")) {
              callback({ type: "input_ready" });
              probeReady.resolve();
              await probeAck.promise;
            }
          },
          async closeSession(handle) {
            assert.ok(released);
            await base.closeSession(handle);
          },
        } satisfies PlatformAdapter;
      };
      const running = fixture.run();
      await probeReady.promise;
      assert.equal(messages.length, 1);
      assert.equal(fixture.state.taskCount, 0);
      probeAck.resolve();
      await waiting.promise;
      await task(fixture.state.expectedPath);
      if (readiness === "reported") {
        callback({ type: "input_ready" });
        callback({ type: "input_ready" });
      } else ready.resolve();
      const result = await running;
      ready.resolve();
      assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
      assert.equal(messages.length, 2);
      assert.match(
        messages[1]!.text,
        /Project instructions\nSecond line\nThird line/,
      );
      assert.equal(fixture.state.closedTabs.length, 1);
    },
  );
}

await test(
  "cancellation revokes callbacks and releases a subscription transferred after Run exit",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t);
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    const entered = deferred<void>();
    const transfer = deferred<() => Promise<void>>();
    const released = deferred<void>();
    let callback!: (event: AgentEvent) => void;
    let disposals = 0;
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      return {
        ...base,
        subscribeSessionEvents(_handle, onEvent) {
          callback = onEvent;
          entered.resolve();
          return transfer.promise;
        },
        async dispose() {
          disposals++;
        },
      } satisfies PlatformAdapter;
    };
    const running = fixture.run();
    await entered.promise;
    fixture.controller.abort();
    const result = await running;
    assert.equal(result.summary.outcome, "cancelled");
    assert.equal(disposals, 1);
    callback({ type: "session_closed" });
    transfer.resolve(async () => {
      callback({ type: "input_ready" });
      released.resolve();
    });
    await released.promise;
    assert.equal(fixture.state.probeCount, 0);
    assert.equal(fixture.state.taskCount, 0);
    assert.equal(fixture.state.closedTabs.length, 0);
    await access((await fixture.snapshot()).worktree);
  },
);

await test("subscription and closure cleanup retry the same original handle without repeating settled work", async (t) => {
  const fixture = await implementationRun(t, {
    ...validConfig,
    operationRetry: 2,
  });
  const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
    fixture.dependencies.adapter,
  );
  let subscriptionHandle: object;
  let releases = 0;
  let closures = 0;
  fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
    const base = await factory(...args);
    return {
      ...base,
      async subscribeSessionEvents(handle, onEvent) {
        subscriptionHandle = handle;
        return async () => {
          if (++releases === 1) throw new Error("unsubscribe interrupted");
          onEvent({ type: "session_closed" });
        };
      },
      async closeSession(handle) {
        assert.equal(handle, subscriptionHandle);
        assert.equal(releases, 2);
        if (++closures === 1) throw new Error("close acknowledgement lost");
        // Already closed: the Adapter treats that as success.
        await base.closeSession(handle);
      },
    } satisfies PlatformAdapter;
  };
  const result = await fixture.run();
  assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
  assert.equal(releases, 2);
  assert.equal(closures, 2);
  assert.equal(fixture.state.taskCount, 1);
});

await test("cancellation retries and reports incomplete subscription cleanup without closing retained resources", async (t) => {
  const fixture = await implementationRun(t);
  const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
    fixture.dependencies.adapter,
  );
  const history = path.join(fixture.directory, "native-history.json");
  await writeFile(history, "native conversation");
  const supervisor = {};
  const open = new Set<object>([supervisor]);
  let subscriptionHandle: object;
  let releases = 0;
  let disposed = false;
  fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
    const base = await factory(...args);
    return {
      ...base,
      async startSession(options) {
        const opened = await base.startSession(options);
        open.add(opened.handle);
        return opened;
      },
      async subscribeSessionEvents(handle, onEvent) {
        subscriptionHandle = handle;
        return async () => {
          releases++;
          onEvent({ type: "session_closed" });
          throw new Error("unsubscribe unavailable");
        };
      },
      async closeSession(handle) {
        open.delete(handle);
        await base.closeSession(handle);
      },
      async dispose() {
        disposed = true;
      },
    } satisfies PlatformAdapter;
  };
  fixture.state.onTask = async () => fixture.controller.abort();
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled");
  assert.equal(releases, 2);
  assert.ok(disposed);
  assert.ok(open.has(subscriptionHandle!));
  assert.ok(open.has(supervisor));
  assert.match(
    fixture.dependencies.messages.join("\n"),
    /Session subscription retained: Error: unsubscribe unavailable/,
  );
  await access(history);
  await access((await fixture.snapshot()).worktree);
});
