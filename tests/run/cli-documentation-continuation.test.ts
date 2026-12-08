/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readdir, rmdir } from "node:fs/promises";
import test from "node:test";
import { executeCli } from "../../src/cli.ts";
import {
  documentCommand,
  documentationRun,
} from "../support/documentation-run.ts";
import { committed, publish } from "../support/implementation-run.ts";
import { assertBusinessAssignment } from "../support/prompt-assignment.ts";

const noChange = {
  outcome: "no_change",
  pr_title: "docs: maintain documentation",
  pr_body: "Maintain documentation.",
  summary: "Documentation is current",
  commits: [],
  findings_file: null,
};

for (const outcome of ["committed", "no_change"] as const) {
  await test(`documentation recovery preserves its active correction and its own ${outcome} result`, async (t) => {
    const fixture = await documentationRun(t);
    fixture.state.onTask = (file) => publish(file, {});
    fixture.state.onCorrection = async () => {
      /* Wait for the assigned correction. */
    };
    fixture.state.onSleep = async (ms) => {
      if (ms === 250) fixture.controller.abort();
    };
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const saved = await fixture.snapshot();
    const initial = fixture.state.submissions.find(({ text }) =>
      text.startsWith("Implementation assignment\n"),
    )!;
    const correction = fixture.state.submissions.at(-1)!;
    assertBusinessAssignment(initial, saved.superseded[0]!);
    assertBusinessAssignment(correction, saved.invocation!.path);
    assert.equal(initial.tab, correction.tab);
    assert.equal(initial.chord, "Shift+Enter");
    assert.equal(correction.chord, "Shift+Enter");
    assert.notEqual(saved.superseded[0], saved.invocation!.path);
    assert.equal(fixture.maintenance.cleanup.length, 0);
    for (const file of saved.superseded) await publish(file, noChange);
    const recovery = path.join(fixture.directory, "recovery");
    // An unrelated business checkpoint must not supply history, counts, or paths.
    await publish(path.join(recovery, `${saved.input_hash}-77.json`), {
      ...saved,
      ticket: 77,
      purpose: undefined,
      execution_id: "business-execution",
      roles: { implement: { sessionid: "business-history" } },
    });
    const submitted = fixture.state.submissions.length;
    const sleeps = fixture.state.sleeps.length;
    const environments = fixture.state.agentEnvironments.length;
    const result = outcome === "committed" ? committed() : noChange;
    fixture.state.evidence.changed = outcome === "committed";
    fixture.state.evidence.commits = result.commits;
    fixture.state.onProbe = async () => assert.fail("metadata must stay fixed");
    fixture.state.onCorrection = async () =>
      assert.fail("resume uses continue for already submitted feedback");
    const submit = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text, chord) => {
      await submit(tab, text, chord);
      if (text === "continue") await publish(saved.invocation!.path, result);
    };
    fixture.state.onSleep = async (ms) => assert.ok(ms > 0);
    fixture.dependencies.signal = new AbortController().signal;

    const resumed = await fixture.run();

    assert.equal(resumed.summary.outcome, "succeeded", JSON.stringify(resumed));
    assert.deepEqual(
      fixture.state.submissions.slice(submitted).map(({ text }) => text),
      ['document-cli --resume "native/$&/$`/$\'/session"', "continue"],
    );
    const continuation = fixture.state.submissions.at(-1)!;
    assertBusinessAssignment(continuation, saved.invocation!.path);
    assert.equal(continuation.chord, "Shift+Enter");
    assert.equal(continuation.tab, fixture.state.submissions[submitted]!.tab);
    assert.deepEqual(
      fixture.state.sleeps
        .slice(sleeps)
        .filter((ms) => ms !== 30_000 && ms !== 10_000),
      [250],
    );
    const current = await fixture.snapshot();
    assert.equal(current.execution_id, saved.execution_id);
    assert.deepEqual(current.roles, saved.roles);
    assert.deepEqual(current.invocation, saved.invocation);
    assert.equal(current.pr_title, result.pr_title);
    assert.equal(current.pr_body, result.pr_body);
    assert.deepEqual(current.result, result);
    assert.equal(fixture.state.probeCount, 1);
    assert.equal(fixture.state.taskCount, 1);
    assert.equal(fixture.maintenance.creates, 1);
    assert.equal(fixture.state.agentEnvironments.length, environments + 1);
    for (const env of fixture.state.agentEnvironments)
      assert.deepEqual(env, {});
  });
}

for (const change of ["arguments", "command name", "command rename"]) {
  await test(`documentation recovers after a change in ${change}`, async (t) => {
    const fixture = await documentationRun(t);
    fixture.state.onTask = async () => fixture.controller.abort();
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const old = await fixture.snapshot();
    fixture.dependencies.signal = new AbortController().signal;
    if (change !== "arguments")
      fixture.dependencies.commandName =
        change === "command name"
          ? "another-terminal"
          : "generic-terminal-next";
    fixture.state.evidence.changed = false;
    fixture.state.evidence.commits = [];
    const submit = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text, chord) => {
      await submit(tab, text, chord);
      if (text === "continue") await publish(old.invocation!.path, noChange);
    };
    const result = await executeCli(
      change === "arguments"
        ? [...documentCommand, "--no-auto-merge"]
        : documentCommand,
      fixture.dependencies,
    );

    assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
    const current = await fixture.snapshot();
    assert.equal(current.input_hash, old.input_hash);
    assert.equal(current.execution_id, old.execution_id);
    assert.equal(current.worktree, old.worktree);
    assert.equal(current.invocation!.path, old.invocation!.path);
    assert.equal(fixture.maintenance.creates, 1);
    assert.deepEqual(fixture.dependencies.pauses, []);
    assert.deepEqual(
      fixture.maintenance.cleanup,
      change === "arguments" ? [] : [current.worktree],
    );
  });
}

await test("maintenance remains in cleanup with its execution context during a cleanup Pause", async (t) => {
  const fixture = await documentationRun(t);
  let readStatus!: () => import("../../src/adapter.ts").RunStatus;
  Object.assign(fixture.dependencies, {
    async registerRun(read: typeof readStatus) {
      readStatus = read;
      return () => Promise.resolve();
    },
  });
  const cleanup = fixture.dependencies.gitWorkspace.cleanupWorktree.bind(
    fixture.dependencies.gitWorkspace,
  );
  let attempts = 0;
  fixture.dependencies.gitWorkspace.cleanupWorktree = async (input) => {
    if (++attempts <= 2) throw new Error("scripted cleanup unavailable");
    await cleanup(input);
  };
  let paused = false;
  fixture.dependencies.operator.pause = async (message) => {
    assert.match(message, /scripted cleanup unavailable/u);
    const status = readStatus();
    const maintenance = status.issues.find(
      ({ kind }) => kind === "maintenance",
    )!;
    assert.equal(maintenance.phase, "cleanup");
    assert.equal(maintenance.outcome, undefined);
    assert.ok(maintenance.issue.executionId);
    assert.ok(maintenance.issue.worktree);
    assert.equal(status.pauses[0]?.scope.kind, "issue");
    paused = true;
    return "";
  };
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.ok(paused);
  assert.equal(readStatus().issues[0]?.phase, "completed");
});

await test("new maintenance Ticket is queryable during its creation checkpoint Pause", async (t) => {
  const fixture = await documentationRun(t);
  let readStatus!: () => import("../../src/adapter.ts").RunStatus;
  Object.assign(fixture.dependencies, {
    async registerRun(read: typeof readStatus) {
      readStatus = read;
      return () => Promise.resolve();
    },
  });
  const create = fixture.dependencies.tracker.createMaintenanceTicket.bind(
    fixture.dependencies.tracker,
  );
  let blocked!: string;
  fixture.dependencies.tracker.createMaintenanceTicket = async (...args) => {
    const ticket = await create(...args);
    const recovery = path.join(fixture.directory, "recovery");
    blocked = path.join(
      recovery,
      (await readdir(recovery)).find((file) =>
        file.endsWith("-document.json"),
      )! + ".tmp",
    );
    await mkdir(blocked);
    return ticket;
  };
  let observed = false;
  fixture.dependencies.operator.pause = async (message) => {
    assert.match(message, /save_maintenance_checkpoint|EISDIR/u);
    const status = readStatus();
    assert.deepEqual(status.issues[0], {
      issue: { issueNumber: 50 },
      kind: "maintenance",
      phase: "pending",
    });
    assert.deepEqual(status.pauses[0]?.scope, {
      kind: "issue",
      issue: { issueNumber: 50 },
    });
    observed = true;
    await rmdir(blocked);
    return "";
  };
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.ok(observed);
  assert.equal(fixture.maintenance.creates, 1);
});
