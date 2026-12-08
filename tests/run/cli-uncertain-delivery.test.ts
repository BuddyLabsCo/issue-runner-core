/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import fs, { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { executeCli } from "../../src/cli.ts";
import { ciRepairRun } from "../support/ci-repair-run.ts";
import test from "node:test";
import type { AgentEvent, AgentMessage } from "../../src/adapter.ts";
import type { TerminalConfirmations } from "../../src/run/confirmations.ts";
import {
  committed,
  deferred,
  implementationRun,
  implementationCommand,
  publish,
} from "../support/implementation-run.ts";

for (const decision of [
  "continue",
  "retry",
  "late-result",
  "cancel",
  "rerun",
  "rerun-retry",
  "retry-failure",
] as const) {
  await test(
    `uncertain business submission: ${decision}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await implementationRun(t);
      const messages: AgentMessage[] = [];
      const handles: object[] = [];
      const allMessages: AgentMessage[] = [];
      const callbacks = new Map<object, (event: AgentEvent) => void>();
      const resumes: { handle: object; reference: string }[] = [];
      const paused = deferred<void>();
      let control!: TerminalConfirmations;
      const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
        fixture.dependencies.adapter,
      );
      fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
        const base = await factory(...args);
        return {
          ...base,
          async resumeSession(options) {
            const opened = await base.resumeSession(options);
            if (!options.label.endsWith(" (manual)"))
              resumes.push({
                handle: opened.handle,
                reference: options.nativeSessionReference,
              });
            return opened;
          },
          async subscribeSessionEvents(
            handle: object,
            callback: (event: AgentEvent) => void,
          ) {
            callbacks.set(handle, callback);
            return async () => {
              callbacks.delete(handle);
            };
          },
          async sendMessage(handle, message) {
            allMessages.push(message);
            if (!message.text.startsWith("Implementation assignment\n"))
              return base.sendMessage(handle, message);
            messages.push(message);
            handles.push(handle);
            if (
              messages.length === 1 ||
              (decision === "retry-failure" && messages.length === 2)
            )
              throw new Error("acknowledgement lost");
            await base.sendMessage(handle, message);
          },
        };
      };
      Object.assign(fixture.dependencies, {
        onPauseControl(value: TerminalConfirmations) {
          control = value;
        },
      });
      fixture.dependencies.operator.pause = async () => {
        paused.resolve();
        return new Promise(() => {
          /* Operator response is supplied via Core control. */
        });
      };
      const running = fixture.run();
      try {
        await paused.promise;
        const first = control.pauses[0]!;
        assert.deepEqual(first.allowedActions, ["continue", "retry", "cancel"]);
        assert.equal(first.scope.kind, "issue");
        const saved = await fixture.snapshot();
        assert.equal(saved.checkpoint_version, 2);
        assert.equal(first.scope.issue.assignmentId, saved.assignmentId);
        assert.equal(
          first.scope.issue.nativeSessionReference,
          saved.roles.implement!.sessionid,
        );
        assert.deepEqual(saved.uncertainSubmission, {
          ...messages[0],
          handoffPath: saved.invocation!.path,
          error: "Error: acknowledgement lost",
        });
        assert.equal(first.handoffPath, saved.invocation!.path);
        assert.equal(messages.length, 1);
        if (decision === "rerun" || decision === "rerun-retry") {
          fixture.controller.abort();
          assert.equal((await running).summary.outcome, "cancelled");
          const restoredPause = deferred<void>();
          fixture.dependencies.signal = new AbortController().signal;
          fixture.dependencies.operator.pause = async () => {
            restoredPause.resolve();
            return new Promise(() => {
              /* Operator response is supplied via Core control. */
            });
          };
          const rerun = fixture.run();
          await restoredPause.promise;
          const fresh = control.pauses[0]!;
          assert.notEqual(fresh.pauseId, first.pauseId);
          assert.equal(fresh.handoffPath, first.handoffPath);
          assert.equal(messages.length, 1);
          await assert.rejects(
            control.respondToPause(control.runId, first.pauseId, "retry"),
            /PAUSE_NOT_FOUND/,
          );
          if (decision === "rerun") {
            fixture.state.evidence.commits = committed().commits;
            await publish(saved.invocation!.path, committed());
          }
          assert.equal(control.pauses.length, 1);
          await control.respondToPause(
            control.runId,
            fresh.pauseId,
            decision === "rerun-retry" ? "retry" : "continue",
          );
          assert.match((await rerun).summary.tickets![0]!.detail, /CI-ready/);
          assert.equal(messages.length, decision === "rerun-retry" ? 2 : 1);
          assert.ok(allMessages.every(({ text }) => text !== "continue"));
          if (decision === "rerun") assert.deepEqual(resumes, []);
          if (decision === "rerun-retry") {
            assert.equal(messages[0]!.text, messages[1]!.text);
            assert.equal(messages[0]!.assignmentId, messages[1]!.assignmentId);
            assert.notEqual(messages[0]!.messageId, messages[1]!.messageId);
            assert.deepEqual(
              resumes.find(({ handle }) => handle === handles[1]),
              {
                handle: handles[1],
                reference: saved.roles.implement!.sessionid,
              },
            );
            assert.notEqual(handles[0], handles[1]);
          }
          assert.equal(
            (await fixture.snapshot()).assignmentId,
            saved.assignmentId,
          );
          return;
        }
        if (decision === "late-result") {
          fixture.state.evidence.commits = committed().commits;
          await publish(saved.invocation!.path, committed());
          const observed = deferred<void>();
          let reads = 0;
          const originalRead = fs.readFile.bind(fs);
          t.mock.method(
            fs,
            "readFile",
            async (...args: Parameters<typeof fs.readFile>) => {
              const result = await originalRead(...args);
              if (args[0] === saved.invocation!.path && ++reads === 2)
                observed.resolve();
              return result;
            },
          );
          syncBuiltinESMExports();
          t.after(() => {
            t.mock.restoreAll();
            syncBuiltinESMExports();
          });
          const ready = callbacks.get(handles[0]!)!;
          ready({ type: "input_ready" });
          ready({ type: "input_ready" });
          await observed.promise; // The second read cannot begin until the first observation has completed.
          assert.equal(reads, 2);
          assert.equal(control.pauses[0]!.pauseId, first.pauseId);
          assert.equal(control.pauses.length, 1);
          assert.equal(messages.length, 1);
        }
        if (decision === "continue") {
          fixture.state.onSleep = async (ms) => {
            if (ms === 250) {
              fixture.state.evidence.commits = committed().commits;
              await publish(saved.invocation!.path, committed());
            }
          };
        }
        if (decision === "retry-failure") {
          const reopened = deferred<void>();
          fixture.dependencies.operator.pause = async () => {
            reopened.resolve();
            return new Promise(() => {
              /* Await Core control. */
            });
          };
          await control.respondToPause(control.runId, first.pauseId, "retry");
          await reopened.promise;
          const second = control.pauses[0]!;
          assert.notEqual(second.pauseId, first.pauseId);
          await assert.rejects(
            control.respondToPause(control.runId, first.pauseId, "retry"),
            /PAUSE_NOT_FOUND/,
          );
          assert.equal(messages.length, 2);
          assert.notEqual(messages[0]!.messageId, messages[1]!.messageId);
          assert.equal(messages[0]!.assignmentId, messages[1]!.assignmentId);
          assert.equal(handles[0], handles[1]);
          await control.respondToPause(control.runId, second.pauseId, "cancel");
          assert.equal((await running).summary.outcome, "cancelled");
          assert.equal(messages.length, 2);
          assert.equal(
            (await fixture.snapshot()).uncertainSubmission!.messageId,
            messages[1]!.messageId,
          );
          return;
        }
        const action = decision === "late-result" ? "retry" : decision;
        await control.respondToPause(control.runId, first.pauseId, action);
        const result = await running;
        if (decision === "cancel") {
          assert.equal(result.summary.outcome, "cancelled");
          assert.equal((await fixture.snapshot()).result, undefined);
          assert.equal(messages.length, 1);
        } else {
          assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
          assert.equal(messages.length, decision === "retry" ? 2 : 1);
          if (decision === "retry") {
            assert.equal(handles[0], handles[1]);
            assert.equal(messages[0]!.assignmentId, messages[1]!.assignmentId);
            assert.equal(messages[0]!.text, messages[1]!.text);
            assert.notEqual(messages[0]!.messageId, messages[1]!.messageId);
          }
        }
      } finally {
        fixture.controller.abort();
        await running;
      }
    },
  );
}

await test("a rejected substantive prompt is audited and a confirmed delivery accepts the existing Handoff without replay", async (t) => {
  const fixture = await implementationRun(t);
  const submit = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  fixture.dependencies.terminalPlugin.onInput = async (tab, text, chord) => {
    await submit(tab, text, chord);
    if (text.startsWith("Implementation assignment\n"))
      throw new Error("submitText response lost after delivery");
  };
  let pauses = 0;
  fixture.dependencies.operator.pause = async (message) => {
    pauses++;
    assert.match(message, /submitText response lost after delivery/);
    return "c";
  };
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "incomplete");
  assert.equal(fixture.state.taskCount, 1);
  assert.equal(
    new Set(
      fixture.state.submissions
        .filter(
          (value) =>
            value.text.startsWith("Implementation assignment") ||
            value.text.startsWith("Session Probe"),
        )
        .map((value) => value.tab),
    ).size,
    1,
  );
  assert.equal(pauses, 1);
  assert.deepEqual((await fixture.snapshot()).result, committed());
  assert.match(
    await readFile(result.logPath!, "utf8"),
    /submitText response lost after delivery/,
  );
});

for (const feedback of ["Probe", "handoff"] as const) {
  await test(`uncertain ${feedback} feedback delivery is never replayed`, async (t) => {
    const fixture = await implementationRun(t);
    if (feedback === "Probe")
      fixture.state.onProbe = async (assignment) => {
        if (fixture.state.probeCount === 1)
          await publish(String(assignment.path), {});
      };
    else {
      fixture.state.onTask = async (file) => {
        fixture.state.evidence.commits = committed().commits;
        await publish(file, {});
      };
      fixture.state.onCorrection = async () => {
        /* No result from the uncertain submission yet. */
      };
    }
    const submit = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text, chord) => {
      await submit(tab, text, chord);
      if (
        text.startsWith("Correct the") ||
        (text.startsWith("Session Probe\n") && fixture.state.probeCount === 2)
      )
        throw new Error("feedback response lost after delivery");
    };
    fixture.dependencies.operator.pause = async (message) => {
      assert.match(message, /feedback response lost after delivery/);
      return "q";
    };
    const result = await fixture.run();
    assert.equal(result.summary.outcome, "cancelled", JSON.stringify(result));
    assert.equal(
      fixture.state.submissions.length,
      feedback === "Probe" ? 3 : 4,
    );
    const saved = await fixture.snapshot();
    assert.equal(saved.pendingPrompt, undefined);
    assert.equal(saved.superseded.length, 1);
    assert.equal(saved.result, undefined);
    assert.match(
      await readFile(result.logPath!, "utf8"),
      /feedback response lost after delivery/,
    );
    if (feedback === "handoff") {
      const before = fixture.state.submissions.length;
      fixture.dependencies.operator.pause = async () => {
        await publish(saved.invocation!.path, committed());
        return "c";
      };
      fixture.dependencies.signal = new AbortController().signal;
      assert.match(
        (await executeCli(implementationCommand, fixture.dependencies)).summary
          .tickets![0]!.detail,
        /CI-ready/u,
      );
      assert.deepEqual(fixture.state.submissions.slice(before), []);
      assert.deepEqual((await fixture.snapshot()).invocation, saved.invocation);
    }
  });
}

await test("Probe delivery retry preserves the exact prompt, Assignment and Handoff", async (t) => {
  const fixture = await implementationRun(t);
  const probes: AgentMessage[] = [];
  const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
    fixture.dependencies.adapter,
  );
  fixture.dependencies.adapter.createPlatformAdapter = async (...args) => {
    const base = await factory(...args);
    return {
      ...base,
      async sendMessage(handle, message) {
        if (message.text.startsWith("Session Probe\n")) {
          probes.push(message);
          if (probes.length === 1)
            throw new Error("Probe submission not acknowledged");
        }
        await base.sendMessage(handle, message);
      },
    };
  };
  const decisions = ["", "r"];
  fixture.dependencies.operator.pause = async () => {
    assert.equal(probes.length, 1);
    assert.ok((await fixture.snapshot()).probe?.uncertainSubmission);
    return decisions.shift()!;
  };
  assert.match((await fixture.run()).summary.tickets![0]!.detail, /CI-ready/);
  assert.equal(probes.length, 2);
  assert.equal(probes[0]!.text, probes[1]!.text);
  assert.equal(probes[0]!.assignmentId, probes[1]!.assignmentId);
  assert.notEqual(probes[0]!.messageId, probes[1]!.messageId);
  assert.deepEqual(decisions, []);
  assert.ok(fixture.dependencies.messages.includes("Unsupported input."));
});

await test("a restored uncertain initial Probe waits for a decision even with a published native identity", async (t) => {
  const fixture = await implementationRun(t);
  fixture.state.onProbe = async () => {
    throw new Error("Probe acknowledgement lost");
  };
  fixture.dependencies.operator.pause = async () => "q";
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const saved = await fixture.snapshot();
  const file = saved.probe!.path;
  assert.ok(saved.probe!.uncertainSubmission);
  await publish(file, { sessionid: "native-verified" });
  fixture.dependencies.signal = new AbortController().signal;
  let decisions = 0;
  fixture.dependencies.operator.pause = async () => {
    decisions++;
    assert.equal(fixture.state.probeCount, 1);
    assert.equal(fixture.state.taskCount, 0);
    assert.deepEqual((await fixture.snapshot()).probe, saved.probe);
    return "c";
  };
  assert.match((await fixture.run()).summary.tickets![0]!.detail, /CI-ready/);
  assert.equal(decisions, 1);
  assert.equal(fixture.state.probeCount, 1);
  assert.equal(
    (await fixture.snapshot()).roles.implement!.sessionid,
    "native-verified",
  );
});

await test("uncertain repair delivery preserves the consumed repair budget across a matching rerun", async (t) => {
  const fixture = await ciRepairRun(t);
  const repair = fixture.repairs.onTask;
  fixture.repairs.onTask = async (file, evidence) => {
    if (fixture.repairs.tasks.length === 1) {
      evidence.clean = false;
      await publish(file, {
        outcome: "no_change",
        summary: "No repair",
        commits: [],
        findings_file: null,
      });
    } else throw new Error("repair submission acknowledgement lost");
  };
  fixture.dependencies.operator.pause = async (message) => {
    assert.match(message, /repair submission acknowledgement lost/);
    assert.equal((await fixture.snapshot()).publication!.ciRepair!.consumed, 1);
    return "q";
  };
  const interrupted = await fixture.run();
  assert.equal(
    interrupted.summary.outcome,
    "cancelled",
    JSON.stringify(interrupted),
  );
  const before = (await fixture.snapshot()).publication!.ciRepair!;
  assert.equal(before.consumed, 1);
  assert.equal(before.attempts.length, 2);
  const attempt = before.attempts[1]!;
  assert.ok(attempt.uncertainSubmission);
  fixture.dependencies.signal = new AbortController().signal;
  fixture.dependencies.operator.pause = async (message) => {
    assert.match(message, /repair submission acknowledgement lost/);
    assert.deepEqual((await fixture.snapshot()).publication!.ciRepair, before);
    return "r";
  };
  fixture.repairs.onTask = async (file, evidence) => {
    assert.equal(file, attempt.invocation!.path);
    assert.equal((await fixture.snapshot()).publication!.ciRepair!.consumed, 1);
    await repair(file, evidence);
  };
  assert.match((await fixture.run()).summary.tickets![0]!.detail, /CI-ready/);
  const after = (await fixture.snapshot()).publication!.ciRepair!;
  assert.equal(after.consumed, 2);
  assert.equal(after.generation, before.generation);
  assert.equal(after.attempts.length, 2);
  assert.equal(after.attempts[1]!.attempt_id, attempt.attempt_id);
  assert.deepEqual(after.attempts[1]!.invocation, attempt.invocation);
  assert.equal(after.attempts[1]!.uncertainSubmission, undefined);
  assert.deepEqual(fixture.repairs.continuations, []);
  assert.equal(fixture.repairs.tasks[1], fixture.repairs.tasks[2]);
});
