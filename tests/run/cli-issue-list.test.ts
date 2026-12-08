/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { stringify } from "yaml";
import { executeCli } from "../../src/cli.ts";
import type { Ticket } from "../../src/run/contracts.ts";
import { createProject, validConfig } from "../support/cli-project.ts";
import {
  createCliDependencies,
  testViewer,
} from "../support/cli-dependencies.ts";
import {
  child,
  parentDeliveryDependencies,
  parentRun,
} from "../support/parent-run.ts";
import { observeNotifications } from "../support/scripted-adapter.ts";
import { implementationProgress } from "../support/implementation-run.ts";

async function issueListRun(
  t: TestContext,
  tickets: Ticket[],
  issueList = tickets.map((ticket) => ticket.number),
  maxBatchSize = 3,
) {
  const fixture = await parentRun(t, tickets, {
    ...validConfig,
    issueList,
    maxBatchSize,
  });
  fixture.dependencies.tracker.getParent = async () =>
    assert.fail("an Issue List has no parent scope");
  fixture.dependencies.tracker.listChildrenPage = async () =>
    assert.fail("an Issue List does not discover children");
  return {
    ...fixture,
    run: (scope = ["--issue"]) => fixture.run(scope),
  };
}

await test("list discovery applies the operation retry policy to viewer lookup", async (t) => {
  const fixture = await issueListRun(t, [child(51), child(52)]);
  let attempts = 0;
  fixture.dependencies.tracker.readViewer = async () => {
    if (++attempts === 1) throw new Error("viewer lookup unavailable");
    return testViewer;
  };

  const result = await fixture.run();

  assert.equal(result.summary.outcome, "incomplete");
  assert.equal(attempts, 2);
  assert.deepEqual(
    [...fixture.dispatched].sort((a, b) => a - b),
    [51, 52],
  );
});

await test("an explicit Issue List delivers successive bounded Batches, refreshing eligibility and base without Parent discovery", async (t) => {
  const tickets = [51, 52, 53, 54, 55, 56].map((number) => child(number));
  const fixture = parentDeliveryDependencies(
    await issueListRun(t, tickets, [55, 52, 54, 51, 53], 2),
    tickets,
  );
  const { tracker, gitWorkspace } = fixture.dependencies;
  tracker.getParent = async () => assert.fail("no Parent scope");
  tracker.discoverParent = async () => assert.fail("no Parent discovery");
  tracker.closeParent = async () => assert.fail("no Parent closure");
  tracker.listBlockersPage = async (_repository, number) => ({
    blockers: number === 52 ? [structuredClone(tickets[0]!)] : [],
    nextPage: null,
  });
  const requested: number[] = [];
  const getTicket = tracker.getTicket.bind(tracker);
  tracker.getTicket = async (repository, number) => {
    requested.push(number);
    return getTicket(repository, number);
  };
  const bases: string[] = [];
  gitWorkspace.fetchTargetBranch = async () => {
    const base = String(bases.length + 1).repeat(40);
    bases.push(base);
    return base;
  };
  const notifications = observeNotifications(fixture.dependencies);

  const result = await fixture.run();

  assert.equal(result.summary.outcome, "succeeded", JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.deepEqual(fixture.closures.slice(0, 2).sort(), [51, 53]);
  assert.deepEqual(fixture.closures.slice(2, 4).sort(), [52, 54]);
  assert.deepEqual(fixture.closures.slice(4), [55]);
  assert.equal(fixture.requests.length, 5);
  assert.equal(fixture.merged.size, 5);
  assert.deepEqual([...fixture.dispatched].sort(), [51, 52, 53, 54, 55]);
  assert.equal(bases.length, 3);
  for (const [index, members] of [[51, 53], [52, 54], [55]].entries()) {
    for (const number of members) {
      assert.equal(
        (await implementationProgress(fixture.directory, number)).base,
        bases[index],
      );
      const ticket = tickets.find((item) => item.number === number)!;
      assert.equal(ticket.stateReason, "completed");
      assert.deepEqual(ticket.assignees, ["runner"]);
      assert.ok(ticket.labels?.includes("sandcastle:reserved"));
    }
  }
  assert.deepEqual([...new Set(requested)], [51, 52, 53, 54, 55]);
  assert.deepEqual(tickets[5], child(56));
  assert.equal(fixture.writes.length, 10);
  assert.deepEqual(
    notifications.map(
      ({ notification }) =>
        notification.type === "process" &&
        (notification.event === "batch_completed"
          ? notification.completedIssues
          : notification.event),
    ),
    [[51, 53], [52, 54], [55], "run_completed"],
  );
  for (const { status } of notifications) {
    assert.deepEqual(
      status?.issues.map(({ issue }) => issue.issueNumber),
      [51, 52, 53, 54, 55],
    );
    assert.equal(
      status?.issues.find(({ issue }) => issue.issueNumber === 51)?.outcome,
      "completed",
    );
  }
});

await test("a successful Batch refreshes ownership and stops when remaining open Issues become ineligible", async (t) => {
  const tickets = [child(51), child(52)];
  const fixture = parentDeliveryDependencies(
    await issueListRun(t, tickets, undefined, 1),
    tickets,
  );
  const { tracker } = fixture.dependencies;
  const close = tracker.closeTicket.bind(tracker);
  tracker.closeTicket = async (repository, number) => {
    await close(repository, number);
    tickets[1]!.assignees = ["developer"];
  };
  let remainingReads = 0;
  const getTicket = tracker.getTicket.bind(tracker);
  tracker.getTicket = async (repository, number) => {
    if (number === 52) remainingReads++;
    return getTicket(repository, number);
  };

  const result = await fixture.run();

  assert.equal(result.summary.outcome, "incomplete");
  assert.equal(result.exitCode, 1);
  assert.equal(remainingReads, 2);
  assert.deepEqual(fixture.dispatched, [51]);
  assert.deepEqual(fixture.closures, [51]);
  assert.deepEqual(fixture.writes, ["label:51", "assignee:51"]);
  assert.equal(tickets[1]!.state, "open");
});

await test("list discovery filters blocked, externally owned, unready and reserved work before filling the Batch", async (t) => {
  const fixture = await issueListRun(
    t,
    [
      child(51),
      child(52, { assignees: ["developer"] }),
      child(53, { labels: ["ready-for-agent", "sandcastle:reserved"] }),
      child(54, { assignees: ["runner"] }),
      child(55, {
        labels: ["ready-for-agent", "sandcastle:reserved"],
        assignees: ["runner"],
      }),
      child(56, { labels: ["Ready-For-Agent"] }),
      child(57, { labels: ["ready-for-agent", "backlog"] }),
      child(59, { state: "closed", stateReason: "not_planned" }),
      child(60),
    ],
    undefined,
    2,
  );
  const pages: string[] = [];
  fixture.dependencies.tracker.listBlockersPage = async (
    _repository,
    number,
    page,
  ) => {
    if (!fixture.writes.length) pages.push(`${number}:${page}`);
    return {
      blockers:
        number === 51 || number === 60
          ? [
              child(900 + page, {
                repository: "outside/repo",
                ...(number === 51 && page === 2
                  ? {}
                  : {
                      state: "closed",
                      stateReason: page === 1 ? "completed" : "not_planned",
                    }),
              }),
            ]
          : [],
      nextPage: (number === 51 || number === 60) && page === 1 ? 2 : null,
    };
  };

  await fixture.run();

  assert.deepEqual(
    [...fixture.dispatched].sort((a, b) => a - b),
    [54, 57],
  );
  assert.deepEqual(
    [...new Set(pages)],
    [
      "51:1",
      "51:2",
      "52:1",
      "53:1",
      "54:1",
      "55:1",
      "56:1",
      "57:1",
      "59:1",
      "60:1",
      "60:2",
    ],
  );
});

await test("a list of completed and cancelled Issues reports no_work without delivery mutations", async (t) => {
  const fixture = await issueListRun(t, [
    child(51, { state: "closed", stateReason: "completed" }),
    child(52, { state: "closed", stateReason: "not_planned" }),
  ]);
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "no_work");
  assert.equal(result.exitCode, 0);
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.dispatched, []);
});

await test("a matching all-terminal Issue List retains its unresolved Batch and reports incomplete", async (t) => {
  const tickets = [child(51), child(52)];
  const fixture = await issueListRun(t, tickets);
  assert.equal((await fixture.run()).summary.outcome, "incomplete");
  const recovery = path.join(fixture.directory, "recovery");
  const files = await readdir(recovery);
  const before = await Promise.all(
    files.map((file) => readFile(path.join(recovery, file), "utf8")),
  );
  tickets[0]!.state = "closed";
  tickets[0]!.stateReason = "completed";
  tickets[1]!.state = "closed";
  tickets[1]!.stateReason = "not_planned";

  const result = await fixture.run();

  assert.equal(result.summary.outcome, "incomplete");
  assert.equal(result.exitCode, 1);
  assert.ok(
    result.summary.tickets?.some(
      ({ ticket, status }) => ticket === 51 && status === "incomplete",
    ),
  );
  assert.deepEqual([...fixture.dispatched].sort(), [51, 52]);
  assert.deepEqual(
    await Promise.all(
      files.map((file) => readFile(path.join(recovery, file), "utf8")),
    ),
    before,
  );
});

await test("unready open list Issues report incomplete rather than no_work", async (t) => {
  const fixture = await issueListRun(t, [child(51, { labels: [] })]);
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "incomplete");
  assert.equal(result.exitCode, 1);
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.dispatched, []);
});

await test("a numbered standalone Issue overrides the configured list", async (t) => {
  const fixture = await issueListRun(t, [child(51), child(52)], [51]);
  fixture.dependencies.tracker.getTicket = async (_repository, number) => {
    assert.equal(number, 52, "the configured list is not consulted");
    return child(52, {
      labels: [
        "ready-for-agent",
        ...(fixture.writes.length ? ["sandcastle:reserved"] : []),
      ],
      assignees: fixture.writes.length === 2 ? ["runner"] : [],
    });
  };
  const result = await fixture.run(["--issue", "52", "--no-auto-merge"]);
  assert.deepEqual(fixture.dispatched, [52]);
  assert.equal(result.summary.outcome, "incomplete");
});

await test("list option ordering preserves the configured Target Branch", async (t) => {
  const fixture = await issueListRun(t, [child(51)]);
  await writeFile(
    path.join(fixture.directory, "config.yaml"),
    stringify({
      ...validConfig,
      workflow: { review: false },
      issueList: [51],
      targetBranch: "release",
    }),
  );
  fixture.dependencies.codeHost.resolveTargetBranch = async () =>
    assert.fail("the configured Target Branch wins");
  const result = await executeCli(
    ["run", "--issue", "--project", "demo"],
    fixture.dependencies,
  );
  assert.deepEqual(fixture.dispatched, [51]);
  assert.equal(result.summary.targetBranch, "release");
});

await test("empty and invalid lists fail at startup before external reads or delivery resources", async (t) => {
  for (const issueList of [
    [],
    [51, 51],
    [0],
    [-1],
    [1.5],
    [Number.MAX_SAFE_INTEGER + 1],
    ["51"],
    "51",
  ]) {
    const { root } = await createProject(t, { ...validConfig, issueList });
    const deps = createCliDependencies(root);
    const result = await executeCli(
      ["run", "--issue", "--project", "demo"],
      deps,
    );
    assert.equal(result.summary.outcome, "failed");
    assert.equal(result.logPath, null);
    assert.match(result.summary.failure!, /issueList/u);
    assert.deepEqual(deps.adapter.calls, []);
    assert.deepEqual(deps.reads, []);
    assert.deepEqual(deps.effects, []);
  }
});

await test("a list with a missing Issue cannot dispatch earlier eligible work from an incomplete discovery", async (t) => {
  const fixture = await issueListRun(t, [child(51)], [51, 999]);
  const getTicket = fixture.dependencies.tracker.getTicket.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.getTicket = async (repository, number) => {
    if (number === 999) throw new Error("Issue 999 not found");
    return getTicket(repository, number);
  };
  fixture.dependencies.operator.pause = async () => "q";
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled");
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.dispatched, []);
});

await test("an incomplete blocker read fails closed before any list Reservation", async (t) => {
  const fixture = await issueListRun(t, [child(51), child(52)]);
  fixture.dependencies.tracker.listBlockersPage = async (
    _repository,
    number,
    page,
  ) => {
    if (page === 2) throw new Error("blocker read unavailable");
    return { blockers: [], nextPage: number === 52 ? 2 : null };
  };
  fixture.dependencies.operator.pause = async () => "q";
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled");
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.dispatched, []);
});

await test("list discovery rejects unexpected Issue identity or unsupported terminal state before Reservation", async (t) => {
  for (const ticket of [
    child(999),
    child(52, { repository: "outside/repo" }),
    child(52, { state: "closed", stateReason: null }),
  ]) {
    const fixture = await issueListRun(t, [child(51), child(52)]);
    const getTicket = fixture.dependencies.tracker.getTicket.bind(
      fixture.dependencies.tracker,
    );
    fixture.dependencies.tracker.getTicket = async (repository, number) =>
      number === 52 ? ticket : getTicket(repository, number);
    const result = await fixture.run();
    assert.equal(result.summary.outcome, "failed");
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.dispatched, []);
  }
});

await test("list recovery preserves recorded ownership and verified completion without redispatch or adopting residual Reservations", async (t) => {
  const fixture = await issueListRun(t, [
    child(51, {
      labels: ["ready-for-agent", "sandcastle:reserved"],
      assignees: ["runner"],
    }),
    child(55),
    child(56),
  ]);
  await fixture.run();
  const recovery = path.join(fixture.directory, "recovery");
  const files = await readdir(recovery);
  const original = await Promise.all(
    files.map((file) => readFile(path.join(recovery, file), "utf8")),
  );
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "incomplete");
  assert.deepEqual(
    [...fixture.dispatched].sort((a, b) => a - b),
    [55, 56],
  );
  assert.deepEqual(
    [...fixture.writes].sort(),
    ["label:55", "assignee:55", "label:56", "assignee:56"].sort(),
  );
  assert.deepEqual(
    await Promise.all(
      files.map((file) => readFile(path.join(recovery, file), "utf8")),
    ),
    original,
  );
});

await test("a malformed Batch repository is rejected", async (t) => {
  const fixture = await issueListRun(t, [child(51)]);
  await fixture.run();
  const recovery = path.join(fixture.directory, "recovery");
  const file = (await readdir(recovery)).find((name) =>
    name.endsWith("-batch.json"),
  )!;
  const batch = JSON.parse(
    await readFile(path.join(recovery, file), "utf8"),
  ) as Record<string, unknown>;
  await writeFile(
    path.join(recovery, file),
    JSON.stringify({ ...batch, repository: ["owner/repo"] }),
  );
  fixture.dependencies.signal = new AbortController().signal;
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "failed");
  assert.match(result.summary.failure!, /invalid Batch checkpoint/u);
});

await test("cancellation during a list assignment retains its Batch and handoff evidence without dispatching replacements", async (t) => {
  const fixture = await issueListRun(t, [child(51), child(52)], undefined, 1);
  const submitText = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
    await submitText(tab, text);
    if (text.startsWith("Implementation assignment\n"))
      fixture.controller.abort();
  };
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  assert.deepEqual(fixture.dispatched, [51]);
  assert.deepEqual(fixture.writes, ["label:51", "assignee:51"]);
  const [file] = (
    await readdir(path.join(fixture.directory, "recovery"))
  ).filter((file) => file.endsWith("-51.json"));
  const checkpoint = path.join(fixture.directory, "recovery", file!);
  const before = JSON.parse(await readFile(checkpoint, "utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(before.phase, "implementing");
  fixture.dependencies.signal = new AbortController().signal;
  fixture.dependencies.terminalPlugin.onInput = submitText;
  assert.equal((await fixture.run()).summary.outcome, "incomplete");
  const after = JSON.parse(await readFile(checkpoint, "utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(after.phase, "implementation_completed");
  assert.equal(after.execution_id, before.execution_id);
  assert.equal(after.ownership_id, before.ownership_id);
  assert.deepEqual(after.roles, before.roles);
  assert.deepEqual(fixture.dispatched, [51]);
});
