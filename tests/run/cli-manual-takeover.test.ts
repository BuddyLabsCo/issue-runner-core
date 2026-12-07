/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile } from "node:fs/promises";
import { AuditLog } from "../../src/audit.ts";
import type {
  ConfirmationStatus,
  TerminalConfirmations,
} from "../../src/run/confirmations.ts";
import { publicationRun } from "../support/publication-run.ts";
import { executeCli } from "../../src/cli.ts";
import {
  committed,
  deferred,
  implementationCommand,
  implementationRun,
  publish,
} from "../support/implementation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

for (const scenario of [
  "missing",
  "probe-mismatch",
  "returned-mismatch",
  "malformed-handle",
  "audit-cancel",
  "audit-abort",
  "audit-cancel-close-fails",
  "unsupported-response",
] as const) {
  await test(`manual takeover ${scenario} validates exact identity without business dispatch`, async (t) => {
    const fixture = await implementationRun(t);
    const handle = {};
    const manual = {};
    const reference = "verified-native";
    let manualMessages = 0;
    let manualClosed = 0;
    let pauses = 0;
    const auditFailure = scenario.startsWith("audit-");
    const mismatchedReturn =
      scenario === "returned-mismatch" ||
      auditFailure ||
      scenario === "unsupported-response";
    if (auditFailure) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- The mock calls the original with its instance.
      const append = AuditLog.prototype.append;
      t.mock.method(
        AuditLog.prototype,
        "append",
        async function (
          this: AuditLog,
          event: Parameters<AuditLog["append"]>[0],
        ) {
          if (
            event.phase === "manual_takeover" &&
            event.result === "failed" &&
            event.error?.includes("wrong-native")
          ) {
            if (scenario === "audit-abort") fixture.controller.abort();
            throw new Error("manual takeover audit unavailable");
          }
          return append.call(this, event);
        },
      );
    }
    let active: string | undefined;
    let control!: TerminalConfirmations;
    const pauseIds: (string | undefined)[] = [];
    Object.assign(fixture.dependencies, {
      onPauseControl(value: TerminalConfirmations) {
        control = value;
      },
    });
    Object.assign(fixture.dependencies.operator, {
      confirmationStatus(status: ConfirmationStatus) {
        active = status.active?.id;
      },
    });
    fixture.dependencies.operator.pause = async (message) => {
      pauses++;
      pauseIds.push(active);
      if (scenario.startsWith("audit-cancel")) {
        assert.match(message, /Audit write failed/);
        return "q";
      }
      assert.match(message, /Manual takeover failed/);
      assert.deepEqual(control.pauses[0]!.allowedActions, ["retry", "cancel"]);
      assert.equal(control.pauses[0]!.scope.kind, "issue");
      return scenario === "unsupported-response"
        ? ["s", "c", "q"][pauses - 1]!
        : "q";
    };
    const result = await executeCli(implementationCommand, {
      ...fixture.dependencies,
      adapter: {
        contractVersion: 1,
        async createPlatformAdapter() {
          return {
            async dispose() {
              /* No Run-level resources. */
            },
            async startSession() {
              return { handle, nativeSessionReference: reference };
            },
            async resumeSession() {
              if (scenario === "malformed-handle")
                return {
                  handle: null as unknown as object,
                  nativeSessionReference: reference,
                };
              return {
                handle: manual,
                ...(mismatchedReturn
                  ? { nativeSessionReference: "wrong-native" }
                  : {}),
              };
            },
            async sendMessage(target, message) {
              if (target === handle) {
                fixture.state.evidence.commits = committed().commits;
                await publish(
                  (await fixture.snapshot()).invocation!.path,
                  committed(),
                );
              } else {
                assert.equal(target, manual);
                manualMessages++;
                assert.match(message.text, /^Session Probe/);
                await publish(String(promptAssignment(message.text).path), {
                  sessionid:
                    scenario === "probe-mismatch" ? "wrong-native" : reference,
                });
              }
            },
            async closeSession(target) {
              if (target === manual) {
                manualClosed++;
                if (scenario === "audit-cancel-close-fails")
                  throw new Error("manual close unavailable");
              } else assert.equal(target, handle);
            },
          };
        },
      },
    });
    assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
    assert.equal(
      manualMessages,
      scenario === "missing" || scenario === "probe-mismatch" ? 1 : 0,
    );
    assert.equal(
      pauses,
      scenario === "missing" || scenario === "audit-abort"
        ? 0
        : scenario === "unsupported-response"
          ? 3
          : 1,
    );
    if (scenario !== "missing")
      assert.equal(result.summary.outcome, "cancelled");
    if (auditFailure) {
      assert.match(
        fixture.dependencies.messages.join("\n"),
        /expected "verified-native", observed "wrong-native"/,
      );
    }
    if (scenario === "unsupported-response") {
      assert.ok(fixture.dependencies.messages.includes("Unsupported input."));
      assert.ok(pauseIds[0]);
      assert.deepEqual(pauseIds, [pauseIds[0], pauseIds[0], pauseIds[0]]);
    }
    if (scenario === "audit-cancel-close-fails") {
      assert.match(
        fixture.dependencies.messages.join("\n"),
        /Rejected manual Session retained: Error: manual close unavailable/,
      );
      assert.match(
        await readFile(result.logPath!, "utf8"),
        /manual close unavailable/,
      );
    }
    assert.equal(
      manualClosed,
      mismatchedReturn || scenario === "probe-mismatch" ? 1 : 0,
    );
    const saved = await fixture.snapshot();
    assert.equal(saved.roles.implement!.sessionid, reference);
    await access(saved.worktree);
    const audit = await readFile(result.logPath!, "utf8");
    if (scenario.endsWith("mismatch") || scenario === "unsupported-response") {
      assert.match(
        audit,
        /expected \\"verified-native\\".*observed \\"wrong-native\\"/,
      );
    }
    if (scenario === "probe-mismatch") {
      assert.ok(
        result.summary.retainedEvidence!.some(({ paths }) =>
          paths.some((file) => file.includes("manual-probe")),
        ),
      );
    }
  });
}

for (const missing of [false, true]) {
  await test(
    `cancelled publication ${missing ? "bounds an acknowledged manual Probe with missing evidence" : "can finish an asynchronous manual Probe in its independent Session"}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await publicationRun(t);
      const handle = {};
      const manual = {};
      const reference = "verified-native";
      let probePath: string | undefined;
      let manualSignal: AbortSignal | undefined;
      let polls = 0;
      let manualClosed = 0;
      const waiting = deferred<void>();
      const release = deferred<void>();
      if (missing) t.mock.timers.enable({ apis: ["setTimeout"] });
      t.after(() => release.resolve());
      fixture.dependencies.operator.pause = async (message) =>
        assert.fail(message);
      fixture.publicationState.onPush = async () => fixture.controller.abort();
      fixture.dependencies.clock.sleep = async (
        ms: number,
        signal?: AbortSignal,
      ) => {
        assert.equal(ms, 250);
        assert.equal(signal, manualSignal);
        assert.equal(signal?.aborted, false);
        assert.ok(fixture.controller.signal.aborted);
        assert.ok(probePath);
        polls++;
        if (missing) {
          waiting.resolve();
          await release.promise;
        } else await publish(probePath, { sessionid: reference });
      };
      const running = executeCli(implementationCommand, {
        ...fixture.dependencies,
        adapter: {
          contractVersion: 1,
          async createPlatformAdapter() {
            return {
              async startSession() {
                return { handle, nativeSessionReference: reference };
              },
              async resumeSession(options) {
                manualSignal = options.signal;
                return { handle: manual };
              },
              async sendMessage(target, message) {
                if (target === handle) {
                  fixture.state.evidence.commits = committed().commits;
                  await publish(
                    (await fixture.snapshot()).invocation!.path,
                    committed(),
                  );
                } else {
                  assert.equal(target, manual);
                  assert.match(message.text, /^Session Probe/);
                  probePath = String(promptAssignment(message.text).path);
                }
              },
              async closeSession(target) {
                if (target === manual) manualClosed++;
                else assert.equal(target, handle);
              },
              async dispose() {
                /* No Run-level resources. */
              },
            };
          },
        },
      });
      if (missing) {
        await waiting.promise;
        t.mock.timers.tick(60_000);
      }
      const result = await running;
      release.resolve();
      assert.equal(result.summary.outcome, "cancelled");
      assert.equal(polls, 1);
      assert.equal(manualClosed, missing ? 1 : 0);
      assert.equal(manualSignal?.aborted, missing);
      const saved = await fixture.snapshot();
      assert.equal(saved.roles.implement!.sessionid, reference);
      assert.deepEqual(saved.result, committed());
      if (missing) {
        assert.equal(saved.manualProbe!.path, probePath);
        assert.equal(saved.manualProbe!.uncertainSubmission, undefined);
        await access(saved.worktree);
      } else assert.equal(saved.manualProbe, undefined);
      assert.match(
        await readFile(result.logPath!, "utf8"),
        missing
          ? /"phase":"manual_takeover".*"result":"failed".*timed out/
          : /"phase":"manual_takeover".*"result":"succeeded"/,
      );
    },
  );
}

await test("manual takeover retains an owned Session when subscription transfer is late", async (t) => {
  const fixture = await implementationRun(t);
  const primary = {};
  const manual = {};
  const entered = deferred<void>();
  const transfer = deferred<() => Promise<void>>();
  const released = deferred<void>();
  const closed: object[] = [];
  const reference = "verified-native";
  fixture.dependencies.operator.pause = async () => "q";
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = executeCli(implementationCommand, {
    ...fixture.dependencies,
    adapter: {
      contractVersion: 1,
      async createPlatformAdapter() {
        return {
          async startSession() {
            return { handle: primary, nativeSessionReference: reference };
          },
          async resumeSession() {
            return { handle: manual };
          },
          async subscribeSessionEvents(target, onEvent) {
            if (target === primary)
              return async () => {
                /* Primary subscription released. */
              };
            assert.equal(target, manual);
            entered.resolve();
            return transfer.promise.then((unsubscribe) => async () => {
              onEvent({ type: "session_closed" });
              await unsubscribe();
            });
          },
          async sendMessage(target) {
            assert.equal(target, primary);
            fixture.state.evidence.commits = committed().commits;
            await publish(
              (await fixture.snapshot()).invocation!.path,
              committed(),
            );
          },
          async closeSession(target) {
            closed.push(target);
          },
          async dispose() {
            /* Preserve the retained manual Session. */
          },
        };
      },
    },
  });
  await entered.promise;
  t.mock.timers.tick(60_000);
  const result = await running;
  assert.equal(result.summary.outcome, "cancelled");
  assert.deepEqual(closed, [primary]);
  assert.match(
    fixture.dependencies.messages.join("\n"),
    /Rejected manual Session retained:.*subscription establishment is unresolved/,
  );
  transfer.resolve(async () => {
    assert.deepEqual(closed, [primary]);
    released.resolve();
  });
  await released.promise;
  assert.deepEqual(closed, [primary]);
  await access((await fixture.snapshot()).worktree);
});

for (const decision of ["continue", "retry", "rerun", "rerun-valid"] as const) {
  await test(
    `manual Probe uncertain delivery: ${decision}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      const primary = {};
      const manualHandles: object[] = [];
      const messages: import("../../src/adapter.ts").AgentMessage[] = [];
      const targets: object[] = [];
      const closed: object[] = [];
      const reference = "verified-native";
      let control!: import("../../src/run/confirmations.ts").TerminalConfirmations;
      Object.assign(fixture.dependencies, {
        onPauseControl(value: typeof control) {
          control = value;
        },
      });
      const adapter = {
        contractVersion: 1 as const,
        async createPlatformAdapter(): Promise<
          import("../../src/adapter.ts").PlatformAdapter
        > {
          return {
            async startSession() {
              return { handle: primary, nativeSessionReference: reference };
            },
            async resumeSession(options) {
              assert.equal(options.nativeSessionReference, reference);
              const handle = {};
              manualHandles.push(handle);
              return {
                handle,
                ...(decision === "rerun-valid" && manualHandles.length === 2
                  ? { nativeSessionReference: reference }
                  : {}),
              };
            },
            async sendMessage(target, message) {
              if (target === primary) {
                fixture.state.evidence.commits = committed().commits;
                await publish(
                  (await fixture.snapshot()).invocation!.path,
                  committed(),
                );
                return;
              }
              assert.equal(target, manualHandles.at(-1));
              messages.push(message);
              targets.push(target);
              const file = String(promptAssignment(message.text).path);
              if (messages.length === 1) {
                if (decision === "continue")
                  await publish(file, { sessionid: reference });
                throw new Error("manual Probe acknowledgement lost");
              }
              await publish(file, { sessionid: reference });
            },
            async closeSession(handle) {
              closed.push(handle);
            },
            async dispose() {
              /* Retain manual Session. */
            },
          };
        },
      };
      let firstPause: string | undefined;
      fixture.dependencies.operator.pause = async (message) => {
        assert.match(message, /manual Probe acknowledgement lost/);
        const pause = control.pauses[0]!;
        firstPause = pause.pauseId;
        assert.deepEqual(pause.allowedActions, ["continue", "retry", "cancel"]);
        assert.equal(pause.scope.kind, "issue");
        const saved = await fixture.snapshot();
        assert.equal(
          saved.manualProbe!.uncertainSubmission!.messageId,
          messages[0]!.messageId,
        );
        assert.deepEqual(closed, [primary]);
        return decision === "continue" ? "c" : decision === "retry" ? "r" : "q";
      };
      const result = await executeCli(implementationCommand, {
        ...fixture.dependencies,
        adapter,
      });
      assert.equal(
        result.summary.outcome,
        decision.startsWith("rerun") ? "cancelled" : "incomplete",
      );
      assert.ok(firstPause);
      if (decision.startsWith("rerun")) {
        const saved = await fixture.snapshot();
        assert.ok(saved.manualProbe!.uncertainSubmission);
        if (decision === "rerun-valid")
          await publish(saved.manualProbe!.path, { sessionid: reference });
        fixture.dependencies.signal = new AbortController().signal;
        fixture.dependencies.operator.pause = async () => {
          const pause = control.pauses[0]!;
          assert.notEqual(pause.pauseId, firstPause);
          assert.equal(pause.handoffPath, saved.manualProbe!.path);
          assert.equal(manualHandles.length, 1);
          assert.equal(messages.length, 1);
          return "r";
        };
        assert.equal(
          (
            await executeCli(implementationCommand, {
              ...fixture.dependencies,
              adapter,
            })
          ).summary.outcome,
          "incomplete",
        );
      }
      assert.equal(
        messages.length,
        decision === "continue" || decision === "rerun-valid" ? 1 : 2,
      );
      if (decision === "rerun-valid") assert.equal(manualHandles.length, 2);
      if (decision === "retry" || decision === "rerun") {
        assert.equal(messages[1]!.assignmentId, messages[0]!.assignmentId);
        assert.equal(messages[1]!.text, messages[0]!.text);
        assert.notEqual(messages[1]!.messageId, messages[0]!.messageId);
        assert.equal(
          targets[1],
          decision === "retry" ? targets[0] : manualHandles[1],
        );
      }
      assert.deepEqual(closed, [primary]);
      assert.equal((await fixture.snapshot()).manualProbe, undefined);
    },
  );
}
