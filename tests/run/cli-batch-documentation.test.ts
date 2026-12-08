/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import { promptAssignment } from "../support/prompt-assignment.ts";
import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { BatchProgress, MaintenanceProgress } from "../../src/recovery.ts";
import type { CodeHost } from "../../src/run/contracts.ts";
import { child } from "../support/parent-run.ts";
import {
  batchDocumentationConfig,
  batchDocumentationRun,
  documentationNoChange,
} from "../support/batch-documentation-run.ts";
import {
  implementationProgress,
  publish,
} from "../support/implementation-run.ts";

await test("one documentation occurrence follows each matching successful Batch before later work or parent closure", async (t) => {
  const children = [51, 52, 53, 54, 55].map((number) => child(number));
  const fixture = await batchDocumentationRun(t, children);
  let fetches = 0;
  fixture.dependencies.gitWorkspace.fetchTargetBranch = async () => {
    fetches++;
    return String(fetches).repeat(40);
  };
  const close = fixture.dependencies.tracker.closeTicket.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.closeTicket = async (repository, number) => {
    await close(repository, number);
    if ([51, 52, 54].includes(number))
      children.find((ticket) => ticket.number === number)!.labels!.push("Docs");
  };

  const result = await fixture.run();

  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(fixture.maintenance.length, 2);
  assert.deepEqual(
    fixture.events.map((event) =>
      /^close:5\d$/u.test(event) ? "close:issue" : event,
    ),
    [
      "implement",
      "implement",
      "implement",
      "close:issue",
      "close:issue",
      "close:issue",
      "maintenance:100",
      "document",
      "close:100",
      "implement",
      "implement",
      "close:issue",
      "close:issue",
      "maintenance:101",
      "document",
      "close:101",
      "close:48",
    ],
  );
  assert.equal(fixture.cleanup.length, 7);
  assert.equal(
    fetches,
    4,
    "each business Batch and documentation occurrence fetches its own base",
  );
  assert.equal(
    (await fixture.dependencies.codeHost.listPullRequests()).length,
    5,
  );
});

await test("near-match delivery labels never trigger documentation", async (t) => {
  const fixture = await batchDocumentationRun(t, [
    child(51, {
      labels: ["ready-for-agent", "docs", "DOCS", "Docs-extra", " Docs "],
    }),
  ]);
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.equal(fixture.maintenance.length, 0);
});

await test("removing the trigger before confirmed delivery prevents maintenance", async (t) => {
  const ticket = child(51, { labels: ["ready-for-agent", "Docs"] });
  const fixture = await batchDocumentationRun(t, [ticket]);
  const close = fixture.dependencies.tracker.closeTicket.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.closeTicket = async (repository, number) => {
    ticket.labels = ["ready-for-agent", "sandcastle:reserved"];
    await close(repository, number);
  };
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.equal(fixture.maintenance.length, 0);
});

for (const scope of [["--issue", "51"], ["--issue"]]) {
  await test(`${scope.join(" ")} triggers documentation for its successful Batch`, async (t) => {
    const fixture = await batchDocumentationRun(
      t,
      [child(51, { labels: ["ready-for-agent", "Docs"] })],
      {
        ...batchDocumentationConfig,
        issueList: scope.length === 1 ? [51] : [99],
      },
    );
    assert.equal((await fixture.run(scope)).summary.outcome, "succeeded");
    assert.equal(fixture.maintenance.length, 1);
    assert.equal(fixture.parent.state, "open");
  });
}

await test("a numbered --issue with documentation enabled uses only its IssueStart viewer", async (t) => {
  const fixture = await batchDocumentationRun(
    t,
    [child(51, { labels: ["ready-for-agent", "Docs"] })],
    { ...batchDocumentationConfig, issueList: [51] },
  );
  fixture.dependencies.tracker.readViewer = async () =>
    assert.fail("numbered --issue must not request the viewer separately");

  assert.equal(
    (await fixture.run(["--issue", "51"])).summary.outcome,
    "succeeded",
  );
  assert.equal(fixture.maintenance.length, 1);
});

await test("unmerged work never triggers documentation", async (t) => {
  const ticket = child(51, { labels: ["ready-for-agent", "Docs"] });
  const fixture = await batchDocumentationRun(t, [ticket]);
  const result = await fixture.run(["--issue", "51", "--no-auto-merge"]);
  assert.equal(result.summary.outcome, "incomplete", JSON.stringify(result));
  assert.equal(fixture.maintenance.length, 0);
});

for (const stateReason of ["not_planned", "completed"] as const) {
  await test(`numbered Issue recovery retains unmerged work when externally ${stateReason} without triggering maintenance`, async (t) => {
    const ticket = child(51, { labels: ["ready-for-agent", "Docs"] });
    const fixture = await batchDocumentationRun(t, [ticket]);
    const flags = ["--issue", "51", "--no-auto-merge"];
    assert.equal((await fixture.run(flags)).summary.outcome, "incomplete");
    ticket.state = "closed";
    ticket.stateReason = stateReason;

    const result = await fixture.run(flags);

    assert.equal(
      result.summary.outcome,
      stateReason === "completed" ? "incomplete" : "no_work",
      JSON.stringify(result),
    );
    assert.equal(result.exitCode, stateReason === "completed" ? 1 : 0);
    assert.deepEqual(fixture.requests, []);
    assert.deepEqual(fixture.dispatched, [51]);
    assert.equal(fixture.maintenance.length, 0);
    assert.deepEqual(fixture.cleanup, []);
  });
}

await test("work cancelled after merge never triggers documentation", async (t) => {
  const ticket = child(51, { labels: ["ready-for-agent", "Docs"] });
  const fixture = await batchDocumentationRun(t, [ticket]);
  const close = fixture.dependencies.tracker.closeTicket.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.closeTicket = async (repository, number) => {
    await close(repository, number);
    if (number === 51) ticket.stateReason = "not_planned";
  };
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.equal(fixture.merged.size, 1);
  assert.equal(fixture.maintenance.length, 0);
});

await test("ordinary implementation no_change delivers and triggers documentation", async (t) => {
  const fixture = await batchDocumentationRun(t, [
    child(51, { labels: ["ready-for-agent", "Docs"] }),
  ]);
  fixture.dependencies.tracker.commentTicket = async () => {
    /* Scripted successful comment. */
  };
  const submit = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
    if (text.startsWith("Implementation assignment\n")) {
      const assignment = promptAssignment(text) as { path: string };
      await publish(assignment.path, documentationNoChange);
    } else await submit(tab, text);
  };
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.equal(fixture.merged.size, 0);
  assert.equal(fixture.maintenance.length, 1);
});

await test("a command version upgrade recovers pending documentation before parent discovery with its saved Batch association", async (t) => {
  const ticket = child(51, { labels: ["ready-for-agent", "Docs"] });
  const fixture = await batchDocumentationRun(t, [ticket]);
  fixture.state.onDocument = async () => {
    fixture.controller.abort();
  };
  const first = await fixture.run();
  assert.equal(first.summary.outcome, "cancelled");
  assert.ok(first.summary.runId);
  const before = await implementationProgress(fixture.directory, 100);
  ticket.labels = ["ready-for-agent"];
  const recovery = path.join(fixture.directory, "recovery");
  const files = await readdir(recovery);
  const batchFile = path.join(
    recovery,
    files.find((file) => file.endsWith("-batch.json"))!,
  );
  const batch = JSON.parse(await readFile(batchFile, "utf8")) as BatchProgress;
  const occurrenceFile = path.join(
    recovery,
    files.find((file) => file.endsWith(`-batch-${batch.documentation}.json`))!,
  );
  const occurrence = JSON.parse(
    await readFile(occurrenceFile, "utf8"),
  ) as MaintenanceProgress;
  assert.equal(occurrence.batch, batch.documentation);
  assert.equal(batch.checkpoint_version, 2);
  assert.notEqual(batch.ownership_id, first.summary.runId);
  assert.deepEqual(batch.tickets, [51]);
  const implementation = await implementationProgress(fixture.directory, 51);
  for (const progress of [implementation, before, occurrence]) {
    assert.equal(progress.checkpoint_version, 2);
    assert.equal(progress.input_hash, batch.input_hash);
    assert.equal(progress.ownership_id, batch.ownership_id);
    assert.deepEqual(progress.run_arguments, batch.run_arguments);
  }
  assert.equal(batch.completed, undefined);
  const getTicket = fixture.dependencies.tracker.getTicket.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.getTicket = async (...args) => {
    if (args[1] === 51)
      assert.equal(
        fixture.maintenance[0]!.state,
        "closed",
        "maintenance blocks business-Issue reads after restart",
      );
    return getTicket(...args);
  };
  let discovery = 0;
  const parent = fixture.dependencies.tracker.getParent.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.getParent = async (...args) => {
    assert.equal(
      fixture.maintenance[0]!.state,
      "closed",
      "maintenance blocks even parent reads after restart",
    );
    discovery++;
    return parent(...args);
  };
  const submit = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  const resumed: string[] = [];
  fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
    resumed.push(text);
    await submit(tab, text);
    if (text === "continue")
      await publish(before.invocation!.path, documentationNoChange);
  };
  fixture.dependencies.signal = new AbortController().signal;

  fixture.dependencies.commandVersion = "3.0.0";
  const result = await fixture.run();

  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.ok(result.summary.runId);
  assert.notEqual(result.summary.runId, first.summary.runId);
  for (const invocation of [first, result]) {
    const events = (await readFile(invocation.logPath!, "utf8"))
      .trim()
      .split("\n");
    assert.ok(events.length > 1);
    for (const event of events)
      assert.equal(
        (JSON.parse(event) as { runId: string }).runId,
        invocation.summary.runId,
      );
  }
  assert.equal(
    (await fixture.dependencies.codeHost.listPullRequests()).length,
    1,
  );
  assert.equal(fixture.merged.size, 1);
  assert.deepEqual(JSON.parse(await readFile(batchFile, "utf8")), {
    ...batch,
    completed: true,
  });
  assert.deepEqual(JSON.parse(await readFile(occurrenceFile, "utf8")), {
    ...occurrence,
    phase: "completed",
  });
  const current = await implementationProgress(fixture.directory, 100);
  assert.equal(current.ownership_id, before.ownership_id);
  assert.equal(current.worktree, before.worktree);
  assert.equal(current.branch, before.branch);
  assert.deepEqual(current.invocation, before.invocation);
  assert.deepEqual(current.roles, before.roles);
  assert.deepEqual(resumed, ['any-cli --resume "native-100"', "continue"]);
  assert.equal(fixture.maintenance.length, 1);
  assert.equal(fixture.cleanup.length, 2);
  assert.equal(
    fixture.events.filter((event) => event === "document").length,
    1,
  );
  assert.ok(discovery > 0);
  assert.equal(fixture.parent.state, "closed");
  assert.equal(
    (await implementationProgress(fixture.directory, 100)).execution_id,
    before.execution_id,
  );
  await assert.rejects(access(before.invocation!.path), { code: "ENOENT" });
  // Crash after maintenance completion was recorded but before the Batch completion.
  await publish(batchFile, { ...batch, completed: undefined });
  let readStatus!: () => import("../../src/adapter.ts").RunStatus;
  Object.assign(fixture.dependencies, {
    async registerRun(read: typeof readStatus) {
      readStatus = read;
      return () => Promise.resolve();
    },
  });
  assert.equal((await fixture.run()).summary.outcome, "succeeded");
  assert.deepEqual(
    readStatus().issues.find(({ issue }) => issue.issueNumber === 100),
    {
      issue: {
        issueNumber: 100,
        executionId: current.execution_id,
        worktree: current.worktree,
        stage: "documentation",
        assignmentId: current.assignmentId,
        nativeSessionReference: "native-100",
      },
      kind: "maintenance",
      phase: "completed",
      outcome: "no_change",
      detail: "Completed Maintenance Ticket 100",
    },
  );
  assert.equal(fixture.maintenance.length, 1);
});

for (const change of ["command name", "command rename"] as const) {
  await test(`changed ${change} recovers pending documentation with its Batch association`, async (t) => {
    const fixture = await batchDocumentationRun(t, [
      child(51, { labels: ["ready-for-agent", "Docs"] }),
    ]);
    fixture.state.onDocument = async () => {
      fixture.controller.abort();
    };
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const original = await implementationProgress(fixture.directory, 100);
    fixture.dependencies.commandName =
      change === "command name" ? "another-terminal" : "generic-terminal-next";
    fixture.dependencies.signal = new AbortController().signal;
    const submit = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
      await submit(tab, text);
      if (text === "continue")
        await publish(original.invocation!.path, documentationNoChange);
    };

    const result = await fixture.run();

    assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
    assert.equal(fixture.maintenance.length, 1);
    assert.equal(fixture.maintenance[0]!.stateReason, "completed");
    assert.equal(
      (await implementationProgress(fixture.directory, 100)).execution_id,
      original.execution_id,
    );
  });
}

for (const issueList of [[51], [51, 52, 53, 54]]) {
  await test(`Issue List recovery completes maintenance and all ${issueList.length} configured Issues`, async (t) => {
    const tickets = issueList.map((number) =>
      child(number, { labels: ["ready-for-agent", "Docs"] }),
    );
    const fixture = await batchDocumentationRun(t, tickets, {
      ...batchDocumentationConfig,
      issueList,
    });
    fixture.state.onDocument = async () => {
      fixture.controller.abort();
    };
    assert.equal((await fixture.run(["--issue"])).summary.outcome, "cancelled");
    if (tickets.length > 3) assert.equal(tickets[3]!.state, "open");
    const before = await implementationProgress(fixture.directory, 100);
    await publish(before.invocation!.path, documentationNoChange);
    fixture.dependencies.signal = new AbortController().signal;
    fixture.state.onDocument = (file) => publish(file, documentationNoChange);

    const result = await fixture.run(["--issue"]);

    assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
    assert.ok(tickets.every((ticket) => ticket.state === "closed"));
    assert.equal(fixture.maintenance.length, issueList.length === 1 ? 1 : 2);
    if (tickets.length > 3)
      assert.ok(
        fixture.events.indexOf("close:100") <
          fixture.events.lastIndexOf("implement"),
      );
  });
}

for (const selector of ["parent", "issue"]) {
  await test(`${selector}: unsuccessful documentation blocks later Batch discovery, retaining its artifacts`, async (t) => {
    const fixture = await batchDocumentationRun(
      t,
      [child(51, { labels: ["ready-for-agent", "Docs"] }), child(52)],
      {
        ...batchDocumentationConfig,
        issueList: selector === "issue" ? [51, 52] : [],
        maxBatchSize: 1,
      },
    );
    const close = fixture.dependencies.tracker.closeTicket.bind(
      fixture.dependencies.tracker,
    );
    fixture.dependencies.tracker.closeTicket = async (repository, number) => {
      await close(repository, number);
      if (number === 100) fixture.maintenance[0]!.stateReason = "not_planned";
    };
    const list = fixture.dependencies.tracker.listChildrenPage.bind(
      fixture.dependencies.tracker,
    );
    fixture.dependencies.tracker.listChildrenPage = async (...args) => {
      assert.equal(
        fixture.maintenance.length,
        0,
        "no discovery after maintenance starts",
      );
      return list(...args);
    };
    const getTicket = fixture.dependencies.tracker.getTicket.bind(
      fixture.dependencies.tracker,
    );
    fixture.dependencies.tracker.getTicket = async (repository, number) => {
      if (number === 52)
        assert.equal(
          fixture.maintenance.length,
          0,
          "no discovery after maintenance starts",
        );
      return getTicket(repository, number);
    };
    const result = await fixture.run(
      selector === "issue" ? ["--issue"] : ["--parent", "48"],
    );
    assert.equal(result.summary.outcome, "incomplete", JSON.stringify(result));
    assert.deepEqual(fixture.dispatched, [51]);
    assert.equal(fixture.parent.state, "open");
    assert.deepEqual(fixture.writes, ["label:51", "assignee:51"]);
    assert.deepEqual(fixture.cleanup, [
      (await implementationProgress(fixture.directory, 51)).worktree,
    ]);
    const progress = await implementationProgress(fixture.directory, 100);
    await access(progress.worktree);
    await access(progress.invocation!.path);
  });
}

await test("recovery uses persisted delivery labels after a partial Batch was interrupted", async (t) => {
  const tickets = [51, 52].map((number) =>
    child(number, { labels: ["ready-for-agent", "Docs"] }),
  );
  const fixture = await batchDocumentationRun(t, tickets);
  const host: CodeHost = fixture.dependencies.codeHost;
  const merge = host.requestSquashMerge.bind(host);
  let first: number | undefined;
  host.requestSquashMerge = async (input) => {
    first ??= input.pullRequest.number;
    return input.pullRequest.number === first
      ? merge(input)
      : { outcome: "rejected", error: new Error("merge forbidden") };
  };
  fixture.dependencies.operator.pause = async () => "q";
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const delivered = tickets.find(
    (ticket) => ticket.stateReason === "completed",
  )!;
  assert.ok(delivered);
  assert.equal(fixture.maintenance.length, 0);
  for (const ticket of tickets)
    ticket.labels = ticket.labels!.filter((label) => label !== "Docs");
  host.requestSquashMerge = merge;
  fixture.dependencies.operator.pause = async (message) => {
    assert.match(message, /merge forbidden/u);
    return "";
  };
  fixture.dependencies.signal = new AbortController().signal;
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(fixture.maintenance.length, 1);
  assert.equal(fixture.maintenance[0]!.state, "closed");
  assert.deepEqual(
    (await implementationProgress(fixture.directory, delivered.number))
      .publication?.deliveryLabels,
    ["ready-for-agent", "Docs", "sandcastle:reserved"],
  );
});
