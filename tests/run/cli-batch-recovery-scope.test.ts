/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { BatchProgress } from "../../src/recovery.ts";
import { validConfig } from "../support/cli-project.ts";
import { child, parentDeliveryRun, parentRun } from "../support/parent-run.ts";
import {
  implementationProgress,
  publish,
} from "../support/implementation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";
import { documentationNoChange } from "../support/batch-documentation-run.ts";
import { updateConfig } from "../support/run-scope.ts";

await test("a recorded unfinished Batch keeps every member when maxBatchSize is lowered", async (t) => {
  const tickets = [child(51), child(52), child(53)];
  const fixture = await parentRun(t, tickets, {
    ...validConfig,
    maxBatchSize: 2,
  });
  const addLabel = fixture.dependencies.tracker.addLabel.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.addLabel = async () => {
    fixture.controller.abort();
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const recovery = path.join(fixture.directory, "recovery");
  const [file] = (await readdir(recovery)).filter((name) =>
    name.endsWith("-batch.json"),
  );
  const batchFile = path.join(recovery, file!);
  assert.deepEqual(
    (JSON.parse(await readFile(batchFile, "utf8")) as BatchProgress).tickets,
    [51, 52],
  );
  await updateConfig(fixture, (config) => ({
    ...config,
    maxBatchSize: 1,
  }));
  fixture.dependencies.tracker.addLabel = addLabel;
  fixture.dependencies.signal = new AbortController().signal;

  const result = await fixture.run();

  assert.notEqual(result.summary.outcome, "failed", result.summary.failure);
  assert.deepEqual([...fixture.dispatched].slice(0, 2).sort(), [51, 52]);
  assert.deepEqual(
    (JSON.parse(await readFile(batchFile, "utf8")) as BatchProgress).tickets,
    [51, 52],
  );
});

await test("a new Batch selection uses the current maxBatchSize", async (t) => {
  const tickets = [child(51), child(52), child(53), child(54)];
  const fixture = await parentRun(t, tickets, {
    ...validConfig,
    maxBatchSize: 2,
  });
  assert.equal((await fixture.run()).summary.outcome, "incomplete");
  const first = [...fixture.dispatched];
  const recovery = path.join(fixture.directory, "recovery");
  const batchFile = path.join(
    recovery,
    (await readdir(recovery)).find((name) => name.endsWith("-batch.json"))!,
  );
  const batch = JSON.parse(await readFile(batchFile, "utf8")) as BatchProgress;
  for (const ticket of tickets.slice(0, 2)) {
    ticket.state = "closed";
    ticket.stateReason = "completed";
  }
  await writeFile(batchFile, JSON.stringify({ ...batch, completed: true }));
  await updateConfig(fixture, (config) => ({
    ...config,
    maxBatchSize: 1,
  }));
  fixture.dependencies.signal = new AbortController().signal;

  const result = await fixture.run();

  assert.equal(result.summary.outcome, "incomplete", JSON.stringify(result));
  assert.deepEqual(first.sort(), [51, 52]);
  assert.deepEqual([...fixture.dispatched].slice(first.length), [53]);
  assert.deepEqual(
    (JSON.parse(await readFile(batchFile, "utf8")) as BatchProgress).tickets,
    [53],
  );
});

await test("a live old-format Batch checkpoint fails closed and is retained", async (t) => {
  const tickets = [child(51), child(52)];
  const fixture = await parentRun(t, tickets, {
    ...validConfig,
    maxBatchSize: 1,
  });
  const addLabel = fixture.dependencies.tracker.addLabel.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.addLabel = async () => {
    fixture.controller.abort();
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const recovery = path.join(fixture.directory, "recovery");
  const current = (await readdir(recovery)).find((name) =>
    name.endsWith("-batch.json"),
  )!;
  const saved = JSON.parse(
    await readFile(path.join(recovery, current), "utf8"),
  ) as BatchProgress;
  const batchFile = path.join(recovery, current);
  const old = JSON.stringify({
    ...saved,
    checkpoint_version: undefined,
    run_scope: undefined,
  });
  await writeFile(batchFile, old);
  fixture.dependencies.tracker.addLabel = addLabel;
  fixture.dependencies.signal = new AbortController().signal;

  const result = await fixture.run();

  assert.equal(result.summary.outcome, "failed");
  assert.match(result.summary.failure!, /invalid Batch checkpoint/u);
  assert.deepEqual(fixture.dispatched, []);
  assert.equal(await readFile(batchFile, "utf8"), old);
});

async function batchCheckpointPath(recovery: string): Promise<string> {
  return path.join(
    recovery,
    (await readdir(recovery)).find((name) => name.endsWith("-batch.json"))!,
  );
}

async function readBatchCheckpoint(recovery: string): Promise<BatchProgress> {
  return JSON.parse(
    await readFile(await batchCheckpointPath(recovery), "utf8"),
  ) as BatchProgress;
}

await test("a matching rerun continues after a completed Batch checkpoint without replaying delivery", async (t) => {
  const tickets = [child(51), child(52), child(53)];
  const fixture = await parentDeliveryRun(t, tickets, {
    ...validConfig,
    issueList: [51, 52, 53],
    maxBatchSize: 1,
  });
  const { tracker } = fixture.dependencies;
  const getTicket = tracker.getTicket.bind(tracker);
  const recovery = path.join(fixture.directory, "recovery");
  tracker.getTicket = async (repository, number) => {
    if (number === 51 && tickets[0]!.state === "closed") {
      if ((await readBatchCheckpoint(recovery)).completed)
        fixture.controller.abort();
    }
    return getTicket(repository, number);
  };

  assert.equal((await fixture.run(["--issue"])).summary.outcome, "cancelled");
  assert.deepEqual(fixture.closures, [51]);
  assert.deepEqual(fixture.dispatched, [51]);
  const original = await implementationProgress(fixture.directory, 51);
  const checkpoint = await readBatchCheckpoint(recovery);
  assert.equal(checkpoint.completed, true);
  assert.deepEqual(checkpoint.tickets, [51]);
  tracker.getTicket = getTicket;
  fixture.dependencies.signal = new AbortController().signal;

  const result = await fixture.run(["--issue"]);

  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.deepEqual(fixture.dispatched, [51, 52, 53]);
  assert.deepEqual(fixture.closures, [51, 52, 53]);
  assert.equal(fixture.requests.length, 3);
  assert.equal(fixture.writes.length, 6);
  assert.deepEqual(
    await implementationProgress(fixture.directory, 51),
    original,
  );
});

await test("an Issue List closing externally before Reservation reports no_work, including on rerun", async (t) => {
  const ticket = child(51);
  const fixture = await parentRun(t, [ticket], {
    ...validConfig,
    issueList: [51],
  });
  const tracker = fixture.dependencies.tracker;
  const start = tracker.readIssueStart.bind(tracker);
  tracker.readIssueStart = async (...args) => {
    ticket.state = "closed";
    ticket.stateReason = "not_planned";
    return start(...args);
  };

  const result = await fixture.run(["--issue"]);

  assert.equal(result.summary.outcome, "no_work");
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.tickets?.[0]?.status, "no_work");
  assert.deepEqual(fixture.dispatched, []);
  assert.deepEqual(fixture.writes, []);
  assert.equal((await fixture.run(["--issue"])).summary.outcome, "no_work");
});

for (const cancelled of [51, 52]) {
  await test(`an Issue List credits verified delivery when Issue ${cancelled} resolves without work`, async (t) => {
    const tickets = [child(51), child(52)];
    const fixture = await parentDeliveryRun(t, tickets, {
      ...validConfig,
      issueList: [51, 52],
      maxBatchSize: 1,
    });
    const tracker = fixture.dependencies.tracker;
    const start = tracker.readIssueStart.bind(tracker);
    tracker.readIssueStart = async (...args) => {
      if (args[1] === cancelled) {
        const ticket = tickets.find(({ number }) => number === cancelled)!;
        ticket.state = "closed";
        ticket.stateReason = "not_planned";
      }
      return start(...args);
    };

    const result = await fixture.run(["--issue"]);

    assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    const delivered = cancelled === 51 ? 52 : 51;
    assert.deepEqual(fixture.closures, [delivered]);
    assert.deepEqual(fixture.dispatched, [delivered]);
    assert.equal(fixture.requests.length, 1);
    assert.equal(
      result.summary.tickets?.find(({ ticket }) => ticket === cancelled)
        ?.status,
      "no_work",
    );
  });
}

for (const legacy of [false, true]) {
  await test(`${legacy ? "legacy" : "current"} recovery credits earlier verified delivery after interruption following a no-work Batch`, async (t) => {
    const tickets = [child(51), child(52)];
    const fixture = await parentDeliveryRun(t, tickets, {
      ...validConfig,
      issueList: [51, 52],
      maxBatchSize: 1,
    });
    const tracker = fixture.dependencies.tracker;
    const start = tracker.readIssueStart.bind(tracker);
    tracker.readIssueStart = async (...args) => {
      if (args[1] === 52) {
        tickets[1]!.state = "closed";
        tickets[1]!.stateReason = "not_planned";
      }
      return start(...args);
    };
    const getTicket = tracker.getTicket.bind(tracker);
    const recovery = path.join(fixture.directory, "recovery");
    tracker.getTicket = async (repository, number) => {
      if (number === 51 && tickets[1]!.state === "closed") {
        const checkpoint = await readBatchCheckpoint(recovery);
        if (checkpoint.completed && checkpoint.tickets.includes(52))
          fixture.controller.abort();
      }
      return getTicket(repository, number);
    };

    assert.equal((await fixture.run(["--issue"])).summary.outcome, "cancelled");
    assert.deepEqual(fixture.dispatched, [51]);
    assert.deepEqual(fixture.closures, [51]);
    if (legacy) {
      const checkpoint = await readBatchCheckpoint(recovery);
      delete checkpoint.deliveredWork;
      await writeFile(
        await batchCheckpointPath(recovery),
        JSON.stringify(checkpoint),
      );
    }
    tracker.getTicket = getTicket;
    fixture.dependencies.signal = new AbortController().signal;

    const result = await fixture.run(["--issue"]);

    assert.equal(result.summary.outcome, "succeeded");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(fixture.dispatched, [51]);
    assert.deepEqual(fixture.closures, [51]);
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual(fixture.writes, ["label:51", "assignee:51"]);
  });
}

for (const evidence of ["committed", "no_change", "invalid", "wrong_scope"]) {
  await test(`legacy completed Issue List Batch credits only valid retained ${evidence} delivery`, async (t) => {
    const ticket = child(51);
    const fixture = await parentDeliveryRun(t, [ticket], {
      ...validConfig,
      issueList: [51],
    });
    const { tracker, terminalPlugin } = fixture.dependencies;
    let comments = 0;
    tracker.commentTicket = async () => {
      comments++;
    };
    if (evidence === "no_change") {
      const submit = terminalPlugin.onInput.bind(terminalPlugin);
      terminalPlugin.onInput = async (tab, text, chord) => {
        if (text.startsWith("Implementation assignment\n"))
          await publish(promptAssignment(text).path, documentationNoChange);
        else await submit(tab, text, chord);
      };
    }
    const recovery = path.join(fixture.directory, "recovery");
    const getTicket = tracker.getTicket.bind(tracker);
    tracker.getTicket = async (repository, number) => {
      if (
        ticket.state === "closed" &&
        (await readBatchCheckpoint(recovery)).completed
      )
        fixture.controller.abort();
      return getTicket(repository, number);
    };

    assert.equal((await fixture.run(["--issue"])).summary.outcome, "cancelled");
    assert.deepEqual(fixture.closures, [51]);
    const checkpoint = await readBatchCheckpoint(recovery);
    assert.equal(checkpoint.completed, true);
    delete checkpoint.deliveredWork;
    await writeFile(
      await batchCheckpointPath(recovery),
      JSON.stringify(checkpoint),
    );
    const saved = await implementationProgress(fixture.directory, 51);
    const valid = evidence === "committed" || evidence === "no_change";
    if (!valid) {
      if (evidence === "invalid") saved.publication!.merge!.headSha = "invalid";
      else saved.input_hash = "unrelated-scope";
      const file = path.join(
        recovery,
        (await readdir(recovery)).find((name) => name.endsWith("-51.json"))!,
      );
      await writeFile(file, JSON.stringify(saved));
    }
    tracker.getTicket = getTicket;
    fixture.dependencies.signal = new AbortController().signal;

    const result = await fixture.run(["--issue"]);

    assert.equal(
      result.summary.outcome,
      valid ? "succeeded" : "no_work",
      JSON.stringify(result),
    );
    assert.equal(result.exitCode, 0);
    assert.deepEqual(fixture.closures, [51]);
    assert.deepEqual(fixture.dispatched, evidence === "no_change" ? [] : [51]);
    assert.equal(fixture.requests.length, evidence === "no_change" ? 0 : 1);
    assert.equal(comments, evidence === "no_change" ? 1 : 0);
    assert.deepEqual(
      await implementationProgress(fixture.directory, 51),
      saved,
    );
  });
}
