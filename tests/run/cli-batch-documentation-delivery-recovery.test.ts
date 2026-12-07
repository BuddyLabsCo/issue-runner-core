/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type {
  BatchProgress,
  ImplementationProgress,
} from "../../src/recovery.ts";
import {
  batchDocumentationConfig,
  batchDocumentationRun,
} from "../support/batch-documentation-run.ts";
import {
  implementationProgress,
  publish,
} from "../support/implementation-run.ts";
import { child } from "../support/parent-run.ts";

await test("Issue List recovery continues after delivery persisted before its maintenance association", async (t) => {
  const tickets = [51, 52].map((number) =>
    child(number, { labels: ["ready-for-agent", "Docs"] }),
  );
  const fixture = await batchDocumentationRun(t, tickets, {
    ...batchDocumentationConfig,
    issueList: [51, 52],
    maxBatchSize: 1,
  });
  const recovery = path.join(fixture.directory, "recovery");
  const now = fixture.dependencies.clock.now.bind(fixture.dependencies.clock);
  fixture.dependencies.clock.now = () => {
    const file = existsSync(recovery)
      ? readdirSync(recovery).find((file) => file.endsWith("-51.json"))
      : undefined;
    if (file) {
      const progress = JSON.parse(
        readFileSync(path.join(recovery, file), "utf8"),
      ) as ImplementationProgress;
      if (progress.publication?.phase === "delivered")
        fixture.controller.abort();
    }
    return now();
  };

  assert.equal((await fixture.run(["--issue"])).summary.outcome, "cancelled");
  assert.equal(
    (await implementationProgress(fixture.directory, 51)).publication?.phase,
    "delivered",
  );
  const batchFile = readdirSync(recovery).find((file) =>
    file.endsWith("-batch.json"),
  )!;
  const batch = JSON.parse(
    readFileSync(path.join(recovery, batchFile), "utf8"),
  ) as BatchProgress;
  assert.equal(batch.documentation, undefined);
  assert.equal(fixture.maintenance.length, 0);
  assert.equal(tickets[1]!.state, "open");
  fixture.dependencies.clock.now = now;
  fixture.dependencies.signal = new AbortController().signal;

  const result = await fixture.run(["--issue"]);

  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.ok(tickets.every((ticket) => ticket.stateReason === "completed"));
  assert.deepEqual(fixture.dispatched, [51, 52]);
  assert.equal(fixture.maintenance.length, 2);
  assert.deepEqual(fixture.events, [
    "implement",
    "close:51",
    "maintenance:100",
    "document",
    "close:100",
    "implement",
    "close:52",
    "maintenance:101",
    "document",
    "close:101",
  ]);
});

await test("committed automatic documentation preserves its PR and context after completed Batch recovery", async (t) => {
  const fixture = await batchDocumentationRun(t, [
    child(51, { labels: ["ready-for-agent", "Docs"] }),
  ]);
  fixture.state.onDocument = (_file, commit) => commit();
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  const progress = await implementationProgress(fixture.directory, 100);
  assert.equal(progress.publication?.phase, "delivered");
  assert.equal(progress.roles.review, undefined);
  assert.equal(
    (await fixture.dependencies.codeHost.listPullRequests()).length,
    2,
  );
  assert.equal(fixture.cleanup.length, 2);

  const recovery = path.join(fixture.directory, "recovery");
  const batchFile = path.join(
    recovery,
    (await readdir(recovery)).find((file) => file.endsWith("-batch.json"))!,
  );
  const batch = JSON.parse(await readFile(batchFile, "utf8")) as BatchProgress;
  await publish(batchFile, { ...batch, completed: undefined });
  const events = [...fixture.events];
  let readStatus!: () => import("../../src/adapter.ts").RunStatus;
  Object.assign(fixture.dependencies, {
    async registerRun(read: typeof readStatus) {
      readStatus = read;
      return () => Promise.resolve();
    },
  });
  const resumed = await fixture.run();
  assert.equal(resumed.summary.outcome, "succeeded");
  assert.deepEqual(
    readStatus().issues.find(({ issue }) => issue.issueNumber === 100),
    {
      issue: {
        issueNumber: 100,
        executionId: progress.execution_id,
        worktree: progress.worktree,
        stage: "documentation",
        assignmentId: progress.assignmentId,
        nativeSessionReference: "native-100",
      },
      kind: "maintenance",
      phase: "completed",
      outcome: "completed",
      detail: "Completed Maintenance Ticket 100",
      pullRequest: {
        number: 82,
        url: "https://github.com/owner/repo/pull/82",
        title: progress.pr_title,
      },
    },
  );
  assert.deepEqual(fixture.events, events);
  assert.equal(fixture.cleanup.length, 2);
  assert.equal(
    (await fixture.dependencies.codeHost.listPullRequests()).length,
    2,
  );

  // Historical context is optional only when it cannot be validated; never replay completed delivery.
  const executionFile = path.join(
    recovery,
    (await readdir(recovery)).find((file) =>
      file.endsWith("-document-100.json"),
    )!,
  );
  await publish(executionFile, { ...progress, branch: "unrelated-branch" });
  await publish(batchFile, { ...batch, completed: undefined });
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.deepEqual(
    readStatus().issues.find(({ issue }) => issue.issueNumber === 100),
    {
      issue: { issueNumber: 100 },
      kind: "maintenance",
      phase: "completed",
      outcome: "completed",
    },
  );
  assert.ok(
    fixture.dependencies.messages.some((message) =>
      message.includes("execution context unavailable"),
    ),
  );
  assert.deepEqual(fixture.events, events);
  assert.equal(fixture.cleanup.length, 2);
});
