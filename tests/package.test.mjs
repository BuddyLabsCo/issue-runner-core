import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { testPlatformCommand } from "./package/platform-command.mjs";
import { inspectPackageArtifact } from "../scripts/release/package-artifact.ts";
import {
  lockfileVersions,
  readJsonText,
} from "../scripts/release/release-lib.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

await test("built artifacts work in isolated consumer and npm global installations", async (t) => {
  const consumer = mkdtempSync(join(tmpdir(), "issue-runner-contract "));
  t.after(() => rmSync(consumer, { recursive: true, force: true }));
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, "Run this package test through npm test.");
  /** @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} [env] */
  const runNode = (args, cwd, env = process.env) =>
    execFileSync(process.execPath, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120_000,
    });
  /** @param {string[]} args @param {string} cwd */
  const npm = (args, cwd) => runNode([npmCli, ...args], cwd);

  let artifact;
  if (process.env.RELEASE_TARBALL) {
    artifact = resolve(process.env.RELEASE_TARBALL);
  } else {
    const artifactsDir = join(consumer, "artifacts");
    mkdirSync(artifactsDir);
    npm(["pack", "--pack-destination", artifactsDir], root);
    const tarballs = readdirSync(artifactsDir).filter((file) =>
      file.endsWith(".tgz"),
    );
    assert.equal(tarballs.length, 1);
    assert.ok(tarballs[0]);
    artifact = join(artifactsDir, tarballs[0]);
  }
  const candidate = inspectPackageArtifact(artifact);
  assert.equal(
    candidate.manifestText,
    readFileSync(join(root, "package.json"), "utf8"),
    "candidate manifest must match this checkout",
  );
  assert.equal(candidate.manifest.name, "issue-runner-core");
  const lock = lockfileVersions(
    readJsonText(
      readFileSync(join(root, "package-lock.json"), "utf8"),
      "lockfile",
    ),
    "candidate checkout",
  );
  assert.equal(candidate.manifest.version, lock.top);
  assert.equal(candidate.manifest.version, lock.root);

  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  npm(
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      "--omit=dev",
      artifact,
    ],
    consumer,
  );
  const installed = join(consumer, "node_modules/issue-runner-core");
  for (const file of [
    "README.md",
    "docs/terminal-contract.md",
    "dist/cli.js",
    "dist/cli-entry.js",
    "dist/cli-entry.d.ts",
    "dist/adapter.js",
    "dist/adapter.d.ts",
    "dist/adapters/mcp.js",
    "dist/adapters/mcp.d.ts",
    "dist/prompts/implement.js",
    "dist/prompts/documentation.js",
    "dist/prompts/review.js",
    "dist/agent/stage.js",
    "dist/run/review.js",
    "dist/run/documentation.js",
    "dist/run/execution-recovery.js",
    "templates/config.yaml",
    "templates/prompts/implement.md",
    "templates/prompts/review.md",
    "templates/prompts/documentation.md",
    "skills/issue-runner-handoff/SKILL.md",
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
    "prompts/recovery.md",
    "prompts/handoff-correction.md",
  ])
    assert.ok(statSync(join(installed, file)).isFile(), file);
  for (const retired of [
    "terminal",
    "config-terminal",
    "adapters/terminal-plugin",
    "adapters/enhancement-discovery",
  ]) {
    for (const extension of [".js", ".d.ts"])
      assert.ok(
        !candidate.files.includes("dist/" + retired + extension),
        retired,
      );
  }
  assert.ok(!readdirSync(installed).includes("tests"));
  assert.ok(!readdirSync(installed).includes("src"));
  assert.ok(
    !readdirSync(join(installed, "docs")).includes("configuration.md"),
    "configuration guidance ships in templates/config.yaml",
  );

  /** @type {unknown} */
  const manifest = JSON.parse(
    readFileSync(join(installed, "package.json"), "utf8"),
  );
  assert.ok(manifest && typeof manifest === "object");
  assert.ok(
    "exports" in manifest &&
      manifest.exports &&
      typeof manifest.exports === "object",
  );
  assert.deepEqual(Object.keys(manifest.exports), [
    "./adapter",
    "./cli",
    "./mcp",
  ]);
  assert.ok(!("bin" in manifest));
  assert.ok("engines" in manifest);
  assert.equal(
    "version" in manifest && manifest.version,
    candidate.manifest.version,
  );
  assert.deepEqual(manifest.engines, {
    node: ">=22.18.0",
    npm: ">=11",
  });

  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
       for (const entry of ["", "/terminal", "/terminal/testing", "/cli/testing", "/adapter/testing", "/mcp/testing"]) {
         await assert.rejects(import("issue-runner-core" + entry), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
       }
       const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
       const cli = await import("issue-runner-core/cli");
       const mcp = await import("issue-runner-core/mcp");
       assert.deepEqual(Object.keys(mcp), ["runMcp"]);
       assert.deepEqual(Object.keys(cli), ["runCli"]);
       assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
       assert.equal(process.exitCode, undefined);
       console.log("platform contract v1");`,
    ],
    { cwd: consumer, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(output.trim(), "platform contract v1");

  await t.test(
    "installed Adapter v1 consumer supports all capability combinations",
    () => {
      copyFileSync(
        new URL("./fixtures/adapter-consumer.mts", import.meta.url),
        join(consumer, "adapter-consumer.mts"),
      );
      runNode(
        [
          createRequire(import.meta.url).resolve("typescript/bin/tsc"),
          "--strict",
          "--exactOptionalPropertyTypes",
          "--target",
          "ES2022",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          "--outDir",
          "adapter-output",
          "adapter-consumer.mts",
        ],
        consumer,
      );
      runNode(
        [
          "--input-type=module",
          "--eval",
          `
        import assert from "node:assert/strict";
        import * as contract from "issue-runner-core/adapter";
        import { adapters } from "./adapter-output/adapter-consumer.mjs";
        assert.deepEqual(Object.keys(contract), ["adapterContractVersion"]);
        assert.equal(contract.adapterContractVersion, 1);
        await assert.rejects(import("issue-runner-core/adapter/testing"),
          { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
        for (const [name, module] of Object.entries(adapters)) {
          assert.equal(module.contractVersion, 1);
          const adapter = await module.createPlatformAdapter({});
          for (const method of ["startSession", "resumeSession", "sendMessage", "closeSession", "dispose"])
            assert.equal(typeof adapter[method], "function");
          assert.equal(typeof adapter.subscribeSessionEvents === "function", name === "events" || name === "both");
          assert.equal(typeof adapter.onCoreNotification === "function", name === "notifications" || name === "both");
          await adapter.dispose();
        }
      `,
        ],
        consumer,
      );
    },
  );

  await testPlatformCommand(t, {
    consumer,
    artifact,
    npm,
    runNode,
  });
  assert.equal(
    inspectPackageArtifact(artifact).integrity,
    candidate.integrity,
    "acceptance must preserve candidate bytes",
  );
});
