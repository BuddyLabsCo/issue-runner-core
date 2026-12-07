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
  "interrupted",
] as const) {
  await test(
    scenario === "cancelled"
      ? "MCP observes FIFO Pauses and cancellation through disposal"
      : scenario === "interrupted"
        ? "MCP end retains verified deliveries and unfinished resources"
        : `MCP retains the ${scenario} Run snapshot until exit`,
    { timeout: 30000 },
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
        maxBatchSize: scenario === "cancelled" ? 2 : 1,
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
      const until = async (check: () => Promise<RunStatus | undefined>) => {
        for (let i = 0; i < 200; i++) {
          const status = await check();
          if (status) return status;
          await delay(50);
        }
        assert.fail(output);
      };
      let runId: string | undefined;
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
      if (scenario === "cancelled") {
        const local = await until(async () => {
          const status = await read();
          return status?.pauses.length === 1 ? status : undefined;
        });
        assert.equal(local.state, "running");
        assert.equal(local.pauses[0]?.scope.kind, "issue");
        await release("release-fetch");
        const queued = await until(async () => {
          const status = await read();
          return status?.pauses.length === 2 ? status : undefined;
        });
        assert.equal(queued.state, "paused");
        assert.deepEqual(
          queued.pauses.map(({ scope, state }) => [scope.kind, state]),
          [
            ["issue", "active"],
            ["run", "queued"],
          ],
        );
        assert.equal(queued.pauses[0]?.pauseId, local.pauses[0]?.pauseId);
        const respond = (pauseId: string, action: string) =>
          client.callTool({
            name: "respondToPause",
            arguments: { runId, pauseId, action },
          });
        const [active, waiting] = queued.pauses;
        assert.deepEqual(
          (await respond(waiting!.pauseId, "retry")).content,
          [],
        );
        const retried = await until(async () => {
          const status = await read();
          return status?.pauses.length === 2 &&
            status.pauses[1]?.pauseId !== waiting!.pauseId
            ? status
            : undefined;
        });
        assert.equal(retried.pauses[0]?.pauseId, active.pauseId);
        assert.equal(output.match(/Fetch attempt/gu)?.length, 2);
        const competing = respond(active.pauseId, "skip");
        child.stdin.write("s\n");
        const result = await competing;
        if (result.isError)
          assert.equal(
            (result.structuredContent as ErrorDetail).code,
            "PAUSE_NOT_FOUND",
          );
        else assert.deepEqual(result.content, []);
        const promoted = await until(async () => {
          const status = await read();
          return status?.pauses.length === 1 &&
            status.issues.some(
              ({ issue, outcome, detail }) =>
                issue.issueNumber === 51 &&
                outcome === "incomplete" &&
                detail?.includes("skipped"),
            )
            ? status
            : undefined;
        });
        assert.equal(promoted.pauses[0]?.pauseId, retried.pauses[1]?.pauseId);
        const late = await respond(active.pauseId, "retry");
        assert.equal(
          (late.structuredContent as ErrorDetail).code,
          "PAUSE_NOT_FOUND",
        );
        child.stdin.write("s\n");
        await until(async () =>
          output.includes("Unsupported input.") ? read() : undefined,
        );
        assert.deepEqual(await read(), promoted);
        assert.equal(output.match(/Fetch attempt/gu)?.length, 2);
        const end = () =>
          client.callTool({ name: "endRun", arguments: { runId } });
        const accepted = await end();
        assert.deepEqual(accepted.content, []);
        assert.equal(accepted.structuredContent, undefined);
        const cancelling = await until(async () => {
          const status = await read();
          return status?.state === "cancelling" &&
            output.includes("Adapter disposal started")
            ? status
            : undefined;
        });
        assert.deepEqual(cancelling.pauses, []);
        const rejected = await client.callTool({
          name: "respondToPause",
          arguments: {
            runId,
            pauseId: queued.pauses[0].pauseId,
            action: "retry",
          },
        });
        assert.equal(rejected.isError, true);
        assert.equal(
          (rejected.structuredContent as ErrorDetail | undefined)?.code,
          "RUN_CANCELLING",
        );
        assert.deepEqual((await end()).content, []);
        assert.doesNotMatch(output, /Press any key to exit/u);
        await release("release-disposal");
        assert.equal(await exited, 1);
        assert.equal(output.match(/Adapter disposal complete/gu)?.length, 1);
        return;
      }
      if (scenario === "success") {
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
      const activeIssue = (number: number) =>
        until(async () => {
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
        const accepted = await client.callTool({
          name: "endRun",
          arguments: { runId },
        });
        assert.deepEqual(accepted.content, []);
        const cancelling = await until(async () => {
          const status = await read();
          return status?.state === "cancelling" &&
            output.includes("Adapter disposal started")
            ? status
            : undefined;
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
        const cleaning = await until(async () =>
          output.includes("Final Session cleanup started") ? read() : undefined,
        );
        assert.notEqual(cleaning.state, "completed");
        assert.doesNotMatch(output, /Press any key to exit/u);
        await release(
          scenario === "success" ? "release-close-53" : "release-close-51",
        );
      }
      const final = await until(async () => {
        const status = await read();
        return status?.state === "completed" &&
          output.includes("Press any key to exit")
          ? status
          : undefined;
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
      const rejected = await client.callTool({
        name: "respondToPause",
        arguments: { runId, pauseId: "old-pause", action: "retry" },
      });
      assert.equal(rejected.isError, true);
      assert.equal(
        (rejected.structuredContent as ErrorDetail | undefined)?.code,
        "RUN_COMPLETED",
      );
      if (scenario === "manual") child.stdin.write("x");
      else {
        const accepted = await client.callTool({
          name: "endRun",
          arguments: { runId },
        });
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
