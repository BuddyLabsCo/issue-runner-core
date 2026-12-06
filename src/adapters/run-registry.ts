import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { LiveRun, RunSelection } from "../adapter.ts";

const version = 1;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const tokenPattern = /^[0-9a-f]{64}$/u;
const registry = () => join(homedir(), ".issue-runner", "active-runs");

interface Connection {
  version: number;
  runId: string;
  port: number;
  token: string;
}

async function privatePath(
  path: string,
  directory: boolean,
  modeMask = 0o077,
): Promise<boolean> {
  const info = await lstat(path);
  return (
    (directory ? info.isDirectory() : info.isFile()) &&
    (process.platform === "win32" ||
      (info.uid === process.getuid?.() && (info.mode & modeMask) === 0))
  );
}

async function restrictWindowsDirectory(path: string): Promise<void> {
  // Node's chmod does not restrict Windows ACLs. Remove inherited grants before writing secrets.
  const exec = promisify(execFile);
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const { stdout } = await exec(join(system, "whoami.exe"), [
    "/user",
    "/fo",
    "csv",
    "/nh",
  ]);
  const sid = /S-\d+(?:-\d+)+/u.exec(stdout)?.[0];
  if (!sid) throw new Error("Cannot identify registry owner");
  await exec(join(system, "icacls.exe"), [
    path,
    "/inheritance:r",
    "/grant:r",
    `*${sid}:(OI)(CI)F`,
  ]);
}

export async function registerLiveRun(
  getRun: () => LiveRun,
): Promise<() => Promise<void>> {
  const runId = getRun().run.runId;
  if (!uuid.test(runId)) throw new Error("Invalid live Run ID");
  const root = registry();
  const directory = join(root, runId);
  const token = randomBytes(32).toString("hex");
  const server = createServer((request, response) => {
    const supplied = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      response.writeHead(401).end();
    } else if (request.headers["x-runner-version"] !== String(version)) {
      response.writeHead(409).end();
    } else if (request.method !== "GET" || request.url !== `/runs/${runId}`) {
      response.writeHead(404).end();
    } else {
      response
        .writeHead(200, {
          "content-type": "application/json",
          "x-runner-version": String(version),
          "cache-control": "no-store",
        })
        .end(JSON.stringify(getRun()));
    }
  });
  let created = false;
  const close = async () => {
    if (server.listening) {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeAllConnections();
      await closed;
    }
    if (created) await rm(directory, { recursive: true, force: true });
  };
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (
      !(await privatePath(dirname(root), true, 0o022)) ||
      !(await privatePath(root, true))
    )
      throw new Error("Unsafe registry directory");
    await mkdir(directory, { mode: 0o700 });
    created = true;
    if (process.platform === "win32") await restrictWindowsDirectory(directory);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing loopback address");
    const connection: Connection = {
      version,
      runId,
      port: address.port,
      token,
    };
    await writeFile(
      join(directory, "connection.json"),
      JSON.stringify(connection),
      { mode: 0o600, flag: "wx" },
    );
    return close;
  } catch {
    await close().catch(() => undefined);
    // Never include a credential, registry payload, or child-process diagnostic.
    throw new Error("Could not register live Run securely");
  }
}

async function discover(
  root: string,
  runId: string,
): Promise<LiveRun | undefined> {
  if (!uuid.test(runId)) return;
  try {
    const directory = join(root, runId);
    const file = join(directory, "connection.json");
    if (
      !(await privatePath(directory, true)) ||
      !(await privatePath(file, false))
    )
      return;
    const record = JSON.parse(
      await readFile(file, "utf8"),
    ) as Partial<Connection>;
    if (
      record.version !== version ||
      record.runId !== runId ||
      typeof record.port !== "number" ||
      !Number.isInteger(record.port) ||
      record.port < 1 ||
      record.port > 65535 ||
      typeof record.token !== "string" ||
      !tokenPattern.test(record.token)
    )
      return;
    const response = await fetch(
      `http://127.0.0.1:${record.port}/runs/${runId}`,
      {
        headers: {
          authorization: `Bearer ${record.token}`,
          "x-runner-version": String(version),
        },
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      },
    );
    if (
      !response.ok ||
      response.headers.get("x-runner-version") !== String(version)
    )
      return;
    const { run, state } = (await response.json()) as LiveRun;
    if (
      run.runId !== runId ||
      !["running", "paused", "cancelling", "completed"].includes(state) ||
      typeof run.project !== "string" ||
      !run.project ||
      typeof run.repository !== "string" ||
      !run.repository ||
      typeof run.autoMerge !== "boolean" ||
      typeof run.startedAt !== "string" ||
      new Date(run.startedAt).toISOString() !== run.startedAt ||
      (run.targetBranch !== undefined &&
        (typeof run.targetBranch !== "string" || !run.targetBranch))
    )
      return;
    const selection = run.selection;
    const number =
      "issueNumber" in selection ? selection.issueNumber : undefined;
    if (number !== undefined && (!Number.isSafeInteger(number) || number <= 0))
      return;
    let publicSelection: RunSelection;
    if (selection.kind === "parent" && number !== undefined)
      publicSelection = { kind: "parent", issueNumber: number };
    else if (selection.kind === "issue")
      publicSelection = {
        kind: "issue",
        ...(number === undefined ? {} : { issueNumber: number }),
      };
    else if (selection.kind === "document" && number === undefined)
      publicSelection = { kind: "document" };
    else return;
    return {
      state,
      run: {
        runId,
        project: run.project,
        repository: run.repository,
        autoMerge: run.autoMerge,
        startedAt: run.startedAt,
        selection: publicSelection,
        ...(run.targetBranch === undefined
          ? {}
          : { targetBranch: run.targetBranch }),
      },
    };
  } catch {
    // An invalid or exited record is not evidence about any other Run.
  }
}

export async function listLiveRuns(): Promise<LiveRun[]> {
  const root = registry();
  try {
    if (
      !(await privatePath(dirname(root), true, 0o022)) ||
      !(await privatePath(root, true))
    )
      return [];
    const entries = await readdir(root);
    const runs = await Promise.all(
      entries.map((entry) => discover(root, entry)),
    );
    return runs.filter((run) => run !== undefined);
  } catch {
    return [];
  }
}
