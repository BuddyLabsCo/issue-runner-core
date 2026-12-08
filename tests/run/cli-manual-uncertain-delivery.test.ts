/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import { executeCli } from "../../src/cli.ts";
import {
  committed,
  implementationCommand,
  implementationRun,
  publish,
} from "../support/implementation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

for (const decision of [
  "continue",
  "retry",
  "rerun",
  "rerun-valid",
  "rerun-continue",
] as const) {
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
                ...((decision === "rerun-valid" ||
                  decision === "rerun-continue") &&
                manualHandles.length === 2
                  ? { nativeSessionReference: reference }
                  : {}),
              };
            },
            async subscribeSessionEvents(handle, callback) {
              if (decision === "rerun-continue" && handle === manualHandles[1])
                callback({ type: "input_ready" });
              return async () => {
                /* No external subscription resource in this fake. */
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
              if (decision === "rerun-continue") {
                assert.match(
                  message.text,
                  /^Continue the unfinished Session Probe/u,
                );
                assert.equal(message.assignmentId, messages[0]!.assignmentId);
                assert.equal(file, promptAssignment(messages[0]!.text).path);
                assert.deepEqual(
                  (await fixture.snapshot()).manualProbe!.budget,
                  { recovery: 1, correction: 0 },
                );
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
          return decision === "rerun-continue" ? "c" : "r";
        };
        if (decision === "rerun-continue")
          fixture.state.onSleep = async (ms) => {
            assert.notEqual(
              ms,
              250,
              "restored manual Probe must observe readiness",
            );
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
