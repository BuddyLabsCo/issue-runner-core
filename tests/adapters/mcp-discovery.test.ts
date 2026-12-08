import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
  stat,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createProject, validConfig } from "../support/cli-project.ts";
import type { ErrorDetail, LiveRun, RunStatus } from "../../src/adapter.ts";

const platform = fileURLToPath(
  new URL("../fixtures/mcp-platform.ts", import.meta.url),
);

await test(
  "MCP discovers independent Runs even during audit initialization Pause",
  { timeout: 90000 },
  async (t) => {
    const client = new Client({ name: "supervisor-test", version: "1" });
    const stopRuns: (() => Promise<void>)[] = [];
    // Stop the processes before removing their working directories on Windows.
    t.after(async () => {
      try {
        await client.close();
      } finally {
        await Promise.all(stopRuns.map((stop) => stop()));
      }
    });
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
        child.once("close", resolve),
      );
      stopRuns.push(async () => {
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
    let mcpDiagnostics = "";
    transport.stderr!.on("data", (chunk: Buffer) => {
      mcpDiagnostics += chunk.toString();
    });
    await client.connect(transport);
    // An unsolicited response produces a real diagnostic without ending the session.
    await transport.send({
      jsonrpc: "2.0",
      id: "unexpected-response",
      result: {},
    });
    assert.deepEqual(
      (await client.listTools()).tools.map((tool) => tool.name),
      ["listRuns", "getRunStatus", "respondToPause", "endRun"],
    );
    const waitForOutput = async (
      launch: (typeof launches)[number],
      marker: string,
      attempts = 100,
    ) => {
      for (let i = 0; i < attempts && !launch.output().includes(marker); i++)
        await delay(50);
      assert.ok(launch.output().includes(marker), launch.output());
    };
    // Windows registration can perform two consecutive 10s PowerShell checks.
    await Promise.all([
      waitForOutput(launches[0]!, "Audit write failed", 600),
      waitForOutput(launches[1]!, "Issue unavailable", 600),
    ]);
    const publicResults: string[] = [];
    const list = async () => {
      const result = await client.callTool({ name: "listRuns", arguments: {} });
      assert.equal(result.isError, undefined);
      publicResults.push(JSON.stringify(result));
      return (result.structuredContent as { runs: LiveRun[] }).runs;
    };
    let runs: LiveRun[] = [];
    for (let i = 0; i < 100; i++) {
      runs = await list();
      if (runs.length === 2 && runs.some((run) => run.state === "paused"))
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
    const status = async (runId: string) => {
      const result = await client.callTool({
        name: "getRunStatus",
        arguments: { runId },
      });
      assert.equal(result.isError, undefined);
      return result.structuredContent as RunStatus;
    };
    const initializing = await status(first.run.runId);
    assert.equal(initializing.state, "paused");
    assert.equal(initializing.pauses[0]?.scope.kind, "run");
    const local = await status(second.run.runId);
    assert.equal(local.state, "running");
    assert.equal(local.issues[0]?.issue.issueNumber, 7);
    assert.equal(local.pauses[0]?.scope.kind, "issue");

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
    const secondPath = join(registry, second.run.runId, "connection.json");
    const secondRecord = JSON.parse(await readFile(secondPath, "utf8")) as {
      token: string;
    };
    const protectedPaths = [
      join(home, ".issue-runner"),
      registry,
      join(registry, first.run.runId),
      path,
      join(registry, second.run.runId),
      secondPath,
    ];
    if (process.platform === "win32") {
      // Verify owner and every access rule independently of the registry's implementation.
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference = 'Stop'; $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; foreach ($path in (ConvertFrom-Json -InputObject $env:RUNNER_TEST_RECORDS)) { $acl = Get-Acl -LiteralPath $path; if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }; if (@($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference -ne $sid }).Count -ne 0) { exit 1 }; if ($acl.Access.Count -eq 0) { exit 1 } }",
        ],
        {
          env: { ...env, RUNNER_TEST_RECORDS: JSON.stringify(protectedPaths) },
        },
      );
    } else {
      for (const protectedPath of protectedPaths) {
        const info = await stat(protectedPath);
        assert.equal(info.uid, process.getuid?.());
        assert.equal(info.mode & 0o077, 0);
      }
    }
    const withInsecureAccess = async (
      target: string,
      expectedMode: number,
      action: () => Promise<void>,
    ) => {
      if (process.platform === "win32")
        execFileSync("icacls.exe", [target, "/grant", "*S-1-1-0:(M)"]);
      else await chmod(target, expectedMode | 0o077);
      try {
        await action();
      } finally {
        if (process.platform === "win32")
          execFileSync("icacls.exe", [target, "/remove:g", "*S-1-1-0"]);
        else await chmod(target, expectedMode);
      }
    };
    const assertUnavailable = async () => {
      for (const [name, args] of [
        ["getRunStatus", {}],
        [
          "respondToPause",
          { pauseId: initializing.pauses[0]!.pauseId, action: "retry" },
        ],
        ["endRun", {}],
      ] as const) {
        const result = await client.callTool({
          name,
          arguments: { runId: first.run.runId, ...args },
        });
        assert.equal(result.isError, true);
        assert.equal(
          (result.structuredContent as ErrorDetail | undefined)?.code,
          "RUN_NOT_FOUND",
        );
        publicResults.push(JSON.stringify(result));
      }
    };
    for (const [target, mode] of [
      [path, 0o600],
      [join(registry, first.run.runId), 0o700],
    ] as const) {
      await withInsecureAccess(target, mode, async () => {
        assert.deepEqual(
          (await list()).map(({ run }) => run.runId),
          [second.run.runId],
        );
        await assertUnavailable();
      });
      assert.equal((await list()).length, 2);
    }
    for (const target of [registry, join(home, ".issue-runner")]) {
      await withInsecureAccess(target, 0o700, async () => {
        assert.deepEqual(await list(), []);
        await assertUnavailable();
        const rejected = spawnSync(
          process.execPath,
          [platform, "run", "--project", "second-project", "--issue", "7"],
          { cwd: b.root, env, encoding: "utf8", input: "", timeout: 20000 },
        );
        assert.ifError(rejected.error);
        assert.equal(rejected.status, 1);
        assert.match(rejected.stdout, /Could not register live Run securely/u);
        assert.equal((await readdir(registry)).length, 2);
      });
      assert.equal((await list()).length, 2);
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
    assert.equal(
      (await fetch(`${endpoint}/end`, { method: "POST" })).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${endpoint}/end`, {
          method: "POST",
          headers: { ...headers, "x-runner-version": "999" },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await fetch(
          `http://127.0.0.1:${record.port}/runs/${second.run.runId}/end`,
          {
            method: "POST",
            headers,
          },
        )
      ).status,
      404,
    );
    assert.deepEqual(await status(first.run.runId), initializing);
    assert.deepEqual(await status(second.run.runId), local);
    const authorized = await fetch(endpoint, { headers });
    assert.equal(authorized.status, 200);
    publicResults.push(await authorized.text());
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
    // Resume the audit-creation Pause to produce actual workflow audit evidence for Run A.
    assert.match(launches[0]!.output(), /Audit write failed/u);
    await unlink(join(a.directory, "logs"));
    const respond = (runId: string, pauseId: string, action: string) =>
      client.callTool({
        name: "respondToPause",
        arguments: { runId, pauseId, action },
      });
    const pauseId = initializing.pauses[0].pauseId;
    for (const [id, pause, action, code] of [
      [randomUUID(), pauseId, "retry", "RUN_NOT_FOUND"],
      [second.run.runId, pauseId, "retry", "PAUSE_NOT_FOUND"],
      [first.run.runId, pauseId, "skip", "ACTION_NOT_ALLOWED"],
    ] as const) {
      const rejected = await respond(id, pause, action);
      assert.equal(rejected.isError, true);
      assert.equal(
        (rejected.structuredContent as ErrorDetail | undefined)?.code,
        code,
      );
      assert.equal(
        typeof (rejected.structuredContent as ErrorDetail | undefined)?.message,
        "string",
      );
      publicResults.push(JSON.stringify(rejected));
    }
    assert.deepEqual(await status(first.run.runId), initializing);
    assert.deepEqual(await status(second.run.runId), local);
    const accepted = await respond(first.run.runId, pauseId, "retry");
    assert.deepEqual(accepted.content, []);
    assert.equal(accepted.structuredContent, undefined);
    const duplicate = await respond(first.run.runId, pauseId, "retry");
    assert.equal(duplicate.isError, true);
    assert.equal(
      (duplicate.structuredContent as ErrorDetail | undefined)?.code,
      "PAUSE_NOT_FOUND",
    );
    await waitForOutput(launches[0]!, "Branch unavailable");
    const resumed = (await list()).find(
      ({ run }) => run.repository === "owner/first",
    );
    assert.equal(resumed?.run.runId, first.run.runId);
    assert.equal(resumed?.state, "paused");
    const branchPause = (await status(first.run.runId)).pauses[0]!;
    await writeFile(join(a.root, "release-branch"), "");
    assert.deepEqual(
      (await respond(first.run.runId, branchPause.pauseId, "retry")).content,
      [],
    );
    await waitForOutput(launches[0]!, "Press any key to exit");
    let completed = await status(first.run.runId);
    for (let i = 0; i < 100 && completed.state !== "completed"; i++) {
      await delay(50);
      completed = await status(first.run.runId);
    }
    assert.equal(completed.state, "completed");
    assert.equal(completed.outcome, "succeeded");
    assert.equal(completed.run.targetBranch, "resolved-branch");
    assert.deepEqual(await status(second.run.runId), local);
    const end = await client.callTool({
      name: "endRun",
      arguments: { runId: first.run.runId },
    });
    assert.deepEqual(end.content, []);
    assert.equal(end.structuredContent, undefined);
    assert.equal(await launches[0]!.exited, 0);
    assert.ok(!(await readdir(registry)).includes(first.run.runId));
    // Simulate an unclean exit leaving an otherwise well-formed stale record.
    await mkdir(join(registry, first.run.runId), { mode: 0o700 });
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    const remaining = await list();
    assert.deepEqual(
      remaining.map(({ run }) => run.runId),
      [second.run.runId],
    );
    const missing = await client.callTool({
      name: "endRun",
      arguments: { runId: first.run.runId },
    });
    assert.equal(missing.isError, true);
    assert.equal(
      (missing.structuredContent as ErrorDetail | undefined)?.code,
      "RUN_NOT_FOUND",
    );
    assert.deepEqual(await status(second.run.runId), local);
    const secondEnd = await client.callTool({
      name: "endRun",
      arguments: { runId: second.run.runId },
    });
    assert.deepEqual(secondEnd.content, []);
    assert.equal(await launches[1]!.exited, 1);
    assert.deepEqual(await list(), []);
    await client.close();
    assert.match(mcpDiagnostics, /Issue Runner MCP protocol error/u);
    const audits: string[] = [];
    for (const [directory, expectedId] of [
      [a.directory, first.run.runId],
      [secondDirectory, second.run.runId],
    ] as const) {
      const logDirectory = join(directory, "logs");
      const files = await readdir(logDirectory);
      assert.ok(files.length > 0);
      for (const log of files) {
        const audit = await readFile(join(logDirectory, log), "utf8");
        assert.ok(audit.trim(), "Expected actual audit records");
        for (const line of audit.trim().split("\n"))
          assert.equal(
            (JSON.parse(line) as { runId: string }).runId,
            expectedId,
          );
        audits.push(audit);
      }
    }
    for (const token of [record.token, secondRecord.token]) {
      for (const evidence of [
        ...publicResults,
        ...audits,
        ...launches.map((launch) => launch.output()),
        mcpDiagnostics,
      ])
        assert.ok(
          !evidence.includes(token),
          "Registry credential leaked into public output or audit evidence",
        );
    }
  },
);

await test("MCP rejects trailing CLI arguments without starting protocol or Adapter", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "runner-mcp-invalid-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const trailing of [
    ["--unknown"],
    ["extra"],
    ["--project", "demo"],
    ["--help"],
  ]) {
    const result = spawnSync(process.execPath, [platform, "mcp", ...trailing], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: "utf8",
      input: "",
      timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Startup failed: usage: generic-terminal mcp/u);
    assert.ok(!result.stderr.includes("MCP must not create an Adapter"));
    assert.deepEqual(await readdir(home), []);
  }
});
