/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import fs, { access, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import type {
  AgentEvent,
  AgentMessage,
  PlatformAdapter,
} from "../../src/adapter.ts";
import { child, parentDeliveryRun } from "../support/parent-run.ts";
import { validConfig } from "../support/cli-project.ts";
import { reviewRun } from "../support/review-run.ts";
import {
  deferred,
  implementationProgress,
  implementationRun,
} from "../support/implementation-run.ts";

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
      const next = await fixture.run();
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

for (const readiness of [
  "reported",
  "suppressed",
  "before acknowledgement",
] as const) {
  await test(
    `Handoff observation with ${readiness} readiness checks current evidence`,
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
      const probeRead = deferred<void>();
      const taskEntered = deferred<void>();
      const taskAck = deferred<void>();
      const taskRead = deferred<void>();
      const taskReadEntered = deferred<void>();
      const releaseTaskRead = deferred<void>();
      let taskReads = 0;
      let activeTaskReads = 0;
      let maxTaskReads = 0;
      let probePath: string | undefined;
      const originalRead = fs.readFile.bind(fs);
      t.mock.method(
        fs,
        "readFile",
        async (...args: Parameters<typeof fs.readFile>) => {
          if (
            readiness === "before acknowledgement" &&
            fixture.state.expectedPath &&
            args[0] === fixture.state.expectedPath
          ) {
            const attempt = ++taskReads;
            maxTaskReads = Math.max(maxTaskReads, ++activeTaskReads);
            try {
              const result = await originalRead(...args);
              if (attempt === 1) {
                taskReadEntered.resolve();
                await releaseTaskRead.promise;
              } else if (attempt === 2) taskRead.resolve();
              return result;
            } finally {
              activeTaskReads--;
            }
          }
          const result = await originalRead(...args);
          if (args[0] === probePath) probeRead.resolve();
          return result;
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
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
              probePath = (await fixture.snapshot()).probe!.path;
              callback({ type: "input_ready" });
              probeReady.resolve();
              await probeAck.promise;
            } else if (readiness === "before acknowledgement") {
              taskEntered.resolve();
              await taskAck.promise;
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
      await probeRead.promise; // The Handoff is actually read before acknowledgement.
      assert.equal(messages.length, 1);
      assert.equal(fixture.state.taskCount, 0);
      probeAck.resolve();
      await (readiness === "before acknowledgement"
        ? taskEntered.promise
        : waiting.promise);
      if (readiness === "before acknowledgement") {
        await writeFile(fixture.state.expectedPath, "{}");
        callback({ type: "input_ready" });
        await taskReadEntered.promise;
        for (let event = 0; event < 20; event++)
          callback({ type: "input_ready" });
        releaseTaskRead.resolve();
        await taskRead.promise; // One pending recheck while acknowledgement is withheld.
        assert.equal((await fixture.snapshot()).result, undefined);
        await task(fixture.state.expectedPath); // Replace the invalid publication before ack.
        taskAck.resolve();
      } else {
        await task(fixture.state.expectedPath);
        if (readiness === "reported") {
          callback({ type: "input_ready" });
          callback({ type: "input_ready" });
        } else ready.resolve();
      }
      const result = await running;
      ready.resolve();
      assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
      assert.equal(messages.length, 2);
      if (readiness === "before acknowledgement") {
        assert.equal(maxTaskReads, 1);
        assert.equal(taskReads, 3, "two early reads and fresh acceptance");
      }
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
        if (++closures === 1) {
          await base.closeSession(handle);
          throw new Error("close acknowledgement lost");
        }
        assert.equal(
          fixture.state.closedTabs.filter((tab) => tab === handle).length,
          1,
        );
        // Already closed: the Adapter treats that as success.
      },
    } satisfies PlatformAdapter;
  };
  const result = await fixture.run();
  assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
  assert.equal(releases, 2);
  assert.equal(closures, 2);
  assert.equal(fixture.state.closedTabs.length, 1);
  assert.equal(fixture.state.taskCount, 1);
});

await test("cancellation retries and reports incomplete subscription cleanup without closing retained resources", async (t) => {
  const fixture = await implementationRun(t);
  const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
    fixture.dependencies.adapter,
  );
  const supervisor = {};
  const resources = new Map<object, { open: boolean; history: string[] }>([
    [supervisor, { open: true, history: ["supervising Run"] }],
  ]);
  const observers = new Set<object>();
  let subscriptionHandle: object;
  let releases = 0;
  let disposed = false;
  fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
    const base = await factory(...args);
    return {
      ...base,
      async startSession(options) {
        const opened = await base.startSession(options);
        resources.set(opened.handle, { open: true, history: [] });
        return opened;
      },
      async subscribeSessionEvents(handle, onEvent) {
        subscriptionHandle = handle;
        observers.add(handle);
        return async () => {
          releases++;
          onEvent({ type: "session_closed" });
          throw new Error("unsubscribe unavailable");
        };
      },
      async sendMessage(handle, message) {
        const resource = resources.get(handle)!;
        assert.ok(resource.open);
        resource.history.push(message.text);
        await base.sendMessage(handle, message);
      },
      async closeSession(handle) {
        resources.get(handle)!.open = false;
        await base.closeSession(handle);
      },
      async dispose() {
        // Dispose only Run-owned observation resources, not native Sessions/history.
        assert.ok(observers.has(subscriptionHandle!));
        observers.clear();
        disposed = true;
      },
    } satisfies PlatformAdapter;
  };
  fixture.state.onTask = async () => fixture.controller.abort();
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled");
  assert.equal(releases, 2);
  assert.ok(disposed);
  assert.equal(observers.size, 0);
  const retained = resources.get(subscriptionHandle!)!;
  assert.ok(retained.open);
  assert.equal(retained.history.length, 2);
  assert.match(retained.history[0]!, /^Session Probe/);
  assert.match(retained.history[1]!, /^Implementation assignment/);
  assert.deepEqual(resources.get(supervisor), {
    open: true,
    history: ["supervising Run"],
  });
  assert.match(
    fixture.dependencies.messages.join("\n"),
    /Session subscription retained: Error: unsubscribe unavailable/,
  );
  await access((await fixture.snapshot()).worktree);
});

await test("closure during an initial Review Probe reconciles the original reviewer on rerun", async (t) => {
  const fixture = await reviewRun(t);
  const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
    fixture.dependencies.adapter,
  );
  const callbacks = new Map<object, (event: AgentEvent) => void>();
  const resumed: string[] = [];
  let fail = true;
  fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
    const base = await factory(...args);
    return {
      ...base,
      async subscribeSessionEvents(handle, callback) {
        callbacks.set(handle, callback);
        return async () => {
          callbacks.delete(handle);
        };
      },
      async sendMessage(handle, message) {
        await base.sendMessage(handle, message);
        if (
          fail &&
          message.text.startsWith("Session Probe") &&
          message.text.includes("-review-probe-")
        )
          callbacks.get(handle)!({ type: "session_closed" });
      },
      async resumeSession(options) {
        resumed.push(options.nativeSessionReference);
        return base.resumeSession(options);
      },
    } satisfies PlatformAdapter;
  };
  const first = await fixture.run();
  assert.equal(first.summary.outcome, "failed", JSON.stringify(first));
  const saved = await fixture.snapshot();
  assert.equal(saved.roles.review, undefined);
  await access(saved.reviews![0]!.probe!.path);
  assert.equal(saved.reviews![0]!.invocation, undefined);
  fail = false;
  const next = await fixture.run();
  assert.match(next.summary.tickets![0]!.detail, /CI-ready/);
  const current = await fixture.snapshot();
  assert.equal(current.execution_id, saved.execution_id);
  assert.equal(current.roles.review!.sessionid, "review-native/$&");
  assert.equal(current.reviews![0]!.result?.outcome, "passed");
  assert.equal(fixture.state.probeCount, 2);
  assert.equal(fixture.state.taskCount, 1);
  assert.ok(resumed.includes("review-native/$&"));
});
