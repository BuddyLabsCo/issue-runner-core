/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { executeCli } from "../../src/cli.ts";
import {
  implementationRun,
  implementationCommand,
  committed,
  publish,
} from "../support/implementation-run.ts";
import { documentationRun } from "../support/documentation-run.ts";
import { findings, reviewRun } from "../support/review-run.ts";
import { ciRepairRun } from "../support/ci-repair-run.ts";

await test("an interrupted execution resumes its exact opaque native ref before accepting PR metadata", async (t) => {
  const fixture = await implementationRun(t);
  const native = "  opaque/$&/$`/$'/native  ";
  fixture.state.onProbe = async (assignment) =>
    publish(String(assignment.path), { sessionid: native });
  fixture.state.onTask = async () => fixture.controller.abort();
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const saved = await fixture.snapshot();
  assert.equal(saved.pr_title, undefined);
  let resumes = 0;
  fixture.dependencies.terminalPlugin.execute = async (_tab, command) => {
    assert.equal(command, `any-cli --resume "${native}"`);
    resumes++;
    return native;
  };
  fixture.dependencies.terminalPlugin.onInput = async (_tab, text) => {
    assert.equal(text, "continue");
    fixture.state.evidence.commits = committed().commits;
    await publish(saved.invocation!.path, committed());
  };
  const result = await executeCli(implementationCommand, {
    ...fixture.dependencies,
    signal: new AbortController().signal,
  });
  assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
  assert.equal(resumes, 2);
  assert.equal(fixture.state.probeCount, 1);
  assert.equal(fixture.state.taskCount, 1);
  assert.equal(
    (await fixture.snapshot()).publication?.title,
    committed().pr_title,
  );
});

await test("an identity checkpoint can resume before the first business assignment exists", async (t) => {
  const fixture = await implementationRun(t);
  fixture.state.onTask = async () => fixture.controller.abort();
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const saved = await fixture.snapshot();
  await publish(
    path.join(fixture.directory, "recovery", `${saved.input_hash}-50.json`),
    {
      ...saved,
      phase: "worktree_created",
      invocation: undefined,
      pendingPrompt: undefined,
    },
  );
  fixture.dependencies.terminalPlugin.execute = async (_tab, command) => {
    assert.equal(
      command,
      `any-cli --resume "${saved.roles.implement!.sessionid}"`,
    );
    return saved.roles.implement!.sessionid;
  };
  fixture.state.onTask = async (file) => {
    fixture.state.evidence.commits = committed().commits;
    await publish(file, committed());
  };
  const result = await executeCli(implementationCommand, {
    ...fixture.dependencies,
    signal: new AbortController().signal,
  });
  assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
  assert.equal((await fixture.snapshot()).execution_id, saved.execution_id);
  assert.equal(fixture.state.probeCount, 1);
});

await test("documentation establishes Probe identity before publishing business metadata", async (t) => {
  const fixture = await documentationRun(t);
  fixture.state.onProbe = async (assignment) =>
    publish(String(assignment.path), { sessionid: "document-native" });
  fixture.state.onTask = async (file) => {
    assert.equal(
      (await fixture.snapshot()).roles.documentation?.sessionid,
      "document-native",
    );
    fixture.state.evidence.commits = committed().commits;
    await publish(file, {
      ...committed(),
      pr_title: "docs: business title",
      pr_body: "Document body. Closes #50",
    });
  };
  assert.equal(
    (await fixture.run(["--no-auto-merge"])).summary.outcome,
    "incomplete",
  );
  assert.equal(
    (await fixture.snapshot()).publication?.title,
    "docs: business title",
  );
  assert.equal(fixture.state.probeCount, 1);
});

await test("base commands preserve independent implementation and Review roles through a Review fix", async (t) => {
  const fixture = await reviewRun(t, 1);
  fixture.reviewState.onReview = findings;
  assert.match((await fixture.run()).summary.tickets![0]!.detail, /CI-ready/);
  const saved = await fixture.snapshot();
  assert.notEqual(
    saved.roles.implement?.sessionid,
    saved.roles.review?.sessionid,
  );
  assert.equal(fixture.state.probeCount, 2);
  assert.equal(fixture.reviewState.fixes.length, 1);
  assert.equal(
    fixture.state.submissions.filter(
      ({ text }) =>
        text === `any-cli --resume "${saved.roles.implement!.sessionid}"`,
    ).length,
    1,
  );
});

await test("base repair identity persists independently of the implementation role", async (t) => {
  const fixture = await ciRepairRun(t);
  const task = fixture.repairs.onTask;
  fixture.repairs.onTask = async (file, evidence) => {
    const saved = await fixture.snapshot();
    assert.notEqual(
      saved.roles.implement?.sessionid,
      saved.publication?.ciRepair?.attempts.at(-1)?.sessionid,
    );
    assert.equal(
      saved.publication?.ciRepair?.attempts.at(-1)?.sessionid,
      "ci-session-1",
    );
    await task(file, evidence);
  };
  assert.match((await fixture.run()).summary.tickets![0]!.detail, /CI-ready/);
  assert.equal(fixture.state.probeCount, 1);
  assert.equal(fixture.repairs.probes.length, 1);
});
