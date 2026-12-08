import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import type { CodeHost } from "../../src/run/contracts.ts";
import {
  observeNotifications,
  sessionClosures,
} from "../support/scripted-adapter.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";
import { child, parentDeliveryRun } from "../support/parent-run.ts";
import { validConfig } from "../support/cli-project.ts";
import {
  deferred,
  implementationProgress,
  publish,
} from "../support/implementation-run.ts";

for (const phase of ["implementation", "integration"] as const) {
  await test(
    `an Issue failure during ${phase} lets healthy Batch members deliver but prevents the next Batch`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await parentDeliveryRun(
        t,
        [51, 52, 53, 54].map((number) => child(number)),
        {
          ...validConfig,
          maxBatchSize: 3,
        },
      );
      const { codeHost, terminalPlugin } = fixture.dependencies;
      const closeSession = sessionClosures(fixture.dependencies.adapter);
      const notifications = observeNotifications(fixture.dependencies);
      const submit = terminalPlugin.onInput.bind(terminalPlugin);
      const firstFailure = deferred<void>();
      let failedTicket = 51;
      let failedHandoff: string | undefined;
      terminalPlugin.onInput = async (tab, text, chord) => {
        if (
          text.startsWith("Implementation assignment\n") &&
          phase === "implementation"
        ) {
          const assignment = promptAssignment(text);
          if (assignment.ticket === failedTicket) {
            await submit(tab, text, chord);
            failedHandoff = assignment.path;
            firstFailure.resolve();
            closeSession(tab);
            return;
          }
          await firstFailure.promise;
        }
        if (text.startsWith("Session Probe\n")) {
          const assignment = promptAssignment(text);
          if (assignment.role === "conflictRepair") {
            await publish(assignment.path, { sessionid: "conflict-native" });
            return;
          }
        }
        if (text.startsWith("Conflict repair assignment\n")) {
          const assignment = promptAssignment(text);
          failedHandoff = assignment.path;
          await publish(assignment.path, {
            outcome: "no_change",
            summary: "Unprocessed repair",
            commits: [],
            findings_file: null,
          });
          closeSession(tab);
          return;
        }
        await submit(tab, text, chord);
      };
      const host: CodeHost = codeHost;
      const merge = host.requestSquashMerge.bind(host);
      const requests: number[] = [];
      host.requestSquashMerge = async (input) => {
        const number = input.pullRequest.number;
        requests.push(number);
        if (phase === "integration" && number === 82) {
          const pr = (await codeHost.listPullRequests()).find(
            (pr) => pr.number === number,
          )!;
          failedTicket = Number(pr.branch.split("/ticket-").at(-1));
          assert.equal(fixture.closures.length, 1);
          return { outcome: "conflict", error: new Error("merge conflict") };
        }
        return merge(input);
      };

      const result = await fixture.run();

      assert.equal(result.summary.outcome, "failed", JSON.stringify(result));
      assert.equal(result.exitCode, 1);
      assert.deepEqual(
        notifications.map(({ notification }) => notification.type),
        ["error"],
      );
      assert.equal(notifications[0]?.status?.state, "completed");
      assert.equal(notifications[0]?.status?.outcome, "failed");
      assert.match(
        result.summary.failure!,
        /Agent Session unexpectedly closed/u,
      );
      assert.deepEqual(
        requests,
        phase === "implementation" ? [81, 82] : [81, 82, 83],
      );
      const prs = await codeHost.listPullRequests();
      for (const ticket of fixture.children.slice(0, 3)) {
        const failed = ticket.number === failedTicket;
        const saved = await implementationProgress(
          fixture.directory,
          ticket.number,
        );
        const report = result.summary.tickets!.find(
          (report) => report.ticket === ticket.number,
        )!;
        const pr = prs.find((pr) => pr.branch === saved.branch);
        assert.equal(ticket.state, failed ? "open" : "closed");
        assert.equal(ticket.stateReason, failed ? null : "completed");
        assert.equal(report.status, failed ? "failed" : "completed");
        if (failed) {
          assert.equal(
            pr?.state,
            phase === "implementation" ? undefined : "open",
          );
          assert.equal(
            saved.roles.implement?.sessionid,
            `native-${failedTicket}`,
          );
          assert.ok(fs.existsSync(saved.worktree));
          assert.ok(failedHandoff && fs.existsSync(failedHandoff));
          const evidence = result.summary.retainedEvidence!.find(
            (entry) => entry.ticket === failedTicket,
          )!;
          assert.ok(evidence.worktrees.includes(saved.worktree));
          assert.ok(evidence.paths.includes(failedHandoff));
          assert.equal(saved.cleanup, undefined);
        } else {
          assert.equal(pr?.state, "merged");
          assert.equal(saved.publication?.phase, "delivered");
          assert.equal(saved.publication?.merge?.merged, true);
          assert.equal(saved.publication?.closure?.stateReason, "completed");
          assert.ok(saved.cleanup?.worktrees.includes(saved.worktree));
        }
      }
      assert.equal(fixture.parent.state, "open");
      assert.equal(fixture.children[3]!.state, "open");
      assert.deepEqual(fixture.children[3]!.assignees, []);
      assert.deepEqual(fixture.children[3]!.labels, ["ready-for-agent"]);
      assert.ok(!fixture.writes.some((write) => write.endsWith(":54")));
      assert.ok(!fixture.dispatched.includes(54));
    },
  );
}

await test(
  "a shared Parent scope fault prevents otherwise eligible deferred integration",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await parentDeliveryRun(t, [child(51), child(52)]);
    const { tracker, terminalPlugin } = fixture.dependencies;
    const assigned = deferred<void>();
    const start = tracker.readIssueStart.bind(tracker);
    tracker.readIssueStart = async (...args) => {
      if (args[1] === 52) {
        await assigned.promise;
        fixture.parent.state = "closed";
        fixture.parent.stateReason = "completed";
      }
      return start(...args);
    };
    const submit = terminalPlugin.onInput.bind(terminalPlugin);
    terminalPlugin.onInput = async (tab, text, chord) => {
      await submit(tab, text, chord);
      if (text.startsWith("Implementation assignment\n")) assigned.resolve();
    };
    const result = await fixture.run();
    assert.equal(result.summary.outcome, "failed");
    assert.match(
      result.summary.failure!,
      /Parent Ticket changed to a terminal state/u,
    );
    assert.equal(result.exitCode, 1);
    assert.equal(fixture.merged.size, 0);
    assert.deepEqual(fixture.closures, []);
    assert.ok(fixture.children.every((ticket) => ticket.state === "open"));
  },
);

for (const failed of [false, true]) {
  await test(`a skipped Issue with ${failed ? "a failed sibling" : "no failures"} does not block healthy Batch delivery`, async (t) => {
    const fixture = await parentDeliveryRun(
      t,
      [51, 52, 53, 54].map((number) => child(number)),
      { ...validConfig, operationRetry: 0 },
    );
    const { codeHost, terminalPlugin, operator, adapter } =
      fixture.dependencies;
    const notifications = observeNotifications(fixture.dependencies);
    const closeSession = sessionClosures(adapter);
    const submit = terminalPlugin.onInput.bind(terminalPlugin);
    terminalPlugin.onInput = async (tab, text, chord) => {
      await submit(tab, text, chord);
      if (
        failed &&
        text.startsWith("Implementation assignment\n") &&
        promptAssignment(text).ticket === 51
      )
        closeSession(tab);
    };
    const checks = codeHost.checksFor.bind(codeHost);
    codeHost.checksFor = async (repository, number) => {
      const pr = (await codeHost.listPullRequests()).find(
        (pr) => pr.number === number,
      )!;
      if (pr.branch.endsWith("/ticket-52"))
        throw new Error("Issue 52 check lookup failed");
      return checks(repository, number);
    };
    operator.pause = (message) => {
      assert.match(message, /Issue 52 check lookup failed/u);
      return Promise.resolve("s");
    };
    const host: CodeHost = codeHost;
    const merge = host.requestSquashMerge.bind(host);
    const requests: number[] = [];
    host.requestSquashMerge = (input) => {
      requests.push(input.pullRequest.number);
      return merge(input);
    };

    const result = await fixture.run();

    assert.equal(result.summary.outcome, failed ? "failed" : "incomplete");
    assert.equal(result.exitCode, 1);
    const prs = await codeHost.listPullRequests();
    const expectedRequests: number[] = [];
    for (const ticket of fixture.children.slice(0, 3)) {
      const healthy = ticket.number !== 52 && !(failed && ticket.number === 51);
      const saved = await implementationProgress(
        fixture.directory,
        ticket.number,
      );
      const pr = prs.find((pr) => pr.branch === saved.branch);
      assert.equal(ticket.state, healthy ? "closed" : "open");
      assert.equal(ticket.stateReason, healthy ? "completed" : null);
      if (healthy) {
        expectedRequests.push(pr!.number);
        assert.equal(pr?.state, "merged");
        assert.equal(saved.publication?.phase, "delivered");
        assert.equal(saved.publication?.closure?.stateReason, "completed");
      } else {
        assert.equal(pr?.state, ticket.number === 52 ? "open" : undefined);
        assert.ok(fs.existsSync(saved.worktree));
        assert.equal(saved.cleanup, undefined);
        assert.ok(
          result.summary.retainedEvidence?.some(
            (entry) =>
              entry.ticket === ticket.number &&
              entry.worktrees.includes(saved.worktree),
          ),
        );
      }
    }
    assert.deepEqual(
      requests,
      expectedRequests.sort((a, b) => a - b),
    );
    assert.equal(fixture.parent.state, "open");
    assert.deepEqual(fixture.children[3]!.assignees, []);
    assert.deepEqual(fixture.children[3]!.labels, ["ready-for-agent"]);
    assert.ok(!fixture.writes.some((write) => write.endsWith(":54")));
    assert.ok(
      !notifications.some(
        ({ notification }) =>
          notification.type === "process" &&
          notification.event === "batch_completed",
      ),
    );
  });
}
