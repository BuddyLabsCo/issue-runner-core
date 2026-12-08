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
import {
  observeNotifications,
  sessionClosures,
} from "../support/scripted-adapter.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

await test("each successful Issue List Batch completes its maintenance before the next discovery and final notification", async (t) => {
  const tickets = [51, 52].map((number) =>
    child(number, { labels: ["ready-for-agent", "Docs"] }),
  );
  const fixture = await batchDocumentationRun(t, tickets, {
    ...batchDocumentationConfig,
    issueList: [52, 51],
    maxBatchSize: 1,
  });
  const notifications = observeNotifications(fixture.dependencies);
  const tracker = fixture.dependencies.tracker;
  const getTicket = tracker.getTicket.bind(tracker);
  tracker.getTicket = async (repository, number) => {
    if (number === 52 && tickets[0]!.state === "closed")
      assert.equal(fixture.maintenance[0]?.stateReason, "completed");
    return getTicket(repository, number);
  };

  const result = await fixture.run(["--issue"]);

  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(result.exitCode, 0);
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
  assert.equal(fixture.cleanup.length, 4);
  assert.deepEqual(
    notifications.map(
      ({ notification }) =>
        notification.type === "process" &&
        (notification.event === "batch_completed"
          ? notification.completedIssues
          : notification.event),
    ),
    [[51], [100], [52], [101], "run_completed"],
  );
  assert.ok(
    notifications
      .slice(1)
      .every(
        ({ status }) =>
          status?.issues.find(({ issue }) => issue.issueNumber === 51)
            ?.outcome === "completed",
      ),
  );
});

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

for (const { failed, selector } of [
  { failed: false, selector: "parent" },
  { failed: true, selector: "parent" },
  { failed: false, selector: "issue" },
  { failed: true, selector: "issue" },
]) {
  await test(`${selector} delivery trigger survives a matching rerun of ${failed ? "a failed" : "an incomplete"} Batch`, async (t) => {
    const tickets = [
      child(51, { labels: ["ready-for-agent", "Docs"] }),
      child(52),
      child(53),
    ];
    const fixture = await batchDocumentationRun(t, tickets, {
      ...batchDocumentationConfig,
      issueList: selector === "issue" ? [51, 52, 53] : [],
      maxBatchSize: 2,
      operationRetry: 0,
    });
    const { codeHost, terminalPlugin, operator, adapter } =
      fixture.dependencies;
    const notifications = observeNotifications(fixture.dependencies);
    const closeSession = sessionClosures(adapter);
    const submit = terminalPlugin.onInput.bind(terminalPlugin);
    const checks = codeHost.checksFor.bind(codeHost);
    let interrupted = true;
    terminalPlugin.onInput = async (tab, text, chord) => {
      await submit(tab, text, chord);
      if (
        interrupted &&
        failed &&
        text.startsWith("Implementation assignment\n") &&
        promptAssignment(text).ticket === 52
      )
        closeSession(tab);
    };
    codeHost.checksFor = async (repository, number) => {
      const pr = (await codeHost.listPullRequests()).find(
        (pr) => pr.number === number,
      )!;
      if (interrupted && !failed && pr.branch.endsWith("/ticket-52"))
        throw new Error("Issue checks unavailable");
      return checks(repository, number);
    };
    operator.pause = async (message) => {
      assert.match(message, /Issue checks unavailable/u);
      return interrupted ? "s" : "";
    };

    const scope = selector === "issue" ? ["--issue"] : ["--parent", "48"];
    const first = await fixture.run(scope);

    assert.equal(first.summary.outcome, failed ? "failed" : "incomplete");
    assert.equal(first.exitCode, 1);
    const delivered = await implementationProgress(fixture.directory, 51);
    const retained = await implementationProgress(fixture.directory, 52);
    assert.equal(delivered.publication?.phase, "delivered");
    assert.ok(delivered.publication?.deliveryLabels?.includes("Docs"));
    assert.ok(existsSync(retained.worktree));
    assert.equal(retained.cleanup, undefined);
    const deliveredPR = delivered.publication.pullRequest!.number;
    assert.deepEqual(fixture.requests, [deliveredPR]);
    assert.equal(tickets[0]!.stateReason, "completed");
    assert.equal(tickets[1]!.state, "open");
    assert.equal(tickets[2]!.state, "open");
    assert.deepEqual(tickets[2]!.assignees, []);
    assert.ok(!fixture.writes.some((write) => write.endsWith(":53")));
    assert.equal(fixture.parent.state, "open");
    assert.equal(fixture.maintenance.length, 0);
    assert.ok(
      !notifications.some(
        ({ notification }) =>
          notification.type === "process" &&
          notification.event === "batch_completed",
      ),
    );
    const recovery = path.join(fixture.directory, "recovery");
    const batchFile = path.join(
      recovery,
      (await readdir(recovery)).find((file) => file.endsWith("-batch.json"))!,
    );
    const pending = JSON.parse(
      await readFile(batchFile, "utf8"),
    ) as BatchProgress;
    assert.deepEqual(pending.tickets, [51, 52]);
    assert.equal(pending.completed, undefined);
    assert.equal(pending.documentation, undefined);

    // The confirmed delivery labels, not mutable tracker labels, trigger maintenance.
    tickets[0]!.labels = tickets[0]!.labels!.filter(
      (label) => label !== "Docs",
    );
    interrupted = false;
    const resumed = await fixture.run(scope);

    assert.equal(resumed.summary.outcome, "succeeded", JSON.stringify(resumed));
    assert.equal(resumed.exitCode, 0);
    const prs = await codeHost.listPullRequests();
    assert.equal(prs.length, 3);
    assert.ok(prs.every((pr) => pr.state === "merged"));
    assert.equal(fixture.requests.length, 3);
    assert.equal(
      fixture.requests.filter((number) => number === deliveredPR).length,
      1,
    );
    assert.equal(
      fixture.dispatched.filter((number) => number === 51).length,
      1,
    );
    assert.equal(
      (await implementationProgress(fixture.directory, 51)).execution_id,
      delivered.execution_id,
    );
    assert.equal(
      (await implementationProgress(fixture.directory, 52)).execution_id,
      retained.execution_id,
    );
    assert.equal(fixture.maintenance.length, 1);
    assert.equal(fixture.maintenance[0]!.stateReason, "completed");
    assert.equal(
      fixture.parent.stateReason,
      selector === "parent" ? "completed" : null,
    );
    assert.ok(tickets.every((ticket) => ticket.stateReason === "completed"));
    assert.deepEqual(fixture.events, [
      "implement",
      "implement",
      "close:51",
      "close:52",
      "maintenance:100",
      "document",
      "close:100",
      "implement",
      "close:53",
      ...(selector === "parent" ? ["close:48"] : []),
    ]);
  });
}
