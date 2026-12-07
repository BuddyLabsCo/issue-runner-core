import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { testInstalledArtifacts } from "./installed-artifacts.mjs";

/**
 * @param {import("node:test").TestContext} t
 * @param {{ consumer: string, artifact: string,
 *   npm: (args: string[], cwd: string) => string,
 *   runNode: (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => string }} options
 */
export async function testPlatformCommand(
  t,
  { consumer, artifact, npm, runNode },
) {
  const prefix = join(consumer, "global prefix");
  const globalRoot = npm(
    ["root", "--global", "--prefix", prefix],
    consumer,
  ).trim();
  const launch = join(consumer, "launch");
  const source = join(consumer, "private command");
  const artifacts = join(consumer, "command artifacts");
  for (const directory of [launch, source, artifacts]) mkdirSync(directory);
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name: "generic-platform",
      version: "2.3.4",
      private: true,
      type: "module",
      bin: { "generic-platform": "command.mjs" },
      dependencies: { "issue-runner-core": `file:${artifact}` },
    }),
  );
  copyFileSync(
    new URL("../fixtures/cli-consumer.mts", import.meta.url),
    join(consumer, "cli-consumer.mts"),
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
      "cli-output",
      "cli-consumer.mts",
    ],
    consumer,
  );
  copyFileSync(
    join(consumer, "cli-output/cli-consumer.mjs"),
    join(source, "command.mjs"),
  );
  npm(["pack", "--ignore-scripts", "--pack-destination", artifacts], source);
  const tarballs = readdirSync(artifacts).filter((file) =>
    file.endsWith(".tgz"),
  );
  assert.equal(tarballs.length, 1);
  assert.ok(tarballs[0]);
  npm(
    [
      "install",
      "--global",
      "--prefix",
      prefix,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      join(artifacts, tarballs[0]),
    ],
    launch,
  );
  const platform = join(globalRoot, "generic-platform");
  const core = dirname(
    dirname(
      createRequire(join(platform, "package.json")).resolve(
        "issue-runner-core/adapter",
      ),
    ),
  );
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync(join(core, "package.json"), "utf8"));
  assert.ok(manifest && typeof manifest === "object");
  assert.ok("version" in manifest && typeof manifest.version === "string");
  assert.ok(!("bin" in manifest));
  /** @type {unknown} */
  const installed = JSON.parse(
    npm(["ls", "--global", "--prefix", prefix, "--depth=0", "--json"], launch),
  );
  assert.ok(installed && typeof installed === "object");
  assert.ok(
    "dependencies" in installed &&
      installed.dependencies &&
      typeof installed.dependencies === "object",
  );
  assert.deepEqual(Object.keys(installed.dependencies), ["generic-platform"]);
  await testInstalledArtifacts(t, {
    core,
    platform,
    prefix,
    launch,
    version: manifest.version,
  });
}
