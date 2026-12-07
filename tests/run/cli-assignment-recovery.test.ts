/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { reviewRun, findings } from "../support/review-run.ts";
import { ciRepairRun } from "../support/ci-repair-run.ts";
import { conflictRepairRun } from "../support/conflict-repair-run.ts";
import { documentationRun } from "../support/documentation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";
import { validConfig } from "../support/cli-project.ts";
import type { TerminalConfirmations } from "../../src/run/confirmations.ts";
import type {
  AgentEvent,
  AgentMessage,
  PlatformAdapter,
} from "../../src/adapter.ts";
import {
  committed,
  implementationRun,
  publish,
} from "../support/implementation-run.ts";

await test(
  "readiness recovers a missing business Handoff at the same path and Assignment",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t);
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    const messages: AgentMessage[] = [];
    let callback!: (event: AgentEvent) => void;
    fixture.state.onTask = async () => {
      /* Intentionally no Handoff or events. */
    };
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      return {
        ...base,
        async subscribeSessionEvents(_handle, onEvent) {
          callback = onEvent;
          return async () => {
            /* Intentionally no Handoff or events. */
          };
        },
        async sendMessage(handle, message) {
          if (message.text.startsWith("Session Probe"))
            return base.sendMessage(handle, message);
          messages.push(message);
          if (messages.length === 1) {
            await base.sendMessage(handle, message);
            callback({ type: "input_ready" });
          } else {
            const saved = await fixture.snapshot();
            assert.match(message.text, /Continue unfinished work/);
            assert.ok(
              message.text.includes(JSON.stringify(saved.invocation!.path)),
            );
            fixture.state.evidence.commits = committed().commits;
            await publish(saved.invocation!.path, committed());
          }
        },
      } satisfies PlatformAdapter;
    };
    assert.match(
      (await fixture.run()).summary.tickets![0]!.detail,
      /CI-ready/u,
    );
    assert.equal(messages.length, 2);
    assert.equal(messages[0]!.assignmentId, messages[1]!.assignmentId);
    assert.notEqual(messages[0]!.messageId, messages[1]!.messageId);
    assert.deepEqual((await fixture.snapshot()).result, committed());
  },
);

for (const [name, create, prefix] of [
  ["Probe", implementationRun, "Session Probe"],
  ["Implementation", implementationRun, "Implementation assignment"],
  ["Review", (t: TestContext) => reviewRun(t, 1), "Review assignment"],
  [
    "Review fix",
    async (t: TestContext) => {
      const fixture = await reviewRun(t, 1);
      fixture.reviewState.onReview = findings;
      return fixture;
    },
    "Fix assignment",
  ],
  ["CI repair", ciRepairRun, "CI repair assignment"],
  ["conflict repair", conflictRepairRun, "Conflict repair assignment"],
  ["Documentation", documentationRun, "Documentation assignment"],
] as const) {
  for (const mode of ["recovery", "correction"] as const) {
    await test(
      `${name} ${mode} preserves the assignment and accepts verified evidence`,
      { timeout: 10_000 },
      async (t) => {
        const fixture = await create(t);
        const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
          fixture.dependencies.adapter,
        );
        const callbacks = new Map<object, (event: AgentEvent) => void>();
        let original: AgentMessage | undefined;
        let file: string;
        let evidence: string;
        let recovered = false;
        fixture.dependencies.adapter.createPlatformAdapter = async (
          ...args
        ) => {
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
              if (!original?.assignmentId && message.text.startsWith(prefix)) {
                original = message;
                file = promptAssignment(message.text).path;
                await base.sendMessage(handle, message);
                evidence = await readFile(file, "utf8");
                if (mode === "recovery") {
                  await unlink(file);
                  callbacks.get(handle)!({ type: "input_ready" });
                  callbacks.get(handle)!({ type: "input_ready" });
                } else await publish(file, {});
              } else if (
                original?.assignmentId &&
                message.assignmentId === original.assignmentId
              ) {
                assert.equal(recovered, false);
                assert.notEqual(message.messageId, original.messageId);
                const next = promptAssignment(message.text).path;
                if (mode === "recovery") {
                  assert.equal(next, file);
                  assert.match(
                    message.text,
                    /^Continue (?:unfinished work|the unfinished Session Probe)/u,
                  );
                } else {
                  assert.notEqual(next, file);
                  assert.match(
                    message.text,
                    /Correct the (?:previous Probe|.*handoff)/u,
                  );
                  await writeFile(file, evidence); // Superseded evidence must not complete the Assignment.
                }
                recovered = true;
                await writeFile(next, evidence);
                callbacks.get(handle)!({ type: "input_ready" });
              } else await base.sendMessage(handle, message);
            },
          } satisfies PlatformAdapter;
        };
        const result = await fixture.run();
        assert.ok(
          ["incomplete", "succeeded"].includes(result.summary.outcome),
          JSON.stringify(result),
        );
        assert.ok(recovered);
        assert.equal(fixture.dependencies.pauses.length, 0);
      },
    );
  }
}

for (const late of [false, true]) {
  await test(
    `zero recovery budget restores the Pause and ${late ? "accepts late evidence" : "authorizes exactly one retry"}`,
    { timeout: 10_000 },
    async (t) => {
      const config = {
        ...validConfig,
        agentRecoveryLimit: 0,
        handoffCorrectionLimit: 1,
      };
      const fixture = await implementationRun(t, config);
      const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
        fixture.dependencies.adapter,
      );
      let callback!: (event: AgentEvent) => void;
      const messages: AgentMessage[] = [];
      fixture.state.onTask = async () => {
        /* Intentionally no Handoff or events. */
      };
      fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
        const base = await factory(...args);
        return {
          ...base,
          async subscribeSessionEvents(_handle, onEvent) {
            callback = onEvent;
            return async () => {
              /* Intentionally no Handoff or events. */
            };
          },
          async sendMessage(handle, message) {
            if (message.text.startsWith("Session Probe"))
              return base.sendMessage(handle, message);
            messages.push(message);
            if (messages.length === 1) {
              await base.sendMessage(handle, message);
              callback({ type: "input_ready" });
            } else {
              assert.match(message.text, /^Continue unfinished work/u);
              assert.equal((await fixture.snapshot()).budget?.recovery, 1);
              fixture.state.evidence.commits = committed().commits;
              await publish(
                (await fixture.snapshot()).invocation!.path,
                committed(),
              );
            }
          },
        } satisfies PlatformAdapter;
      };
      let control!: TerminalConfirmations;
      Object.assign(fixture.dependencies, {
        onPauseControl(value: TerminalConfirmations) {
          control = value;
        },
      });
      let firstPause: string;
      fixture.dependencies.operator.pause = async (message) => {
        assert.match(message, /recovery budget exhausted/u);
        assert.equal(messages.length, 1);
        firstPause = control.pauses[0]!.pauseId;
        assert.deepEqual(control.pauses[0]!.allowedActions, [
          "retry",
          "skip",
          "cancel",
        ]);
        return "q";
      };
      assert.equal((await fixture.run()).summary.outcome, "cancelled");
      const saved = await fixture.snapshot();
      assert.deepEqual(saved.budget, {
        recovery: 0,
        correction: 0,
        exhausted: "recovery",
      });
      fixture.dependencies.signal = new AbortController().signal;
      fixture.dependencies.operator.pause = async (message) => {
        assert.match(message, /recovery budget exhausted/u);
        assert.notEqual(control.pauses[0]!.pauseId, firstPause);
        assert.equal(
          messages.length,
          1,
          "no continuation before explicit decision",
        );
        if (late) {
          fixture.state.evidence.commits = committed().commits;
          await publish(saved.invocation!.path, committed());
        }
        return "";
      };
      assert.match(
        (await fixture.run()).summary.tickets![0]!.detail,
        /CI-ready/u,
      );
      assert.equal(messages.length, late ? 1 : 2);
      assert.deepEqual((await fixture.snapshot()).result, committed());
      assert.equal((await fixture.snapshot()).assignmentId, saved.assignmentId);
    },
  );
}

await test(
  "a charged interrupted recovery restores uncertainty before allowing a retry",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t, {
      ...validConfig,
      agentRecoveryLimit: 1,
    });
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    const messages: AgentMessage[] = [];
    let callback!: (event: AgentEvent) => void;
    fixture.state.onTask = async () => {
      /* Intentionally no Handoff or events. */
    };
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      return {
        ...base,
        async subscribeSessionEvents(_handle, onEvent) {
          callback = onEvent;
          return async () => {
            /* Intentionally no Handoff or events. */
          };
        },
        async sendMessage(handle, message) {
          if (message.text.startsWith("Session Probe"))
            return base.sendMessage(handle, message);
          messages.push(message);
          if (messages.length === 1) {
            await base.sendMessage(handle, message);
            callback({ type: "input_ready" });
          } else if (messages.length === 2) {
            assert.equal((await fixture.snapshot()).budget?.recovery, 1);
            fixture.controller.abort();
            throw new Error("recovery acknowledgement lost");
          } else {
            assert.equal((await fixture.snapshot()).budget?.recovery, 1);
            fixture.state.evidence.commits = committed().commits;
            await publish(
              (await fixture.snapshot()).invocation!.path,
              committed(),
            );
          }
        },
      } satisfies PlatformAdapter;
    };
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const saved = await fixture.snapshot();
    assert.equal(saved.budget?.recovery, 1);
    assert.ok(saved.uncertainSubmission);
    fixture.dependencies.signal = new AbortController().signal;
    fixture.dependencies.operator.pause = async (message) => {
      assert.match(message, /message delivery is uncertain/u);
      assert.equal(messages.length, 2);
      return "r";
    };
    assert.match(
      (await fixture.run()).summary.tickets![0]!.detail,
      /CI-ready/u,
    );
    assert.equal(messages.length, 3);
    assert.equal(messages[1]!.text, messages[2]!.text);
    assert.equal(messages[1]!.assignmentId, messages[2]!.assignmentId);
    assert.notEqual(messages[1]!.messageId, messages[2]!.messageId);
    assert.equal((await fixture.snapshot()).budget?.recovery, 1);
  },
);

await test(
  "correction and recovery exhaustion reset only their own counters",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t, {
      ...validConfig,
      agentRecoveryLimit: 1,
      handoffCorrectionLimit: 0,
    });
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    const messages: AgentMessage[] = [];
    let callback!: (event: AgentEvent) => void;
    fixture.state.onTask = async () => {
      /* Intentionally no Handoff or events. */
    };
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      return {
        ...base,
        async subscribeSessionEvents(_handle, onEvent) {
          callback = onEvent;
          return async () => {
            /* Intentionally no Handoff or events. */
          };
        },
        async sendMessage(handle, message) {
          if (message.text.startsWith("Session Probe"))
            return base.sendMessage(handle, message);
          messages.push(message);
          const saved = await fixture.snapshot();
          if (messages.length === 1) {
            await base.sendMessage(handle, message);
            callback({ type: "input_ready" });
          } else if (messages.length === 2) {
            assert.equal(saved.budget?.recovery, 1);
            await publish(saved.invocation!.path, {});
          } else if (messages.length === 3) {
            assert.match(message.text, /^Correct the implementation handoff/u);
            assert.deepEqual(saved.budget, { recovery: 1, correction: 1 });
            callback({ type: "input_ready" });
          } else {
            assert.match(message.text, /^Continue unfinished work/u);
            assert.deepEqual(saved.budget, { recovery: 1, correction: 1 });
            fixture.state.evidence.commits = committed().commits;
            await publish(saved.invocation!.path, committed());
          }
        },
      } satisfies PlatformAdapter;
    };
    const pauses: string[] = [];
    fixture.dependencies.operator.pause = async (message) => {
      const saved = await fixture.snapshot();
      pauses.push(saved.budget!.exhausted!);
      assert.match(message, /budget exhausted/u);
      return "";
    };
    assert.match(
      (await fixture.run()).summary.tickets![0]!.detail,
      /CI-ready/u,
    );
    assert.deepEqual(pauses, ["correction", "recovery"]);
    assert.equal(messages.length, 4);
    assert.equal(new Set(messages.map((m) => m.assignmentId)).size, 1);
    assert.equal(new Set(messages.map((m) => m.messageId)).size, 4);
    assert.equal((await fixture.snapshot()).superseded.length, 1);
  },
);

await test(
  "an interrupted Probe in a known native Session continues the same assignment without spending budget",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await implementationRun(t);
    const reference = "known-native";
    fixture.dependencies.operator.pause = async (message) => {
      assert.fail(message);
    };
    let polls = 0;
    fixture.state.onSleep = async (ms) => {
      if (ms === 250)
        assert.equal(++polls, 1, "unexpected repeated Handoff poll");
    };
    fixture.dependencies.terminalPlugin.execute = async () => reference;
    fixture.state.onTask = async () => {
      fixture.controller.abort();
    };
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const business = await fixture.snapshot();
    const second = new AbortController();
    fixture.dependencies.signal = second.signal;
    fixture.dependencies.terminalPlugin.execute = async (tab) =>
      fixture.state.manualTabs.some(({ handle }) => handle === tab)
        ? reference
        : undefined;
    fixture.state.onProbe = async () => {
      second.abort();
    };
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const interrupted = await fixture.snapshot();
    assert.equal(interrupted.probe!.completed, false);
    assert.equal(interrupted.probe!.uncertainSubmission, undefined);
    const messages: AgentMessage[] = [];
    const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
      fixture.dependencies.adapter,
    );
    fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
      const base = await factory(...args);
      return {
        ...base,
        async sendMessage(handle, message) {
          messages.push(message);
          if (
            message.text.startsWith("Continue the unfinished Session Probe")
          ) {
            assert.equal(message.assignmentId, interrupted.probe!.assignmentId);
            assert.equal(
              promptAssignment(message.text).path,
              interrupted.probe!.path,
            );
            await publish(interrupted.probe!.path, { sessionid: reference });
          } else if (message.text === "continue") {
            assert.equal(message.assignmentId, business.assignmentId);
            fixture.state.evidence.commits = committed().commits;
            await publish(business.invocation!.path, committed());
          } else await base.sendMessage(handle, message);
        },
      };
    };
    fixture.dependencies.signal = new AbortController().signal;
    assert.match(
      (await fixture.run()).summary.tickets![0]!.detail,
      /CI-ready/u,
    );
    const completed = await fixture.snapshot();
    assert.equal(
      completed.probe!.assignmentId,
      interrupted.probe!.assignmentId,
    );
    assert.equal(completed.probe!.budget, undefined);
    assert.equal(completed.budget, undefined);
    assert.equal(completed.probe!.completed, true);
    assert.equal(messages.length, 2);
  },
);
