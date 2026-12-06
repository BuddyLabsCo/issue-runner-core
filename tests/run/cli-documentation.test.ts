import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import { documentationRun } from "../support/documentation-run.ts";
import { validConfig } from "../support/cli-project.ts";
import { publish } from "../support/implementation-run.ts";

const noChange = {
  outcome: "no_change",
  pr_title: "docs: maintain documentation",
  pr_body: "Maintain documentation.",
  summary: "Documentation is current",
  commits: [],
  findings_file: null,
};

await test("standalone documentation delivers a Maintenance Ticket without business selection or ordinary Review", async (t) => {
  const fixture = await documentationRun(t);
  fixture.dependencies.tracker.readViewer = () =>
    assert.fail("documentation must not resolve viewer identity");
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(fixture.maintenance.creates, 1);
  assert.equal(fixture.state.probeCount, 1);
  assert.equal(fixture.state.taskCount, 1);
  assert.equal(fixture.publicationState.creations, 1);
  assert.equal(fixture.integrationState.requests.length, 1);
  assert.equal(fixture.integrationState.closures, 1);
  assert.equal(fixture.state.closedTabs.length, 1);
  assert.equal(fixture.state.submissions[0]!.text, "document-cli");
  assert.equal("agent" in fixture.state.tabOptions[0]!, false);
  assert.equal(fixture.state.tabOptions[0]!.submitKey, "Shift+Enter");
  assert.ok(fixture.state.tabOptions[0]!.signal instanceof AbortSignal);
  const progress = await fixture.snapshot();
  assert.equal(progress.roles.implement, undefined);
  assert.equal(progress.reviews, undefined);
  assert.equal(progress.publication?.phase, "delivered");
  assert.deepEqual(fixture.maintenance.cleanup, [progress.worktree]);
  await assert.rejects(access(progress.invocation!.path), { code: "ENOENT" });
});

await test("verified documentation no_change closes without a PR even with no-auto-merge and code_host closure", async (t) => {
  const fixture = await documentationRun(t, "code_host");
  fixture.state.onTask = async (file) => {
    fixture.state.evidence.changed = false;
    await publish(file, noChange);
  };
  const result = await fixture.run(["--no-auto-merge"]);
  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(fixture.publicationState.pushes, 0);
  assert.equal(fixture.publicationState.creations, 0);
  assert.equal(fixture.integrationState.requests.length, 0);
  assert.equal(fixture.integrationState.closures, 1);
  assert.equal(fixture.state.closedTabs.length, 1);
  assert.equal((await fixture.snapshot()).noChangeClosure, "completed");
  assert.equal(fixture.maintenance.cleanup.length, 0);
  assert.deepEqual(fixture.state.manualTabs[0]!.commands, [
    (await fixture.snapshot()).roles.documentation!.resume,
  ]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.tickets?.[0]?.kind, "maintenance");
  assert.equal(result.summary.tickets?.[0]?.status, "no_change");
  assert.deepEqual(result.summary.tickets?.[0]?.retainedWorktrees, [
    (await fixture.snapshot()).worktree,
  ]);
  const previous = await fixture.snapshot();
  assert.equal(
    (await fixture.run(["--no-auto-merge"])).summary.outcome,
    "succeeded",
  );
  assert.equal(fixture.maintenance.creates, 2);
  const next = await fixture.snapshot();
  assert.notEqual(next.ticket, previous.ticket);
  assert.notEqual(next.execution_id, previous.execution_id);
  assert.notEqual(next.ownership_id, previous.ownership_id);
});

await test("a documentation Probe written while stopped requires a saved identity before resume", async (t) => {
  const fixture = await documentationRun(t);
  const probe = fixture.state.onProbe;
  fixture.state.onProbe = async (assignment) => {
    await probe(assignment);
    fixture.controller.abort();
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const before = await fixture.snapshot();
  fixture.dependencies.signal = new AbortController().signal;
  fixture.dependencies.operator.pause = (message) => {
    assert.match(message, /Enter to restart/u);
    return Promise.resolve("q");
  };
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled", JSON.stringify(result));
  assert.ok(fixture.dependencies.messages.includes("unable to recover"));
  assert.equal((await fixture.snapshot()).execution_id, before.execution_id);
  assert.equal(fixture.state.probeCount, 1);
  assert.equal(fixture.state.taskCount, 0);
  assert.equal(fixture.maintenance.creates, 1);
});

await test("an interrupted documentation Probe without a handoff requires explicit restart", async (t) => {
  const fixture = await documentationRun(t);
  const probe = fixture.state.onProbe;
  fixture.state.onProbe = () => {
    fixture.controller.abort();
    return Promise.resolve();
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const before = await fixture.snapshot();
  assert.ok(before.probe);
  assert.equal(before.roles.documentation, undefined);
  fixture.dependencies.signal = new AbortController().signal;
  fixture.state.onProbe = probe;
  fixture.dependencies.operator.pause = (message) => {
    assert.match(message, /Enter to restart/);
    return Promise.resolve("q");
  };
  const probes = fixture.state.probeCount;
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled", JSON.stringify(result));
  assert.equal((await fixture.snapshot()).execution_id, before.execution_id);
  assert.equal(fixture.state.probeCount, probes);
  assert.equal(fixture.state.taskCount, 0);
});

await test("no_change with actual changes is corrected before closure and cleanup", async (t) => {
  const fixture = await documentationRun(t);
  fixture.state.onTask = (file) => publish(file, noChange);
  fixture.state.onCorrection = async (file) => {
    assert.equal(fixture.integrationState.closures, 0);
    assert.equal(fixture.maintenance.cleanup.length, 0);
    fixture.state.evidence.changed = false;
    await publish(file, noChange);
  };
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  const saved = await fixture.snapshot();
  assert.equal(saved.superseded.length, 1);
  assert.equal(fixture.integrationState.closures, 1);
  assert.equal(fixture.publicationState.creations, 0);
});

await test("no-auto-merge documentation retains the PR, Worktree, and handoffs without closing", async (t) => {
  const fixture = await documentationRun(t);
  assert.equal(
    (await fixture.run(["--no-auto-merge"])).summary.outcome,
    "incomplete",
  );
  const progress = await fixture.snapshot();
  assert.equal(progress.publication?.phase, "checks_ready");
  await access(progress.worktree);
  await access(progress.invocation!.path);
  assert.equal(fixture.state.closedTabs.length, 1);
  assert.equal(fixture.integrationState.requests.length, 0);
  assert.equal(fixture.integrationState.closures, 0);
  assert.equal(fixture.maintenance.cleanup.length, 0);
  assert.equal(
    (await fixture.run(["--no-auto-merge"])).summary.outcome,
    "incomplete",
  );
  assert.equal(fixture.publicationState.creations, 1);
  assert.equal(fixture.state.taskCount, 1);
});

await test("retry first reconciles a Maintenance label that appeared during its Pause", async (t) => {
  const fixture = await documentationRun(t);
  let writes = 0;
  fixture.dependencies.tracker.createLabel = () => {
    writes++;
    return Promise.reject(new Error("label creation unavailable"));
  };
  fixture.dependencies.operator.pause = (message) => {
    assert.match(message, /label creation unavailable/);
    fixture.maintenance.labels.push("doc-maintain");
    return Promise.resolve("");
  };
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "succeeded");
  assert.equal(
    writes,
    validConfig.operationRetry + 1,
    "accepted retry must not replay a now-observed write",
  );
  assert.equal(fixture.maintenance.creates, 1);
});
