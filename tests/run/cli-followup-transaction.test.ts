/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import fs, { readFile, unlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { AuditLog } from "../../src/audit.ts";
import type {
  AgentEvent,
  AgentMessage,
  PlatformAdapter,
} from "../../src/adapter.ts";
import type { TerminalConfirmations } from "../../src/run/confirmations.ts";
import type { ImplementationProgress } from "../../src/recovery.ts";
import {
  committed,
  deferred,
  implementationRun,
  publish,
} from "../support/implementation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";
import { validConfig } from "../support/cli-project.ts";

for (const publication of ["valid", "changed-invalid", "missing"] as const) {
  await test(
    `correction rechecks ${publication} evidence after admission is blocked`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      let control!: TerminalConfirmations;
      Object.assign(fixture.dependencies, {
        onPauseControl(value: TerminalConfirmations) {
          control = value;
        },
      });
      const blocked = deferred<void>();
      const release = deferred<string>();
      fixture.dependencies.operator.pause = () => {
        blocked.resolve();
        return release.promise;
      };
      fixture.state.onTask = async (file) => {
        fixture.state.evidence.commits = committed().commits;
        await publish(file, {});
      };
      let corrections = 0;
      fixture.state.onCorrection = async (file) => {
        corrections++;
        assert.equal(publication, "changed-invalid");
        assert.match(
          fixture.state.submissions.at(-1)!.text,
          /Invalid implementation outcome/u,
        );
        await publish(file, committed());
      };
      fixture.state.onSleep = async (ms) => {
        if (ms === 250 && publication === "missing") {
          const current = await fixture.snapshot();
          assert.equal(current.invocation!.path, fixture.state.expectedPath);
          assert.equal(current.budget?.correction ?? 0, 0);
          await publish(current.invocation!.path, committed());
        }
      };
      // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original with its instance.
      const append = AuditLog.prototype.append;
      let gateOpened = false;
      let pause: Promise<string | null> | undefined;
      t.mock.method(
        AuditLog.prototype,
        "append",
        async function (
          this: AuditLog,
          event: Parameters<AuditLog["append"]>[0],
        ) {
          if (
            !gateOpened &&
            event.operation === "submit_text" &&
            event.result === "started" &&
            fixture.state.taskCount === 1
          ) {
            gateOpened = true;
            pause = control.open({
              scope: { kind: "run" },
              message: "Hold correction admission",
              allowedActions: ["retry", "cancel"],
              openedAt: fixture.dependencies.clock.now().toISOString(),
              operation: "test_admission",
              reason: { code: "TEST", message: "Hold correction admission" },
            });
          }
          await append.call(this, event);
        },
      );
      const running = fixture.run();
      try {
        await blocked.promise;
        const original = fixture.state.expectedPath;
        const whileBlocked = await fixture.snapshot();
        assert.equal(whileBlocked.invocation!.path, original);
        assert.equal(whileBlocked.budget?.correction ?? 0, 0);
        if (publication === "missing") await unlink(original);
        else
          await publish(
            original,
            publication === "valid"
              ? committed()
              : { ...committed(), outcome: "invalid" },
          );
        release.resolve("");
        await pause;
        const result = await running;
        assert.match(result.summary.tickets![0]!.detail, /CI-ready/u);
        const final = await fixture.snapshot();
        assert.deepEqual(final.result, committed());
        assert.equal(corrections, publication === "changed-invalid" ? 1 : 0);
        assert.equal(
          final.invocation!.path === original,
          publication !== "changed-invalid",
        );
        assert.equal(
          final.superseded.includes(original),
          publication === "changed-invalid",
        );
        assert.equal(final.budget?.correction ?? 0, corrections);
      } finally {
        release.resolve("q");
        fixture.controller.abort();
        await running;
      }
    },
  );
}

for (const publication of ["valid", "invalid"] as const) {
  await test(
    `recovery reconciles ${publication} evidence published after the charged checkpoint`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
        fixture.dependencies.adapter,
      );
      const messages: AgentMessage[] = [];
      let callback!: (event: AgentEvent) => void;
      fixture.state.onTask = async () => {
        fixture.state.evidence.commits = committed().commits;
      };
      const accepted = {
        ...committed(),
        summary: "Evidence published after recovery intent",
      };
      fixture.state.onCorrection = async (file) => {
        const saved = await fixture.snapshot();
        assert.equal(saved.budget!.recovery, 0);
        assert.equal(saved.budget!.correction, 1);
        assert.match(
          saved.uncertainSubmission!.text,
          /Invalid implementation outcome/u,
        );
        await publish(file, accepted);
      };
      fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
        const base = await factory(...args);
        return {
          ...base,
          async subscribeSessionEvents(_handle, onEvent) {
            callback = onEvent;
            return async () => {
              /* No external resources. */
            };
          },
          async sendMessage(handle, message) {
            if (message.text.startsWith("Session Probe"))
              return base.sendMessage(handle, message);
            messages.push(message);
            assert.doesNotMatch(message.text, /^Continue unfinished work/u);
            await base.sendMessage(handle, message);
            if (messages.length === 1) callback({ type: "input_ready" });
          },
        } satisfies PlatformAdapter;
      };
      const rename = fs.rename.bind(fs);
      let published = false;
      let refunded = false;
      t.mock.method(
        fs,
        "rename",
        async (...args: Parameters<typeof fs.rename>) => {
          await rename(...args);
          if (
            path.dirname(String(args[1])) !==
              path.join(fixture.directory, "recovery") ||
            !String(args[1]).endsWith(".json")
          )
            return;
          const saved = JSON.parse(
            await readFile(args[1], "utf8"),
          ) as ImplementationProgress;
          if (!published && saved.budget?.recovery === 1) {
            assert.match(
              saved.uncertainSubmission!.text,
              /^Continue unfinished work/u,
            );
            assert.equal(
              saved.uncertainSubmission!.handoffPath,
              saved.invocation!.path,
            );
            assert.equal(messages.length, 1);
            published = true;
            await publish(
              saved.invocation!.path,
              publication === "valid"
                ? accepted
                : { ...accepted, outcome: "invalid" },
            );
          } else if (
            published &&
            saved.budget?.recovery === 0 &&
            !saved.uncertainSubmission &&
            !saved.result
          ) {
            refunded = true;
          }
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      fixture.dependencies.operator.pause = async (message) =>
        assert.fail(message);
      const result = await fixture.run();
      assert.match(result.summary.tickets![0]!.detail, /CI-ready/u);
      assert.ok(published);
      assert.ok(
        refunded,
        "the skipped intent and refund must be durably reconciled before accepting or correcting",
      );
      const saved = await fixture.snapshot();
      assert.deepEqual(saved.result, accepted);
      assert.equal(saved.budget!.recovery, 0);
      assert.equal(saved.budget!.correction, publication === "valid" ? 0 : 1);
      assert.equal(saved.uncertainSubmission, undefined);
      assert.equal(messages.length, publication === "valid" ? 1 : 2);
      assert.equal(
        saved.invocation!.path === promptAssignment(messages[0]!.text).path,
        publication === "valid",
      );
    },
  );
}

for (const manual of [false, true]) {
  await test(
    `interruption after ${manual ? "manual Probe" : "business"} correction checkpoint but before dispatch preserves exact intent`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      const reference = "verified-native";
      const messages: AgentMessage[] = [];
      let currentHandle: object;
      let manualHandle: object;
      fixture.dependencies.adapter.createPlatformAdapter = async () =>
        ({
          async startSession() {
            currentHandle = {};
            return { handle: currentHandle, nativeSessionReference: reference };
          },
          async resumeSession(options) {
            assert.equal(options.nativeSessionReference, reference);
            const handle = {};
            if (options.label.endsWith("(manual)")) {
              manualHandle = handle;
              return manual
                ? { handle }
                : { handle, nativeSessionReference: reference };
            }
            currentHandle = handle;
            return { handle, nativeSessionReference: reference };
          },
          async sendMessage(handle, message) {
            const file = promptAssignment(message.text).path;
            if (manual && handle === currentHandle) {
              fixture.state.evidence.commits = committed().commits;
              await publish(file, committed());
              return;
            }
            assert.equal(handle, manual ? manualHandle : currentHandle);
            messages.push(message);
            if (messages.length === 1) {
              fixture.state.evidence.commits = committed().commits;
              await publish(file, {});
            } else
              await publish(
                file,
                manual ? { sessionid: reference } : committed(),
              );
          },
          async closeSession() {
            /* Retain checkpoint evidence. */
          },
          async dispose() {
            /* No external resources. */
          },
        }) satisfies PlatformAdapter;
      const rename = fs.rename.bind(fs);
      let interrupted = false;
      t.mock.method(
        fs,
        "rename",
        async (...args: Parameters<typeof fs.rename>) => {
          await rename(...args);
          if (
            interrupted ||
            path.dirname(String(args[1])) !==
              path.join(fixture.directory, "recovery") ||
            !String(args[1]).endsWith(".json")
          )
            return;
          const saved = JSON.parse(
            await readFile(args[1], "utf8"),
          ) as ImplementationProgress;
          const state = manual ? saved.manualProbe : saved;
          if (state?.budget?.correction !== 1) return;
          assert.ok(
            state.uncertainSubmission,
            "charge, path and intent must be in the same checkpoint",
          );
          interrupted = true;
          fixture.controller.abort();
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      assert.equal((await fixture.run()).summary.outcome, "cancelled");
      assert.ok(interrupted);
      assert.equal(messages.length, 1, "correction did not reach the Adapter");
      const saved = await fixture.snapshot();
      const pending = (manual ? saved.manualProbe : saved)!
        .uncertainSubmission!;
      assert.ok(pending);
      assert.match(
        pending.text,
        manual
          ? /Correct the previous Probe:/u
          : /Correct the implementation handoff:/u,
      );
      assert.notEqual(
        pending.handoffPath,
        promptAssignment(messages[0]!.text).path,
      );
      fixture.dependencies.signal = new AbortController().signal;
      let decisions = 0;
      fixture.dependencies.operator.pause = async (message) => {
        assert.match(message, /delivery is uncertain/u);
        decisions++;
        assert.equal(messages.length, 1);
        return "r";
      };
      assert.match(
        (await fixture.run()).summary.tickets![0]!.detail,
        /CI-ready/u,
      );
      assert.equal(decisions, 1);
      assert.equal(messages.length, 2);
      assert.equal(messages[1]!.text, pending.text);
      assert.equal(messages[1]!.assignmentId, pending.assignmentId);
      assert.notEqual(messages[1]!.messageId, pending.messageId);
      const completed = await fixture.snapshot();
      assert.deepEqual(completed.result, committed());
      if (manual) {
        assert.equal(completed.manualProbe, undefined);
        assert.equal(completed.roles.implement!.sessionid, reference);
      } else {
        assert.equal(completed.budget!.correction, 1);
        assert.equal(completed.invocation!.path, pending.handoffPath);
        assert.equal(completed.uncertainSubmission, undefined);
      }
    },
  );
}

await test(
  "manual Probe exhaustion Pause survives the external I/O deadline",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t, {
      ...validConfig,
      handoffCorrectionLimit: 0,
    });
    const reference = "verified-native";
    const primary = {};
    const manual = {};
    const closed: object[] = [];
    const messages: AgentMessage[] = [];
    const paused = deferred<void>();
    const answer = deferred<string>();
    let control!: TerminalConfirmations;
    Object.assign(fixture.dependencies, {
      onPauseControl(value: TerminalConfirmations) {
        control = value;
      },
    });
    fixture.dependencies.operator.pause = (message) => {
      assert.match(message, /correction budget exhausted/u);
      paused.resolve();
      return answer.promise;
    };
    fixture.dependencies.adapter.createPlatformAdapter = async () =>
      ({
        async startSession() {
          return { handle: primary, nativeSessionReference: reference };
        },
        async resumeSession() {
          return { handle: manual };
        },
        async sendMessage(handle, message) {
          const file = promptAssignment(message.text).path;
          if (handle === primary) {
            fixture.state.evidence.commits = committed().commits;
            await publish(file, committed());
          } else {
            assert.equal(handle, manual);
            messages.push(message);
            if (messages.length === 1) await publish(file, {});
            else {
              assert.equal(
                (await fixture.snapshot()).manualProbe!.budget!.correction,
                1,
              );
              await publish(file, { sessionid: reference });
            }
          }
        },
        async closeSession(handle) {
          closed.push(handle);
        },
        async dispose() {
          /* No external resources. */
        },
      }) satisfies PlatformAdapter;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const running = fixture.run();
    try {
      await paused.promise;
      const id = control.pauses[0]!.pauseId;
      t.mock.timers.tick(60_001);
      await setImmediate();
      assert.equal(control.pauses[0]!.pauseId, id);
      assert.deepEqual(closed, [primary]);
      assert.equal(messages.length, 1);
      assert.equal(
        (await fixture.snapshot()).manualProbe!.budget!.exhausted,
        "correction",
      );
      answer.resolve("");
      assert.match((await running).summary.tickets![0]!.detail, /CI-ready/u);
      assert.equal(messages.length, 2);
      assert.equal(messages[1]!.assignmentId, messages[0]!.assignmentId);
      assert.notEqual(
        promptAssignment(messages[1]!.text).path,
        promptAssignment(messages[0]!.text).path,
      );
      assert.deepEqual(closed, [primary]);
      assert.equal((await fixture.snapshot()).manualProbe, undefined);
    } finally {
      answer.resolve("q");
      fixture.controller.abort();
      await running;
    }
  },
);
