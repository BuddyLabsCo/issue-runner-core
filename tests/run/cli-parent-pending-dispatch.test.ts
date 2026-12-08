/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import { promptAssignment } from "../support/prompt-assignment.ts";
import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { child, parentRun, parentDeliveryRun } from "../support/parent-run.ts";
import {
  committed,
  publish,
  implementationProgress,
} from "../support/implementation-run.ts";

function cancelAfterAssignment(
  fixture: Awaited<ReturnType<typeof parentRun>>,
  occurrence = 1,
): void {
  const { operator } = fixture.dependencies;
  const write = operator.write.bind(operator);
  operator.write = (message) => {
    write(message);
    if (
      message.startsWith("Issue #51 implement sessionid=") &&
      --occurrence === 0
    )
      fixture.controller.abort();
  };
}

await test("a cancelled initial assignment is submitted in its original conversation on restart", async (t) => {
  const ticket = child(51);
  const fixture = await parentRun(t, [ticket]);
  cancelAfterAssignment(fixture);
  const submitted: string[] = [];
  const submitText = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
    submitted.push(text);
    if (text === "continue") {
      fixture.controller.abort();
      return;
    }
    await submitText(tab, text);
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  assert.deepEqual(fixture.dispatched, []);
  const before = await implementationProgress(fixture.directory, 51);
  assert.match(before.pendingPrompt!, /^Implementation assignment\n/u);
  const resumedAt = submitted.length;
  fixture.dependencies.signal = new AbortController().signal;
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "incomplete");
  const resumed = submitted.slice(resumedAt);
  assert.equal(resumed[0], 'any-cli --resume "native-51"');
  assert.match(resumed[1]!, /^Implementation assignment\n/u);
  assert.equal(resumed.length, 2);
  assert.equal(resumed[1], before.pendingPrompt);
  assert.ok(resumed[1]!.includes(JSON.stringify(before.invocation!.path)));
  assert.deepEqual(fixture.dispatched, [51]);
  assert.deepEqual(fixture.writes, ["label:51", "assignee:51"]);
  const after = await implementationProgress(fixture.directory, 51);
  assert.equal(after.phase, "implementation_completed");
  assert.equal(after.execution_id, before.execution_id);
  assert.equal(after.ownership_id, before.ownership_id);
  assert.deepEqual(after.invocation, before.invocation);
  assert.deepEqual(after.roles, before.roles);
  assert.equal(after.pr_body, committed(51).pr_body);
  assert.equal(after.pendingPrompt, undefined);
});

await test("a cancelled charged correction retains its intent and requires a restart decision", async (t) => {
  const ticket = child(51);
  const fixture = await parentRun(t, [ticket]);
  cancelAfterAssignment(fixture, 2);
  const submitted: string[] = [];
  const submitText = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
    submitted.push(text);
    if (text === "continue") {
      fixture.controller.abort();
      return;
    }
    if (text.startsWith("Correct the implementation handoff:")) {
      const assignment = promptAssignment(text);
      await publish(assignment.path, committed(51));
      return;
    }
    await submitText(tab, text);
    if (text.startsWith("Implementation assignment\n")) {
      const invocation = promptAssignment(text) as { path: string };
      await publish(invocation.path, {});
    }
  };
  fixture.dependencies.clock.sleep = async (ms) => {
    assert.equal(ms === 10_000 || ms === 1000 || ms === 30_000, true);
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const before = await implementationProgress(fixture.directory, 51);
  assert.equal(before.superseded.length, 1);
  assert.equal(before.pendingPrompt, undefined);
  assert.equal(before.budget!.correction, 1);
  assert.match(
    before.uncertainSubmission!.text,
    /^Correct the implementation handoff:/u,
  );
  assert.equal(
    before.uncertainSubmission!.handoffPath,
    before.invocation!.path,
  );
  const resumedAt = submitted.length;
  fixture.dependencies.signal = new AbortController().signal;
  let decisions = 0;
  const pause = fixture.dependencies.operator.pause.bind(
    fixture.dependencies.operator,
  );
  fixture.dependencies.operator.pause = async (message) => {
    if (decisions) return pause(message);
    assert.match(message, /delivery is uncertain/u);
    assert.equal(submitted.length, resumedAt);
    decisions++;
    return "r";
  };
  const result = await fixture.run();
  assert.equal(decisions, 1);
  assert.equal(result.summary.outcome, "incomplete", JSON.stringify(result));
  const resumed = submitted.slice(resumedAt);
  assert.equal(resumed[0], 'any-cli --resume "native-51"');
  assert.match(resumed[1]!, /^Correct the implementation handoff:/u);
  assert.equal(resumed.length, 2);
  assert.equal(resumed[1], before.uncertainSubmission!.text);
  assert.ok(resumed[1].includes(JSON.stringify(before.invocation!.path)));
  assert.deepEqual(fixture.dispatched, [51]);
  const after = await implementationProgress(fixture.directory, 51);
  assert.equal(after.phase, "implementation_completed");
  assert.equal(after.execution_id, before.execution_id);
  assert.equal(after.ownership_id, before.ownership_id);
  assert.deepEqual(after.invocation, before.invocation);
  assert.deepEqual(after.roles, before.roles);
  assert.equal(after.pr_body, committed(51).pr_body);
  assert.deepEqual(after.superseded, before.superseded);
  assert.equal(after.pendingPrompt, undefined);
  assert.equal(after.uncertainSubmission, undefined);
  assert.equal(after.budget!.correction, 1);
});

await test("restart checks current eligibility before dispatching a retained unsent assignment", async (t) => {
  const ticket = child(51);
  const fixture = await parentRun(t, [ticket]);
  cancelAfterAssignment(fixture);
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const before = await implementationProgress(fixture.directory, 51);
  assert.match(before.pendingPrompt!, /^Implementation assignment\n/u);
  assert.deepEqual(fixture.dispatched, []);
  fixture.dependencies.signal = new AbortController().signal;
  ticket.labels = ["sandcastle:reserved"];
  assert.equal((await fixture.run()).summary.outcome, "incomplete");
  assert.deepEqual(fixture.dispatched, []);
  assert.equal(
    (await implementationProgress(fixture.directory, 51)).pendingPrompt,
    before.pendingPrompt,
  );
  ticket.labels.push("ready-for-agent");
  assert.equal((await fixture.run()).summary.outcome, "incomplete");
  assert.deepEqual(fixture.dispatched, [51]);
  assert.deepEqual(
    (await implementationProgress(fixture.directory, 51)).invocation,
    before.invocation,
  );
});

await test("valid output at a pending assignment completes without reopening its conversation", async (t) => {
  const ticket = child(51);
  const fixture = await parentDeliveryRun(t, [ticket]);
  cancelAfterAssignment(fixture);
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  fixture.dependencies.signal = new AbortController().signal;
  const before = await implementationProgress(fixture.directory, 51);
  await publish(before.invocation!.path, {
    outcome: "no_change",
    pr_title: "docs: maintain documentation",
    pr_body: "Maintain documentation.",
    summary: "No changes needed.",
    commits: [],
    findings_file: null,
  });
  fixture.dependencies.tracker.commentTicket = async () => {
    /* Scripted successful comment. */
  };
  fixture.dependencies.terminalPlugin.createTab = async () => {
    assert.fail("valid retained output does not need another prompt");
  };
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  const after = await implementationProgress(fixture.directory, 51);
  assert.equal(after.phase, "implementation_completed");
  assert.equal(after.pendingPrompt, undefined);
  assert.deepEqual(after.invocation, before.invocation);
  assert.deepEqual(fixture.dispatched, []);
});

await test("a transport attempt is not replayed as a known unsent assignment after interruption", async (t) => {
  const fixture = await parentDeliveryRun(t, [child(51)]);
  fixture.dependencies.tracker.commentTicket = async () => {
    /* Scripted successful comment. */
  };
  const submitted: string[] = [];
  const submitText = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
    submitted.push(text);
    if (text.startsWith("Implementation assignment\n")) {
      assert.equal(
        (await implementationProgress(fixture.directory, 51)).pendingPrompt,
        undefined,
      );
      throw new Error("transport acknowledgement lost");
    }
    assert.notEqual(
      text,
      "continue",
      "uncertainty cannot be bypassed by automatic continuation",
    );
    await submitText(tab, text);
  };
  fixture.dependencies.operator.pause = async () => "q";
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const before = await implementationProgress(fixture.directory, 51);
  assert.equal(before.pendingPrompt, undefined);
  const resumedAt = submitted.length;
  fixture.dependencies.signal = new AbortController().signal;
  fixture.dependencies.operator.pause = async () => {
    await publish(before.invocation!.path, {
      outcome: "no_change",
      pr_title: "docs: maintain documentation",
      pr_body: "Maintain documentation.",
      summary: "No changes needed.",
      commits: [],
      findings_file: null,
    });
    return "c";
  };
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.deepEqual(submitted.slice(resumedAt), []);
  assert.deepEqual(
    (await implementationProgress(fixture.directory, 51)).invocation,
    before.invocation,
  );
});

await test("malformed pending prompt evidence fails recovery before another Agent submission", async (t) => {
  const ticket = child(51);
  const fixture = await parentRun(t, [ticket]);
  cancelAfterAssignment(fixture);
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const before = await implementationProgress(fixture.directory, 51);
  const recovery = path.join(fixture.directory, "recovery");
  const [file] = (await readdir(recovery)).filter((file) =>
    file.endsWith("-51.json"),
  );
  await writeFile(
    path.join(recovery, file!),
    JSON.stringify({ ...before, pendingPrompt: 17 }),
  );
  fixture.dependencies.signal = new AbortController().signal;
  fixture.dependencies.terminalPlugin.createTab = async () => {
    assert.fail("invalid checkpoint cannot authorize a submission");
  };
  fixture.dependencies.operator.pause = async (message) => {
    assert.equal(
      message,
      "Enter to restart the entire Issue #51, or q to exit Runner.",
    );
    return "q";
  };
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled");
  assert.ok(fixture.dependencies.messages.includes("unable to recover"));
  assert.deepEqual(fixture.dispatched, []);
});
