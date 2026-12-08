import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createProject, validConfig } from "../support/cli-project.ts";
import { implementationProgress } from "../support/implementation-run.ts";
import type { ErrorDetail, LiveRun, RunStatus } from "../../src/adapter.ts";

const platform = fileURLToPath(
  new URL("../fixtures/mcp-platform.ts", import.meta.url),
);

for (const scenario of [
  "success",
  "failed",
  "manual",
  "cancelled",
  "race",
  "interrupted",
  "final-audit",
] as const) {
  await test(
    scenario === "cancelled"
      ? "MCP observes FIFO Pauses and cancellation through disposal"
      : scenario === "race"
        ? "MCP and CLI race conflicting legal decisions on the active Pause"
        : scenario === "interrupted"
          ? "MCP end retains verified deliveries and unfinished resources"
          : scenario === "final-audit"
            ? "MCP end during the final audit cancels the unfinished Run"
            : `MCP retains the ${scenario} Run snapshot until exit`,
    { timeout: 90000 },
    async (t) => {
      const client = new Client({ name: "status-test", version: "1" });
      let stopRun = () => Promise.resolve();
      // Windows cannot remove a subprocess's working directory before it exits.
      t.after(async () => {
        try {
          await client.close();
        } finally {
          await stopRun();
        }
      });
      const { root, directory } = await createProject(t, {
        ...validConfig,
        maxBatchSize: ["cancelled", "race"].includes(scenario) ? 2 : 1,
        operationRetry: 0,
        targetBranch: "main",
        workflow: { review: false },
      });
      const home = await mkdtemp(join(tmpdir(), "runner-status-home-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        RUNNER_STATUS_SCENARIO: scenario,
      } as Record<string, string>;
      const child = spawn(
        process.execPath,
        [
          platform,
          "run",
          "--project",
          "demo",
          ...(scenario === "manual"
            ? ["--issue", "51", "--no-auto-merge"]
            : ["--parent", "48"]),
        ],
        { cwd: root, env },
      );
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once("close", resolve),
      );
      stopRun = async () => {
        child.kill("SIGKILL");
        await exited;
      };
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [platform, "mcp"],
          env,
          cwd: home,
        }),
      );
      const until = async <T>(check: () => T | Promise<T>, attempts = 200) => {
        for (let i = 0; i < attempts; i++) {
          const result = await check();
          if (result) return result;
          await delay(50);
        }
        assert.fail(output);
      };
      let runId: string | undefined;
      // Windows registration can perform two consecutive 10s PowerShell checks.
      const waitForOutput = (marker: string) =>
        until(() => output.includes(marker), runId ? 200 : 600);
      const read = async () => {
        if (!runId) {
          const list = await client.callTool({
            name: "listRuns",
            arguments: {},
          });
          runId = (list.structuredContent as { runs: LiveRun[] }).runs[0]?.run
            .runId;
        }
        if (!runId) return;
        const response = await client.callTool({
          name: "getRunStatus",
          arguments: { runId },
        });
        if (response.isError) return;
        return response.structuredContent as RunStatus;
      };
      const release = (name: string) => writeFile(join(root, name), "");
      const end = () =>
        client.callTool({ name: "endRun", arguments: { runId } });
      const respond = (pauseId: string, action: string) =>
        client.callTool({
          name: "respondToPause",
          arguments: { runId, pauseId, action },
        });
      const errorCode = (result: Awaited<ReturnType<typeof respond>>) =>
        (result.structuredContent as ErrorDetail | undefined)?.code;
      if (scenario === "cancelled" || scenario === "race") {
        await waitForOutput("Issue inspection unavailable");
        const local = await until(async () => {
          const status = await read();
          return status?.pauses.length === 1 ? status : undefined;
        });
        assert.equal(local.state, "running");
        assert.equal(local.pauses[0]?.scope.kind, "issue");
        const count = (operation: string) => output.split(operation).length - 1;
        const queuedAttempt =
          scenario === "cancelled"
            ? "Fetch attempt"
            : "Issue 52 inspection attempt";
        await release("release-fetch");
        await waitForOutput(queuedAttempt);
        const queued = await until(async () => {
          const status = await read();
          return status?.pauses.length === 2 ? status : undefined;
        });
        assert.equal(
          queued.state,
          scenario === "cancelled" ? "paused" : "running",
        );
        assert.deepEqual(
          queued.pauses.map(({ scope, state }) => [scope.kind, state]),
          [
            ["issue", "active"],
            [scenario === "cancelled" ? "run" : "issue", "queued"],
          ],
        );
        assert.equal(queued.pauses[0]?.pauseId, local.pauses[0]?.pauseId);
        const [active, waiting] = queued.pauses;
        assert.deepEqual(
          (await respond(waiting!.pauseId, "retry")).content,
          [],
        );
        await until(() => count(queuedAttempt) >= 2);
        const retried = await until(async () => {
          const status = await read();
          return status?.pauses.length === 2 &&
            status.pauses[1]?.pauseId !== waiting!.pauseId
            ? status
            : undefined;
        });
        assert.equal(retried.pauses[0]?.pauseId, active.pauseId);
        assert.equal(count(queuedAttempt), 2);
        assert.equal(count("Issue 51 inspection attempt"), 1);
        assert.ok(active.allowedActions.includes("retry"));
        assert.ok(active.allowedActions.includes("skip"));
        assert.ok(retried.pauses[1]!.allowedActions.includes("retry"));
        child.stdin.write(scenario === "race" ? "s\n" : "\n");
        await waitForOutput("Old CLI answer captured");

        const competing = respond(
          active.pauseId,
          scenario === "race" ? "retry" : "skip",
        );
        // One scenario forces late delivery; the other releases CLI and MCP concurrently.
        if (scenario === "race") await release("release-cli-answer");
        const result = await competing;
        if (scenario === "cancelled") assert.equal(result.isError, undefined);
        if (result.isError) assert.equal(errorCode(result), "PAUSE_NOT_FOUND");
        else assert.deepEqual(result.content, []);
        const retryWon = scenario === "race" && !result.isError;
        await waitForOutput("Promoted CLI prompt opened");
        if (retryWon)
          await until(() => count("Issue 51 inspection attempt") >= 2);
        const promoted = await until(async () => {
          const status = await read();
          if (
            !status ||
            status.pauses[0]?.pauseId !== retried.pauses[1]!.pauseId
          )
            return;
          const first = status.issues.find(
            ({ issue }) => issue.issueNumber === 51,
          );
          const renewed = status.pauses[1];
          if (retryWon)
            return status.pauses.length === 2 &&
              renewed?.pauseId !== active.pauseId &&
              renewed?.scope.kind === "issue" &&
              renewed.scope.issue.issueNumber === 51 &&
              count("Issue 51 inspection attempt") === 2
              ? status
              : undefined;
          return status.pauses.length === 1 &&
            first?.outcome === "incomplete" &&
            first.detail?.includes("skipped")
            ? status
            : undefined;
        });
        if (scenario === "cancelled") await release("release-cli-answer");
        await waitForOutput("Old CLI answer released");
        const late = await respond(active.pauseId, "retry");
        assert.equal(errorCode(late), "PAUSE_NOT_FOUND");
        assert.deepEqual(await read(), promoted);
        assert.equal(count("Issue 51 inspection attempt"), retryWon ? 2 : 1);
        assert.equal(count(queuedAttempt), 2);
        const accepted = await end();
        assert.deepEqual(accepted.content, []);
        assert.equal(accepted.structuredContent, undefined);
        await waitForOutput("Adapter disposal started");
        const cancelling = await until(async () => {
          const status = await read();
          return status?.state === "cancelling" ? status : undefined;
        });
        assert.deepEqual(cancelling.pauses, []);
        const rejected = await respond(queued.pauses[0].pauseId, "retry");
        assert.equal(rejected.isError, true);
        assert.equal(errorCode(rejected), "RUN_CANCELLING");
        assert.deepEqual((await end()).content, []);
        assert.doesNotMatch(output, /Press any key to exit/u);
        await release("release-disposal");
        assert.equal(await exited, 1);
        assert.equal(output.match(/Adapter disposal complete/gu)?.length, 1);
        return;
      }
      if (scenario === "success") {
        await waitForOutput("Initial discovery waiting");
        const initial = await until(async () => {
          const status = await read();
          return status?.issues.some(
            ({ issue, outcome }) =>
              issue.issueNumber === 52 && outcome === "no_work",
          )
            ? status
            : undefined;
        });
        assert.equal(
          initial.issues.find(({ issue }) => issue.issueNumber === 52)?.phase,
          "completed",
        );
        await release("release-discovery");
      }
      const activeIssue = async (number: number) => {
        await waitForOutput(`Issue #${number} implement sessionid=`);
        return until(async () => {
          const status = await read();
          return status?.issues.some(
            ({ issue, phase }) =>
              issue.issueNumber === number &&
              phase === "agent" &&
              issue.assignmentId &&
              issue.nativeSessionReference,
          )
            ? status
            : undefined;
        });
      };
      const active = await activeIssue(51);
      const first = active.issues.find(
        ({ issue }) => issue.issueNumber === 51,
      )!;
      assert.ok(first.issue.executionId);
      assert.equal(first.issue.stage, "implement");
      assert.ok(first.issue.worktree);
      if (scenario === "success") {
        assert.deepEqual(
          active.issues.find(({ issue }) => issue.issueNumber === 52),
          {
            issue: { issueNumber: 52 },
            kind: "delivery",
            phase: "pending",
          },
        );
        assert.deepEqual(
          active.issues.find(({ issue }) => issue.issueNumber === 53),
          {
            issue: { issueNumber: 53 },
            kind: "delivery",
            phase: "pending",
          },
        );
      } else
        assert.equal(active.issues.length, scenario === "interrupted" ? 2 : 1);
      await release("release-agent-51");
      if (scenario === "final-audit") {
        await waitForOutput("Final audit append started");
        const appending = await until(read);
        assert.equal(appending.state, "running");
        const delivered = appending.issues[0]!;
        assert.equal(delivered.outcome, "completed");
        assert.ok(delivered.pullRequest);
        const accepted = await end();
        assert.deepEqual(accepted.content, []);
        assert.equal(accepted.isError, undefined);
        const cancelling = await read();
        assert.equal(cancelling?.state, "cancelling");
        await release("release-final-audit");
        await waitForOutput("Adapter disposal started");
        const disposing = await until(read);
        assert.equal(disposing.state, "cancelling");
        assert.deepEqual(disposing.issues[0], delivered);
        assert.match(output, /Run cancelled\./u);
        assert.doesNotMatch(output, /Press any key to exit/u);
        const records = (await readFile(appending.logPath!, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { phase: string; result: string });
        assert.equal(records.at(-1)?.phase, "complete");
        assert.equal(records.at(-1)?.result, "cancelled");
        await release("release-disposal");
        assert.equal(await exited, 1);
        assert.equal(output.match(/Adapter disposal complete/gu)?.length, 1);
        return;
      }
      if (scenario === "interrupted") {
        const second = await activeIssue(52);
        const delivered = second.issues.find(
          ({ issue }) => issue.issueNumber === 51,
        )!;
        assert.equal(delivered.outcome, "completed");
        assert.ok(delivered.pullRequest);
        const unfinished = second.issues.find(
          ({ issue }) => issue.issueNumber === 52,
        )!;
        const accepted = await end();
        assert.deepEqual(accepted.content, []);
        await waitForOutput("Adapter disposal started");
        const cancelling = await until(async () => {
          const status = await read();
          return status?.state === "cancelling" ? status : undefined;
        });
        assert.deepEqual(
          cancelling.issues.find(({ issue }) => issue.issueNumber === 51),
          delivered,
        );
        const retained = await implementationProgress(directory, 52);
        assert.equal(retained.execution_id, unfinished.issue.executionId);
        await access(retained.worktree);
        assert.doesNotMatch(output, /Session cleanup complete 52/u);
        assert.doesNotMatch(output, /Press any key to exit/u);
        await release("release-disposal");
        assert.equal(await exited, 1);
        assert.equal(output.match(/Adapter disposal complete/gu)?.length, 1);
        await access(retained.worktree);
        return;
      }
      if (scenario === "success") {
        await activeIssue(52);
        await release("release-agent-52");
        const third = await activeIssue(53);
        assert.equal(third.state, "running");
        assert.equal(
          third.issues.find(({ issue }) => issue.issueNumber === 52)?.outcome,
          "completed",
        );
        await release("release-agent-53");
      }
      if (scenario === "success" || scenario === "failed") {
        await waitForOutput("Final Session cleanup started");
        const cleaning = await until(read);
        assert.notEqual(cleaning.state, "completed");
        assert.doesNotMatch(output, /Press any key to exit/u);
        await release(
          scenario === "success" ? "release-close-53" : "release-close-51",
        );
      }
      await waitForOutput("Press any key to exit");
      const final = await until(async () => {
        const status = await read();
        return status?.state === "completed" ? status : undefined;
      });
      assert.equal(
        final.outcome,
        scenario === "success"
          ? "succeeded"
          : scenario === "failed"
            ? "failed"
            : "incomplete",
      );
      assert.equal(final.finishedAt, new Date(final.finishedAt!).toISOString());
      assert.ok(final.logPath?.startsWith(directory));
      assert.deepEqual(final.pauses, []);
      const audit = (await readFile(final.logPath!, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { phase: string; result: string });
      assert.ok(
        audit.some(
          ({ phase, result }) =>
            phase === "complete" && result === final.outcome,
        ),
      );
      const completedCloses = [
        ...output.matchAll(/Session cleanup complete (\d+)/gu),
      ].map((match) => Number(match[1]));
      assert.deepEqual(
        completedCloses,
        scenario === "success" ? [51, 52, 53] : [51],
      );
      assert.ok(
        output.lastIndexOf("Session cleanup complete") <
          output.indexOf("Press any key to exit"),
      );
      if (scenario === "failed") {
        assert.match(final.failure!.message, /scripted publication failure/u);
        const failed = final.issues[0]!;
        assert.equal(failed.phase, "completed");
        assert.equal(failed.outcome, "failed");
        assert.equal(failed.issue.executionId, first.issue.executionId);
        assert.equal(failed.issue.worktree, first.issue.worktree);
        const checkpoint = await implementationProgress(directory, 51);
        const retained = final.retainedEvidence!.find(
          ({ issueNumber }) => issueNumber === 51,
        )!;
        assert.equal(retained.executionId, first.issue.executionId);
        assert.deepEqual(retained.recordedBranches, [checkpoint.branch]);
        assert.deepEqual(retained.worktrees, [first.issue.worktree]);
        assert.ok(retained.paths.length);
        for (const path of retained.paths) await readFile(path);
      } else {
        assert.deepEqual(
          final.issues.map(({ issue }) => issue.issueNumber),
          scenario === "success" ? [51, 52, 53] : [51],
        );
        assert.ok(
          final.issues.every(
            ({ phase, outcome, pullRequest }) =>
              phase === "completed" &&
              outcome === (scenario === "success" ? "completed" : "pr_ready") &&
              pullRequest?.url,
          ),
        );
        if (scenario === "manual") {
          assert.ok(
            final.retainedEvidence?.some(
              ({ issueNumber, worktrees, recordedBranches, paths }) =>
                issueNumber === 51 &&
                worktrees.length &&
                recordedBranches.length &&
                paths.length,
            ),
          );
        }
      }
      assert.deepEqual(await read(), final);
      assert.doesNotMatch(output, /Adapter disposal started/u);
      assert.equal(child.exitCode, null);
      const rejected = await respond("old-pause", "retry");
      assert.equal(rejected.isError, true);
      assert.equal(errorCode(rejected), "RUN_COMPLETED");
      if (scenario === "manual") child.stdin.write("x");
      else {
        const accepted = await end();
        assert.deepEqual(accepted.content, []);
        assert.equal(accepted.structuredContent, undefined);
      }
      assert.equal(await exited, scenario === "success" ? 0 : 1);
      assert.equal(output.match(/Adapter disposal complete/gu)?.length, 1);
      assert.equal(
        (await client.callTool({ name: "getRunStatus", arguments: { runId } }))
          .isError,
        true,
      );
    },
  );
}
