import assert from "node:assert/strict";
import test from "node:test";
import { AuditLog, type AuditEvent } from "../../src/audit.ts";
import type {
  AgentEvent,
  CoreNotification,
  PlatformAdapter,
  RunStatus,
} from "../../src/adapter.ts";
import type {
  ConfirmationStatus,
  TerminalConfirmations,
} from "../../src/run/confirmations.ts";
import { validConfig } from "../support/cli-project.ts";
import {
  deferred,
  implementationProgress,
} from "../support/implementation-run.ts";
import { child, parentDeliveryRun } from "../support/parent-run.ts";

await test(
  "a queued Run Pause permits in-flight Handoff acceptance, persistence and Session cleanup",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await parentDeliveryRun(
      t,
      [child(51), child(52), child(53)],
      { ...validConfig, operationRetry: 0 },
    );
    const callbacks = new Map<object, (event: AgentEvent) => void>();
    const notifications: {
      notification: CoreNotification;
      status: RunStatus;
    }[] = [];
    let readStatus!: () => RunStatus;
    Object.assign(fixture.dependencies, {
      registerRun(read: () => RunStatus) {
        readStatus = read;
        return Promise.resolve(() => Promise.resolve());
      },
    });
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      const adapter: PlatformAdapter = {
        ...base,
        onCoreNotification(notification) {
          notifications.push({ notification, status: readStatus() });
        },
        subscribeSessionEvents(handle, callback) {
          callbacks.set(handle, callback);
          return Promise.resolve(() => {
            callbacks.delete(handle);
            return Promise.resolve();
          });
        },
        async sendMessage(handle, message) {
          assert.ok(callbacks.has(handle), "subscribe before dispatch");
          await base.sendMessage(handle, message);
          callbacks.get(handle)!({ type: "input_ready" });
        },
        closeSession(handle) {
          assert.ok(!callbacks.has(handle), "unsubscribe before cleanup");
          return base.closeSession(handle);
        },
      };
      return adapter;
    };
    const assignmentStarted = deferred<void>();
    const issuePaused = deferred<void>();
    const runQueued = deferred<void>();
    const releaseHandoff = deferred<void>();
    const sessionClosed = deferred<void>();
    const answer = deferred<string>();
    let control!: TerminalConfirmations;
    Object.assign(fixture.dependencies, {
      onPauseControl(value: TerminalConfirmations) {
        control = value;
      },
    });
    Object.assign(fixture.dependencies.operator, {
      confirmationStatus(status: ConfirmationStatus) {
        if (status.pending.length) runQueued.resolve();
      },
      pause(message: string) {
        assert.match(message, /Issue #51.*inspection unavailable/);
        assert.doesNotMatch(message, /ghp_secret/);
        issuePaused.resolve();
        return answer.promise;
      },
    });
    let failed = false;
    const inspect = fixture.dependencies.gitWorkspace.inspect.bind(
      fixture.dependencies.gitWorkspace,
    );
    fixture.dependencies.gitWorkspace.inspect = async (input) => {
      if (!failed && input.worktree.endsWith("ticket-51")) {
        failed = true;
        await assignmentStarted.promise;
        throw new Error("inspection unavailable ghp_secret");
      }
      return inspect(input);
    };
    const submit = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
      if (
        text.startsWith("Implementation assignment\n") &&
        text.includes("Implement issue #52.")
      ) {
        assignmentStarted.resolve();
        await releaseHandoff.promise;
      }
      await submit(tab, text);
    };
    const close = fixture.dependencies.terminalPlugin.closeTab.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.closeTab = async (tab) => {
      await close(tab);
      sessionClosed.resolve();
    };
    let auditFailures = 0;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original with its instance.
    const append = AuditLog.prototype.append;
    t.mock.method(
      AuditLog.prototype,
      "append",
      async function (this: AuditLog, event: AuditEvent) {
        if (
          event.operation === "start_issue" &&
          event.target === "ticket:53" &&
          event.result === "succeeded" &&
          auditFailures++ === 0
        ) {
          await issuePaused.promise;
          throw new Error("audit unavailable");
        }
        return append.call(this, event);
      },
    );
    const running = fixture.run();
    try {
      await runQueued.promise;
      const [issue, run] = control.pauses;
      assert.equal(issue!.scope.kind, "issue");
      if (issue!.scope.kind === "issue") {
        assert.equal(issue!.scope.issue.issueNumber, 51);
        assert.ok(issue!.scope.issue.executionId);
        assert.match(issue!.scope.issue.worktree!, /ticket-51$/u);
      }
      assert.equal(run!.scope.kind, "run");
      assert.equal(run!.operation, "audit_write");
      assert.equal(run!.state, "queued");
      assert.equal(notifications.length, 2);
      for (const { notification, status } of notifications) {
        assert.equal(notification.type, "pause");
        assert.equal(notification.runId, status.run.runId);
        assert.deepEqual(
          notification.pause,
          status.pauses.find(
            ({ pauseId }) => pauseId === notification.pause.pauseId,
          ),
        );
      }
      assert.deepEqual(
        notifications.map(
          ({ notification }) =>
            notification.type === "pause" && notification.pause,
        ),
        [issue, run],
      );
      assert.match(
        issue!.reason.message,
        /inspection unavailable \[redacted\]/,
      );
      releaseHandoff.resolve();
      await sessionClosed.promise;
      const checkpoint = await implementationProgress(fixture.directory, 52);
      assert.equal(checkpoint.phase, "implementation_completed");
      assert.equal(checkpoint.result?.outcome, "committed");
      assert.equal(checkpoint.publication, undefined);
      assert.deepEqual(fixture.dispatched, [52]);
      assert.equal(control.pauses.length, 2);
      await control.respondToPause(control.runId, issue!.pauseId, "retry");
      assert.equal(control.pauses[0]?.state, "active");
      assert.equal(notifications.length, 2, "promotion does not notify");
      await control.respondToPause(control.runId, run!.pauseId, "retry");
      answer.resolve("q");
      assert.equal((await running).summary.outcome, "succeeded");
      assert.deepEqual([...fixture.dispatched].sort(), [51, 52, 53]);
      assert.equal(fixture.merged.size, 3);
    } finally {
      releaseHandoff.resolve();
      issuePaused.resolve();
      answer.resolve("q");
      fixture.controller.abort();
      await running;
    }
  },
);
