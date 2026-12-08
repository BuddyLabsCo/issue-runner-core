/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentEvent, AgentMessage } from "../../src/adapter.ts";
import type { TerminalConfirmations } from "../../src/run/confirmations.ts";
import {
  committed,
  implementationRun,
  publish,
} from "../support/implementation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

for (const scenario of [
  "ready",
  "probe-ready",
  "no-events",
  "resume-failure",
  "wrong-identity",
] as const) {
  await test(
    `continue restored delivery without a Handoff: ${scenario}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      const reference = "saved-native";
      const originalHandle = {};
      const resumedHandle = {};
      const messages: AgentMessage[] = [];
      const probes: AgentMessage[] = [];
      let onResumedEvent: ((event: AgentEvent) => void) | undefined;
      let resumes = 0;
      let subscribed = false;
      const priorBudget =
        scenario === "no-events" ? { recovery: 0, correction: 1 } : undefined;
      const initialMessages = scenario === "no-events" ? 2 : 1;
      const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
        fixture.dependencies.adapter,
      );
      fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
        const base = await factory(...args);
        return {
          ...base,
          async startSession() {
            return {
              handle: originalHandle,
              nativeSessionReference: reference,
            };
          },
          async resumeSession(options) {
            if (options.label.endsWith(" (manual)"))
              return base.resumeSession(options);
            assert.equal(options.nativeSessionReference, reference);
            resumes++;
            assert.deepEqual((await fixture.snapshot()).budget, priorBudget);
            if (scenario === "resume-failure")
              throw new Error("native context unavailable");
            return {
              handle: resumedHandle,
              ...(scenario === "probe-ready"
                ? {}
                : {
                    nativeSessionReference:
                      scenario === "wrong-identity"
                        ? "other-native"
                        : reference,
                  }),
            };
          },
          ...(scenario !== "no-events"
            ? {
                async subscribeSessionEvents(
                  handle: object,
                  callback: (event: AgentEvent) => void,
                ) {
                  if (handle === resumedHandle) {
                    subscribed = true;
                    onResumedEvent = callback;
                    callback({ type: "input_ready" });
                  }
                  return async () => {
                    /* No external subscription resource in this fake. */
                  };
                },
              }
            : {}),
          async sendMessage(handle, message) {
            if (handle !== originalHandle && handle !== resumedHandle)
              return base.sendMessage(handle, message);
            if (message.text.startsWith("Session Probe\n")) {
              assert.equal(scenario, "probe-ready");
              assert.equal(handle, resumedHandle);
              assert.equal(subscribed, true);
              probes.push(message);
              const saved = await fixture.snapshot();
              assert.equal(saved.budget, undefined);
              assert.equal(saved.uncertainSubmission, undefined);
              assert.equal(message.assignmentId, saved.probe!.assignmentId);
              assert.equal(
                promptAssignment(message.text).path,
                saved.probe!.path,
              );
              await publish(saved.probe!.path, { sessionid: reference });
              onResumedEvent!({ type: "input_ready" });
              return;
            }
            messages.push(message);
            if (handle === originalHandle) {
              if (scenario === "no-events" && messages.length === 1) {
                await publish((await fixture.snapshot()).invocation!.path, {});
                return;
              }
              throw new Error("acknowledgement lost");
            }
            assert.equal(handle, resumedHandle);
            assert.equal(subscribed, true);
            assert.match(message.text, /^Continue unfinished work/u);
            const saved = await fixture.snapshot();
            assert.equal(message.assignmentId, messages[0]!.assignmentId);
            assert.ok(
              message.text.includes(JSON.stringify(saved.invocation!.path)),
            );
            assert.deepEqual(saved.budget, { recovery: 1, correction: 0 });
            fixture.state.evidence.commits = committed().commits;
            await publish(saved.invocation!.path, committed());
          },
          async closeSession(handle) {
            assert.equal(handle, resumedHandle);
          },
        };
      };
      let control!: TerminalConfirmations;
      Object.assign(fixture.dependencies, {
        onPauseControl(value: TerminalConfirmations) {
          control = value;
        },
      });
      let firstPause: string;
      fixture.dependencies.operator.pause = async (message) => {
        assert.match(message, /acknowledgement lost/u);
        firstPause = control.pauses[0]!.pauseId;
        return "q";
      };
      assert.equal((await fixture.run()).summary.outcome, "cancelled");
      const saved = await fixture.snapshot();
      assert.ok(saved.uncertainSubmission);
      assert.deepEqual(saved.budget, priorBudget);
      assert.equal(messages.length, initialMessages);
      fixture.dependencies.signal = new AbortController().signal;
      fixture.state.onSleep = async (ms) => {
        if (ms !== 250) return;
        assert.equal(
          scenario,
          "no-events",
          "must restore the Session and readiness before waiting",
        );
        assert.equal(resumes, 1);
        assert.equal(messages.length, initialMessages);
        assert.deepEqual((await fixture.snapshot()).budget, priorBudget);
        fixture.state.evidence.commits = committed().commits;
        await publish(saved.invocation!.path, committed());
      };
      let interventions = 0;
      fixture.dependencies.operator.pause = async (message) => {
        if (message.includes("acknowledgement lost")) {
          const pause = control.pauses[0]!;
          assert.notEqual(pause.pauseId, firstPause);
          assert.equal(pause.handoffPath, saved.invocation!.path);
          assert.deepEqual(
            (await fixture.snapshot()).uncertainSubmission,
            saved.uncertainSubmission,
          );
          assert.equal(resumes, 0);
          return "c";
        }
        assert.match(
          message,
          /Enter to restart the entire Issue #50, or q to exit Runner/u,
        );
        interventions++;
        return "q";
      };
      const result = await fixture.run();
      assert.equal(resumes, 1);
      const after = await fixture.snapshot();
      assert.deepEqual(after.roles, saved.roles);
      assert.equal(after.assignmentId, saved.assignmentId);
      assert.deepEqual(after.invocation, saved.invocation);
      assert.equal(after.uncertainSubmission, undefined);
      assert.equal(probes.length, scenario === "probe-ready" ? 1 : 0);
      if (scenario === "probe-ready") {
        assert.equal(after.probe!.completed, true);
        assert.equal(after.probe!.budget, undefined);
        assert.notEqual(probes[0]!.assignmentId, saved.assignmentId);
      }
      if (
        scenario === "ready" ||
        scenario === "probe-ready" ||
        scenario === "no-events"
      ) {
        assert.match(result.summary.tickets![0]!.detail, /CI-ready/u);
        assert.equal(interventions, 0);
        assert.equal(messages.length, 2);
        assert.deepEqual(
          after.budget,
          priorBudget ?? { recovery: 1, correction: 0 },
        );
        assert.deepEqual(after.result, committed());
      } else {
        assert.equal(result.summary.outcome, "cancelled");
        assert.equal(interventions, 1);
        assert.equal(messages.length, 1);
        assert.deepEqual(after.budget, saved.budget);
        assert.equal(after.result, undefined);
        assert.deepEqual(fixture.state.cleanup, []);
      }
    },
  );
}

await test("confirming a restored initial Probe without a native reference requires recovery intervention", async (t) => {
  const fixture = await implementationRun(t);
  fixture.state.onProbe = async () => {
    throw new Error("Probe acknowledgement lost");
  };
  fixture.dependencies.operator.pause = async () => "q";
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const saved = await fixture.snapshot();
  assert.ok(saved.probe!.uncertainSubmission);
  assert.equal(saved.roles.implement, undefined);
  fixture.dependencies.signal = new AbortController().signal;
  const pauses: string[] = [];
  fixture.dependencies.operator.pause = async (message) => {
    pauses.push(message);
    return pauses.length === 1 ? "c" : "q";
  };
  fixture.state.onSleep = async (ms) => {
    assert.notEqual(
      ms,
      250,
      "must not observe without an exact native Session",
    );
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  assert.equal(pauses.length, 2);
  assert.match(pauses[0]!, /Probe acknowledgement lost/u);
  assert.match(
    pauses[1]!,
    /Enter to restart the entire Issue #50, or q to exit Runner/u,
  );
  const retained = await fixture.snapshot();
  assert.equal(retained.probe!.path, saved.probe!.path);
  assert.equal(retained.probe!.assignmentId, saved.probe!.assignmentId);
  assert.deepEqual(retained.probe!.budget, saved.probe!.budget);
  assert.equal(fixture.state.probeCount, 1);
  assert.equal(fixture.state.taskCount, 0);
  assert.equal(fixture.state.tabOptions.length, 1);
});
