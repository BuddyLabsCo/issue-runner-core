import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  listWindowsRegistryRuns,
  verifyWindowsRegistryPaths,
} from "./windows-registry-access.ts";
import {
  PauseResponseError,
  type TerminalConfirmations,
} from "../run/confirmations.ts";
import type {
  ErrorDetail,
  LiveRun,
  PauseAction,
  RunSelection,
  RunStatus,
} from "../adapter.ts";

const version = 1;
export const pauseActions = [
  "continue",
  "retry",
  "restart",
  "skip",
  "cancel",
] as const;
const controlMessages = {
  RUN_NOT_FOUND: "Unknown or exited Run",
  PAUSE_NOT_FOUND: "Pause is no longer unresolved",
  ACTION_NOT_ALLOWED: "Action is not allowed for this Pause",
  RUN_CANCELLING: "Run is cancelling",
  RUN_COMPLETED: "Run has finished",
} as const;

function controlError(code: unknown): ErrorDetail {
  const known =
    typeof code === "string" && Object.hasOwn(controlMessages, code)
      ? (code as keyof typeof controlMessages)
      : "RUN_NOT_FOUND";
  return { code: known, message: controlMessages[known] };
}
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
    info.uid === process.getuid?.() &&
    (info.mode & modeMask) === 0
  );
}

const registryPaths = (root: string, create = false) => [
  { path: dirname(root), directory: true, parent: true, create },
  { path: root, directory: true, create },
];
const connectionPaths = (directory: string, file: string, protect = false) => [
  { path: directory, directory: true, protect },
  { path: file, directory: false, protect },
];

async function verifyRegistry(root: string, create: boolean): Promise<void> {
  if (process.platform === "win32") {
    await verifyWindowsRegistryPaths(registryPaths(root, create));
    return;
  }
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  if (
    !(await privatePath(dirname(root), true, 0o022)) ||
    !(await privatePath(root, true))
  )
    throw new Error("Unsafe registry directory");
}

async function verifyConnectionPaths(
  directory: string,
  file: string,
  protect = false,
): Promise<void> {
  if (process.platform === "win32") {
    await verifyWindowsRegistryPaths(connectionPaths(directory, file, protect));
    return;
  }
  if (
    !(await privatePath(directory, true)) ||
    !(await privatePath(file, false))
  )
    throw new Error("Unsafe registry record");
}

function acceptWrite(
  url: string,
  endpoint: string,
  control: TerminalConfirmations,
  response: ServerResponse,
): void {
  let decision: Promise<void>;
  if (url === `${endpoint}/end`) {
    decision = control.end();
  } else if (url.startsWith(`${endpoint}/pause?`)) {
    const params = new URLSearchParams(url.slice(`${endpoint}/pause?`.length));
    const pauseId = params.get("pauseId");
    const action = pauseActions.find((value) => value === params.get("action"));
    if (!pauseId || !action || params.size !== 2) {
      response.writeHead(400).end();
      return;
    }
    decision = control.respondToPause(control.runId, pauseId, action);
  } else {
    response.writeHead(404).end();
    return;
  }
  response.setHeader("x-runner-version", String(version));
  response.setHeader("cache-control", "no-store");
  void decision.then(
    () => response.writeHead(204).end(),
    (error: unknown) =>
      response
        .writeHead(409, { "content-type": "application/json" })
        .end(
          JSON.stringify(
            controlError(
              error instanceof PauseResponseError ? error.code : undefined,
            ),
          ),
        ),
  );
}

export async function registerLiveRun(
  getRun: () => RunStatus,
  control: TerminalConfirmations,
): Promise<() => Promise<void>> {
  const runId = control.runId;
  if (!uuid.test(runId)) throw new Error("Invalid live Run ID");
  const root = registry();
  const directory = join(root, runId);
  const token = randomBytes(32).toString("hex");
  const endpoint = `/runs/${runId}`;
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
    } else if (request.method === "GET" && request.url === endpoint) {
      response
        .writeHead(200, {
          "content-type": "application/json",
          "x-runner-version": String(version),
          "cache-control": "no-store",
        })
        .end(JSON.stringify(getRun()));
    } else if (request.method === "POST") {
      acceptWrite(request.url ?? "", endpoint, control, response);
    } else {
      response.writeHead(404).end();
    }
  });
  // Let accepted writes flush before unregistering, but bound stalled connections.
  server.setTimeout(2000, (socket) => socket.destroy());
  let created = false;
  const close = async () => {
    if (server.listening) {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeIdleConnections();
      await closed;
    }
    if (created) await rm(directory, { recursive: true, force: true });
  };
  try {
    await verifyRegistry(root, true);
    await mkdir(directory, { mode: 0o700 });
    created = true;
    const file = join(directory, "connection.json");
    await writeFile(file, "", { mode: 0o600, flag: "wx" });
    await verifyConnectionPaths(directory, file, true);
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
    await writeFile(file, JSON.stringify(connection), { flag: "r+" });
    return close;
  } catch {
    await close().catch(() => undefined);
    // Never include a credential, registry payload, or child-process diagnostic.
    throw new Error("Could not register live Run securely");
  }
}

async function verifyRunConnection(
  root: string,
  runId: string,
  verifyRoot = true,
): Promise<string | undefined> {
  if (!uuid.test(runId)) return;
  try {
    const directory = join(root, runId);
    const file = join(directory, "connection.json");
    if (process.platform === "win32" && verifyRoot) {
      await verifyWindowsRegistryPaths([
        ...registryPaths(root),
        ...connectionPaths(directory, file),
      ]);
    } else {
      if (verifyRoot) await verifyRegistry(root, false);
      await verifyConnectionPaths(directory, file);
    }
    return file;
  } catch {
    // An invalid or exited record is not evidence about any other Run.
  }
}

async function connect(
  file: string,
  runId: string,
  suffix = "",
  method = "GET",
): Promise<Response | undefined> {
  try {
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
      `http://127.0.0.1:${record.port}/runs/${runId}${suffix}`,
      {
        method,
        headers: {
          authorization: `Bearer ${record.token}`,
          "x-runner-version": String(version),
        },
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      },
    );
    if (response.headers.get("x-runner-version") === String(version))
      return response;
  } catch {
    // An invalid or exited record is not evidence about any other Run.
  }
}

export async function writeRun(
  runId: string,
  decision?: { pauseId: string; action: PauseAction },
): Promise<ErrorDetail | undefined> {
  try {
    const root = registry();
    const file = await verifyRunConnection(root, runId);
    if (!file) return controlError("RUN_NOT_FOUND");
    const suffix = decision
      ? `/pause?${new URLSearchParams(decision)}`
      : "/end";
    const response = await connect(file, runId, suffix, "POST");
    if (response?.status === 204) return;
    if (response?.status === 409)
      return controlError(((await response.json()) as ErrorDetail).code);
  } catch {
    // Do not expose transport diagnostics or credentials.
  }
  return controlError("RUN_NOT_FOUND");
}

async function discover(
  file: string,
  runId: string,
): Promise<RunStatus | undefined> {
  try {
    const response = await connect(file, runId);
    if (!response?.ok) return;
    const status = (await response.json()) as RunStatus;
    const { run, state } = status;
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
      issues: status.issues,
      pauses: status.pauses,
      ...(status.logPath === undefined ? {} : { logPath: status.logPath }),
      ...(status.retainedEvidence === undefined
        ? {}
        : { retainedEvidence: status.retainedEvidence }),
      ...(status.outcome === undefined ? {} : { outcome: status.outcome }),
      ...(status.finishedAt === undefined
        ? {}
        : { finishedAt: status.finishedAt }),
      ...(status.failure === undefined ? {} : { failure: status.failure }),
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
    let runs: (RunStatus | undefined)[];
    const verified =
      process.platform === "win32"
        ? await listWindowsRegistryRuns(registryPaths(root), uuid)
        : undefined;
    if (verified) {
      runs = await Promise.all(
        verified.map((entry) =>
          discover(join(root, entry, "connection.json"), entry),
        ),
      );
    } else {
      await verifyRegistry(root, false);
      const entries = await readdir(root);
      runs = await Promise.all(
        entries.map(async (entry) => {
          const file = await verifyRunConnection(root, entry, false);
          return file ? discover(file, entry) : undefined;
        }),
      );
    }
    return runs.flatMap((status) =>
      status ? [{ run: status.run, state: status.state }] : [],
    );
  } catch {
    return [];
  }
}

export async function getRunStatus(
  runId: string,
): Promise<RunStatus | undefined> {
  const root = registry();
  try {
    const file = await verifyRunConnection(root, runId);
    if (!file) return;
    const status = await discover(file, runId);
    if (status && Array.isArray(status.issues) && Array.isArray(status.pauses))
      return status;
  } catch {
    // An exited or unavailable Run has no current snapshot.
  }
}
