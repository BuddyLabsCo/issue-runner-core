/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { ciRepairRun } from "../support/ci-repair-run.ts";
import { conflictRepairRun } from "../support/conflict-repair-run.ts";

for (const kind of ["ci", "conflict"] as const) {
  await test(`interrupted ${kind} repair reconciles its published Probe before resuming`, async (t) => {
    const fixture = await (kind === "ci" ? ciRepairRun : conflictRepairRun)(t);
    const submit = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text, chord) => {
      await submit(tab, text, chord);
      if (
        text.startsWith("Session Probe\n") &&
        text.includes(`-${kind}_repair-probe-`)
      )
        fixture.controller.abort();
    };
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const before = await fixture.snapshot();
    const key = kind === "ci" ? "ciRepair" : "conflictRepair";
    const pending = before.publication![key]!.attempts[0]!;
    assert.ok(pending.probe);
    assert.equal(pending.sessionid, undefined);
    fixture.dependencies.signal = new AbortController().signal;
    fixture.dependencies.terminalPlugin.onInput = submit;
    const result = await fixture.run();
    assert.equal(
      result.summary.outcome,
      kind === "ci" ? "incomplete" : "succeeded",
      JSON.stringify(result),
    );
    assert.equal(fixture.repairs.probes.length, 1);
    assert.equal(fixture.repairs.tasks.length, 1);
    assert.equal(fixture.publicationState.creations, 1);
    const recovered = await fixture.snapshot();
    assert.equal(recovered.execution_id, before.execution_id);
    assert.equal(
      recovered.publication![key]!.attempts[0]!.attempt_id,
      pending.attempt_id,
    );
    assert.equal(
      recovered.publication![key]!.attempts[0]!.sessionid,
      `${kind}-session-1`,
    );
    assert.ok(
      fixture.state.submissions.some(({ text }) =>
        text.includes(`${kind}-session-1`),
      ),
    );
  });

  for (const probe of ["missing", "invalid", "directory"] as const) {
    await test(`${probe} interrupted ${kind} repair identity offers whole-Issue restart or exit`, async (t) => {
      const fixture = await (kind === "ci" ? ciRepairRun : conflictRepairRun)(
        t,
      );
      const submit = fixture.dependencies.terminalPlugin.onInput.bind(
        fixture.dependencies.terminalPlugin,
      );
      fixture.dependencies.terminalPlugin.onInput = async (
        tab,
        text,
        chord,
      ) => {
        await submit(tab, text, chord);
        if (
          text.startsWith("Session Probe\n") &&
          text.includes(`-${kind}_repair-probe-`)
        )
          fixture.controller.abort();
      };
      assert.equal((await fixture.run()).summary.outcome, "cancelled");
      const before = await fixture.snapshot();
      const key = kind === "ci" ? "ciRepair" : "conflictRepair";
      const pending = before.publication![key]!.attempts[0]!;
      if (probe === "missing") await rm(pending.probe!.path);
      else if (probe === "directory") {
        await rm(pending.probe!.path);
        await mkdir(pending.probe!.path);
      } else await writeFile(pending.probe!.path, "{}");
      fixture.dependencies.signal = new AbortController().signal;
      fixture.dependencies.terminalPlugin.onInput = submit;
      fixture.dependencies.operator.pause = async (message) => {
        assert.equal(
          message,
          "Enter to restart the entire Issue #50, or q to exit Runner.",
        );
        return "q";
      };
      const submissions = fixture.state.submissions.length;
      const result = await fixture.run();
      assert.equal(result.summary.outcome, "cancelled");
      assert.ok(fixture.dependencies.messages.includes("unable to recover"));
      const name = kind === "ci" ? "CI" : "Conflict";
      assert.ok(
        fixture.dependencies.messages.includes(
          probe === "missing"
            ? `unable to recover: missing native ${name} repair identity`
            : `unable to recover: invalid native ${name} repair Probe`,
        ),
      );
      assert.equal(fixture.state.submissions.length, submissions);
      assert.equal(fixture.repairs.tasks.length, 0);
      assert.equal(fixture.publicationState.pushes, 1);
      await access(pending.worktree);
      await access(before.worktree);
      await access(before.probe!.path);
      if (probe === "directory")
        assert.deepEqual(await fixture.snapshot(), before);
    });
  }
}
