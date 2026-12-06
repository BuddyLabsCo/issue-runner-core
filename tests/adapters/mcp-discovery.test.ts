import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createProject, validConfig } from "../support/cli-project.ts";
import type { LiveRun } from "../../src/adapter.ts";

const platform = fileURLToPath(
  new URL("../fixtures/mcp-platform.ts", import.meta.url),
);

await test(
  "MCP discovers independent Runs even during audit initialization Pause",
  { timeout: 30000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "runner-mcp-home-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<
      string,
      string
    >;
    const a = await createProject(t, {
      ...validConfig,
      repository: "owner/first",
    });
    const b = await createProject(t, {
      ...validConfig,
      repository: "owner/second",
      targetBranch: "main",
    });
    const secondDirectory = join(b.root, "second-project");
    await rename(b.directory, secondDirectory);
    // Audit creation cannot mkdir over this file; no branch lookup has happened yet.
    await writeFile(join(a.directory, "logs"), "blocked");
    const launches = [
      { project: a, key: "demo", selection: ["--parent", "42"] },
      { project: b, key: "second-project", selection: ["--issue", "7"] },
    ].map(({ project, key, selection }) => {
      const child = spawn(
        process.execPath,
        [platform, "run", "--project", key, ...selection],
        { cwd: project.root, env },
      );
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once("exit", resolve),
      );
      t.after(async () => {
        child.kill();
        await exited;
      });
      return { child, exited, output: () => output };
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [platform, "mcp"],
      env,
      cwd: home,
      stderr: "pipe",
    });
    const client = new Client({ name: "supervisor-test", version: "1" });
    t.after(() => client.close());
    await client.connect(transport);
    assert.deepEqual(
      (await client.listTools()).tools.map((tool) => tool.name),
      ["listRuns"],
    );
    const list = async () => {
      const result = await client.callTool({ name: "listRuns", arguments: {} });
      assert.equal(result.isError, undefined);
      return (result.structuredContent as { runs: LiveRun[] }).runs;
    };
    let runs: LiveRun[] = [];
    for (let i = 0; i < 100; i++) {
      runs = await list();
      if (
        runs.length === 2 &&
        runs.some((run) => run.state === "paused") &&
        launches[1]!.output().includes("Issue unavailable")
      )
        break;
      await delay(50);
    }
    assert.equal(
      runs.length,
      2,
      launches.map((launch) => launch.output()).join("\n"),
    );
    const first = runs.find(({ run }) => run.repository === "owner/first")!;
    const second = runs.find(({ run }) => run.repository === "owner/second")!;
    assert.equal(first.state, "paused");
    assert.equal(second.state, "running");
    assert.ok(
      first.run.runId &&
        second.run.runId &&
        first.run.runId !== second.run.runId,
    );
    assert.equal(first.run.project, "demo");
    assert.equal(second.run.project, "second-project");
    assert.equal(first.run.autoMerge, true);
    assert.equal(second.run.autoMerge, true);
    assert.match(first.run.startedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/u);
    assert.deepEqual(first.run.selection, { kind: "parent", issueNumber: 42 });
    assert.deepEqual(second.run.selection, { kind: "issue", issueNumber: 7 });
    assert.ok(!("targetBranch" in first.run));
    assert.equal(second.run.targetBranch, "main");
    const registry = join(home, ".issue-runner", "active-runs");
    const entries = await readdir(registry);
    assert.equal(entries.length, 2);
    const path = join(registry, first.run.runId, "connection.json");
    const record = JSON.parse(await readFile(path, "utf8")) as {
      runId: string;
      token: string;
      port: number;
      version: number;
    };
    if (process.platform === "win32") {
      // Check the actual Windows access rules, not chmod's emulated mode bits.
      const acl = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$acl = Get-Acl -LiteralPath $env:RUNNER_TEST_RECORD; $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; if (@($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference -ne $sid }).Count -ne 0) { exit 1 }; if ($acl.Access.Count -eq 0) { exit 1 }",
        ],
        { env: { ...env, RUNNER_TEST_RECORD: path }, encoding: "utf8" },
      );
      assert.equal(acl.trim(), "");
    } else {
      assert.equal((await stat(path)).mode & 0o077, 0);
      assert.equal(
        (await stat(join(registry, first.run.runId))).mode & 0o077,
        0,
      );
    }
    const endpoint = `http://127.0.0.1:${record.port}/runs/${record.runId}`;
    const headers = {
      authorization: `Bearer ${record.token}`,
      "x-runner-version": String(record.version),
    };
    assert.equal((await fetch(endpoint)).status, 401);
    assert.equal(
      (
        await fetch(endpoint, {
          headers: { ...headers, authorization: "Bearer invalid" },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(endpoint, {
          headers: { ...headers, "x-runner-version": "999" },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await fetch(
          `http://127.0.0.1:${record.port}/runs/${second.run.runId}`,
          { headers },
        )
      ).status,
      404,
    );
    assert.equal((await fetch(endpoint, { headers })).status, 200);
    const invalid = join(registry, randomUUID());
    await mkdir(invalid, { mode: 0o700 });
    await writeFile(
      join(invalid, "connection.json"),
      JSON.stringify({
        ...record,
        runId: second.run.runId,
        token: "a".repeat(64),
      }),
      { mode: 0o600 },
    );
    assert.equal((await list()).length, 2);
    assert.ok(!JSON.stringify(runs).includes(record.token));
    assert.ok(
      launches.every((launch) => !launch.output().includes(record.token)),
    );
    launches[0]!.child.stdin.end("q\n");
    assert.equal(await launches[0]!.exited, 1);
    // Simulate an unclean exit leaving an otherwise well-formed stale record.
    await mkdir(join(registry, first.run.runId), { mode: 0o700 });
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    const remaining = await list();
    assert.deepEqual(
      remaining.map(({ run }) => run.runId),
      [second.run.runId],
    );
    const secondRecord = JSON.parse(
      await readFile(
        join(registry, second.run.runId, "connection.json"),
        "utf8",
      ),
    ) as { token: string };
    launches[1]!.child.stdin.end("q\n");
    assert.equal(await launches[1]!.exited, 1);
    assert.deepEqual(await list(), []);
    assert.ok(!JSON.stringify(runs).includes(secondRecord.token));
    assert.ok(
      launches.every((launch) => !launch.output().includes(secondRecord.token)),
    );
    const secondLog = join(secondDirectory, "logs");
    for (const log of await readdir(secondLog)) {
      assert.ok(
        !(await readFile(join(secondLog, log), "utf8")).includes(record.token),
      );
    }
  },
);
