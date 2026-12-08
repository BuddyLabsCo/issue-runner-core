import assert from "node:assert/strict";
import childProcess, {
  type ExecFileOptionsWithStringEncoding,
} from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  listWindowsRegistryRuns,
  verifyWindowsRegistryPaths,
  windowsRegistryPaths,
} from "../../src/adapters/windows-registry-access.ts";

const registry = [
  { path: "parent", directory: true, parent: true },
  { path: "root", directory: true },
];
const record = [
  { path: "run", directory: true },
  { path: "connection", directory: false },
];
const timeout = Object.assign(new Error("timed out"), { killed: true });
const denied = Object.assign(new Error("unsafe path"), { code: 1 });

await test(
  "Windows registry discovery returns primitive Run IDs for zero, one and two records",
  { skip: process.platform !== "win32" },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "runner-registry-discovery-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const root = join(home, ".issue-runner", "active-runs");
    const filename = "connection.json";
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
    await verifyWindowsRegistryPaths(windowsRegistryPaths(root, true));
    const expected: string[] = [];
    assert.deepEqual(
      await listWindowsRegistryRuns(root, uuid, filename),
      expected,
    );
    for (const id of [
      "00000000-0000-0000-0000-000000000001",
      "00000000-0000-0000-0000-000000000002",
    ]) {
      const directory = join(root, id);
      const file = join(directory, filename);
      await mkdir(directory);
      await writeFile(file, "");
      await verifyWindowsRegistryPaths([
        { path: directory, directory: true, protect: true },
        { path: file, directory: false, protect: true },
      ]);
      expected.push(id);
      assert.deepEqual(
        (await listWindowsRegistryRuns(root, uuid, filename))?.sort(),
        expected,
      );
    }
  },
);

for (const scenario of [
  {
    name: "a successful combined check verifies all paths",
    results: [null],
    groups: [[...registry, ...record]],
  },
  {
    name: "a combined timeout retries both groups in order",
    results: [timeout, null, null],
    groups: [[...registry, ...record], registry, record],
  },
  {
    name: "a rejected parent never verifies the record",
    results: [timeout, denied],
    groups: [[...registry, ...record], registry],
    failure: denied,
  },
  {
    name: "a rejected record remains unavailable after a combined timeout",
    results: [timeout, null, denied],
    groups: [[...registry, ...record], registry, record],
    failure: denied,
  },
  {
    name: "a permission rejection is not retried",
    results: [denied],
    groups: [[...registry, ...record]],
    failure: denied,
  },
]) {
  await test(scenario.name, async (t) => {
    const groups: unknown[] = [];
    const original = childProcess.execFile;
    const command = Object.assign(
      () => {
        throw new Error("Expected promisified execFile");
      },
      {
        [promisify.custom]: (
          _file: string,
          _args: string[],
          options: ExecFileOptionsWithStringEncoding,
        ) => {
          assert.equal(options.timeout, 10_000);
          const request = JSON.parse(options.env!.RUNNER_REGISTRY_PATHS!) as {
            paths: unknown;
          };
          const result = scenario.results[groups.length];
          assert.notEqual(result, undefined);
          groups.push(request.paths);
          return result
            ? Promise.reject(result)
            : Promise.resolve({ stdout: "", stderr: "" });
        },
      },
    );
    Object.defineProperty(childProcess, "execFile", { value: command });
    syncBuiltinESMExports();
    t.after(() => {
      Object.defineProperty(childProcess, "execFile", { value: original });
      syncBuiltinESMExports();
    });
    if (scenario.failure)
      await assert.rejects(
        verifyWindowsRegistryPaths(registry, record),
        scenario.failure,
      );
    else await verifyWindowsRegistryPaths(registry, record);
    assert.deepEqual(groups, scenario.groups);
  });
}
