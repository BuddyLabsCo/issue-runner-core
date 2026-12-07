import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * @param {import("node:test").TestContext} t
 * @param {{ core: string, platform: string, prefix: string, launch: string, version: string }} options
 */
export async function testInstalledArtifacts(
  t,
  { core, platform, prefix, launch, version },
) {
  await t.test(
    "npm's installed executable runs outside the checkout and initializes bundled templates",
    () => {
      const windows = process.platform === "win32";
      const executables = readdirSync(prefix, {
        recursive: true,
        encoding: "utf8",
      }).filter(
        (file) =>
          basename(file) ===
            (windows ? "generic-platform.cmd" : "generic-platform") &&
          statSync(join(prefix, file)).isFile(),
      );
      assert.equal(executables.length, 1);
      assert.ok(executables[0]);
      const executable = join(prefix, executables[0]);
      /** @param {string[]} args */
      const cli = (args) =>
        spawnSync(windows ? `"${executable}"` : executable, args, {
          cwd: launch,
          encoding: "utf8",
          timeout: 30_000,
          // Windows needs a shell to execute npm's .cmd shim; quote paths with spaces.
          shell: windows,
        });
      /** @param {string[]} args @param {number} [exitCode] */
      const withoutAdapter = (args, exitCode = 0) => {
        const result = cli(args);
        assert.ifError(result.error);
        assert.equal(result.status, exitCode, result.stderr || result.stdout);
        assert.doesNotMatch(
          result.stderr,
          /Unexpected Run Adapter factory invocation/,
        );
        return result.stdout;
      };
      assert.equal(
        withoutAdapter(["--version"]).trim(),
        `generic-platform 2.3.4 (core ${version})`,
      );
      assert.match(withoutAdapter(["--help"]), /generic-platform/);
      assert.match(withoutAdapter(["--help"]), /mcp/);
      assert.doesNotMatch(withoutAdapter(["run", "--help"]), /--env/);
      assert.match(
        withoutAdapter(["run", "--help"]),
        /generic-platform run --project/,
      );
      assert.match(
        withoutAdapter(["init", "--help"]),
        /generic-platform init --project/,
      );
      assert.match(
        withoutAdapter(["init", "--project", "demo"]),
        /then run generic-platform run --project demo --parent/,
      );
      withoutAdapter(["init", "--project", "demo"], 1);
      withoutAdapter(["mcp", "unexpected"], 1);
      for (const file of [
        "config.yaml",
        "prompts/implement.md",
        "prompts/review.md",
        "prompts/documentation.md",
      ])
        assert.ok(existsSync(join(launch, "demo", file)), file);

      const run = cli(["run", "--project", "demo", "--parent", "48"]);
      assert.ifError(run.error);
      assert.equal(run.status, 1);
      assert.match(run.stderr, /Unexpected Run Adapter factory invocation/);
      assert.match(
        run.stdout,
        /informational commands and init must not call the factory/,
      );
    },
  );
  await t.test(
    "installed platform CLI routes MCP without creating a Run Adapter",
    async () => {
      const client = new Client({
        name: "installed-platform-test",
        version: "1.0.0",
      });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(platform, "command.mjs"), "mcp"],
        cwd: launch,
        stderr: "pipe",
      });
      let diagnostics = "";
      transport.stderr?.on("data", (chunk) => {
        diagnostics += String(chunk);
      });
      try {
        await client.connect(transport);
        assert.deepEqual(
          (await client.listTools()).tools.map((tool) => tool.name),
          ["listRuns", "getRunStatus", "respondToPause", "endRun"],
        );
      } finally {
        await client.close();
      }
      assert.doesNotMatch(
        diagnostics,
        /Unexpected Run Adapter factory invocation/,
      );
    },
  );

  await t.test("installed prompts and handoff skill files exist", () => {
    for (const file of [
      "prompts/implement.md",
      "prompts/review.md",
      "prompts/review-fix.md",
      "prompts/no-change-review.md",
      "prompts/no-change-fix.md",
      "prompts/documentation.md",
      "prompts/ci-repair.md",
      "prompts/conflict-repair.md",
      "prompts/probe.md",
      "prompts/probe-correction.md",
      "prompts/probe-recovery.md",
      "prompts/resume.md",
      "prompts/handoff-correction.md",
      "prompts/recovery.md",
      "skills/issue-runner-handoff/SKILL.md",
    ])
      assert.ok(existsSync(join(core, file)), file);
  });
}
