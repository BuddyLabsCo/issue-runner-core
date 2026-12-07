import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createProject, validConfig } from "../support/cli-project.ts";
import type { LiveRun, RunStatus } from "../../src/adapter.ts";

const platform = fileURLToPath(
  new URL("../fixtures/mcp-platform.ts", import.meta.url),
);

for (const scenario of ["success", "failed", "manual"] as const) {
  await test(
    `MCP retains the ${scenario} Run snapshot until a key exits`,
    { timeout: 30000 },
    async (t) => {
      const { root, directory } = await createProject(t, {
        ...validConfig,
        maxBatchSize: 1,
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
      t.after(async () => {
        child.kill();
        await exited;
      });
      const client = new Client({ name: "status-test", version: "1" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [platform, "mcp"],
          env,
          cwd: home,
        }),
      );
      t.after(() => client.close());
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
      if (scenario !== "failed") {
        const active = await until(async () => {
          const status = await read();
          return status?.issues.some(
            ({ issue, phase }) =>
              phase === "agent" &&
              issue.assignmentId &&
              issue.nativeSessionReference,
          )
            ? status
            : undefined;
        });
        assert.equal(active.issues[0]?.issue.issueNumber, 51);
        assert.ok(active.issues[0]?.issue.executionId);
        assert.equal(active.issues[0]?.issue.stage, "implement");
        assert.ok(active.issues[0]?.issue.worktree);
        if (scenario === "success") {
          assert.deepEqual(active.issues[1], {
            issue: { issueNumber: 52 },
            kind: "delivery",
            phase: "pending",
          });
        } else assert.equal(active.issues.length, 1);
        await writeFile(join(root, "release-agent"), "");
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
      if (scenario === "failed") {
        assert.match(final.failure!.message, /scripted discovery failure/u);
      } else {
        assert.match(
          output,
          /Session cleanup complete[\s\S]*Press any key to exit/u,
        );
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
      assert.equal(child.exitCode, null);
      child.stdin.write("x");
      assert.equal(await exited, scenario === "success" ? 0 : 1);
      assert.equal(
        (await client.callTool({ name: "getRunStatus", arguments: { runId } }))
          .isError,
        true,
      );
    },
  );
}
