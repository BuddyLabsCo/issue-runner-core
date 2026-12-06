import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";

/**
 * @param {import("node:test").TestContext} t
 * @param {{ core: string, plugin: string, prefix: string, launch: string, version: string,
 *   runNode: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => string }} options
 */
export async function testInstalledArtifacts(
  t,
  { core, plugin, prefix, launch, version, runNode },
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
            (windows ? "generic-terminal.cmd" : "generic-terminal") &&
          statSync(join(prefix, file)).isFile(),
      );
      assert.equal(executables.length, 1);
      assert.ok(executables[0]);
      const executable = join(prefix, executables[0]);
      /** @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
      const cli = (args, env = process.env) =>
        execFileSync(windows ? `"${executable}"` : executable, args, {
          cwd: launch,
          env,
          encoding: "utf8",
          timeout: 30_000,
          // Windows needs a shell to execute npm's .cmd shim; quote paths with spaces.
          shell: windows,
        });
      assert.equal(
        cli(["--version"]).trim(),
        `generic-terminal 2.3.4 (core ${version})`,
      );
      assert.match(cli(["--help"]), /generic-terminal/);
      assert.doesNotMatch(cli(["run", "--help"]), /--env/);
      assert.match(cli(["run", "--help"]), /generic-terminal run --project/);
      assert.match(
        cli(["init", "--project", "demo"]),
        /then run generic-terminal run --project demo --parent/,
      );
      assert.throws(() => cli(["init", "--project", "demo"]), /Command failed/);
      for (const file of [
        "config.yaml",
        "prompts/implement.md",
        "prompts/review.md",
        "prompts/documentation.md",
      ])
        assert.ok(existsSync(join(launch, "demo", file)), file);

      assert.throws(
        () => cli(["run", "--project", "demo", "--parent", "48"]),
        (error) => {
          assert.ok(error && typeof error === "object" && "stdout" in error);
          assert.match(
            String(error.stdout),
            /informational commands and init must not call the factory/,
          );
          return true;
        },
      );
    },
  );
  await t.test(
    "installed public types compile from the independent plugin",
    () => {
      copyFileSync(
        new URL("../fixtures/cli-consumer.mts", import.meta.url),
        join(plugin, "cli-consumer.mts"),
      );
      copyFileSync(
        new URL("../fixtures/terminal-consumer.mts", import.meta.url),
        join(plugin, "consumer.mts"),
      );
      copyFileSync(
        new URL("../fixtures/plugin-implementations.mts", import.meta.url),
        join(plugin, "implementations.mts"),
      );
      runNode(
        [
          createRequire(import.meta.url).resolve("typescript/bin/tsc"),
          "--strict",
          "--target",
          "ES2022",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          "--outDir",
          "output",
          "consumer.mts",
          "cli-consumer.mts",
          "implementations.mts",
        ],
        plugin,
      );
      assert.equal(
        readFileSync(join(plugin, "output/consumer.mjs"), "utf8").trim(),
        "export {};",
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
