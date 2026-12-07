import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { cac } from "cac";
import { initializeProject, loadProject } from "./config.ts";
import { AuditLog } from "./audit.ts";
import { GitHubTracker } from "./adapters/github-tracker.ts";
import { GitHubCodeHost } from "./adapters/github-code-host.ts";
import { runMcp } from "./adapters/mcp.ts";
import { registerLiveRun } from "./adapters/run-registry.ts";
import { TerminalOperator } from "./adapters/terminal.ts";
import { LocalGitWorkspace } from "./adapters/git-workspace.ts";
import {
  adapterContractVersion,
  type PlatformAdapter,
  type RunStatus,
} from "./adapter.ts";
import { cancellableOperation } from "./run/operations.ts";
import type {
  Tracker,
  CodeHost,
  GitWorkspace,
  Clock,
  OperatorIO,
} from "./run/contracts.ts";
import type { CliOptions } from "./cli-entry.ts";
import {
  runProject,
  liveRunIdentity,
  type RunOptions,
  type RunSummary,
} from "./run/run.ts";
import { RunProgress } from "./run/status.ts";
import { TerminalConfirmations } from "./run/confirmations.ts";
import { renderRunReport } from "./run/report.ts";
import {
  OperatorCancelled,
  serializeOperator,
  supervisedAuditWrite,
} from "./run/operations.ts";

export interface CliDependencies extends CliOptions {
  launchDirectory: string;
  operator: OperatorIO;
  clock?: Clock;
  tracker?: Tracker;
  codeHost?: CodeHost;
  gitWorkspace?: GitWorkspace;
  signal?: AbortSignal;
  waitForExit?(signal: AbortSignal): Promise<void>;
  registerRun?: typeof registerLiveRun;
  onPauseControl?(control: TerminalConfirmations): void;
}

export async function launchCli(
  options: CliOptions,
  workflow: Pick<
    CliDependencies,
    "tracker" | "codeHost" | "gitWorkspace" | "clock"
  > = {},
): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "mcp") {
    if (argv.length !== 1) {
      console.error(`Startup failed: usage: ${options.commandName} mcp`);
      process.exitCode = 1;
      return;
    }
    await runMcp();
    return;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const operator = new TerminalOperator(controller.signal);
  try {
    const result = await executeCli(argv, {
      ...options,
      ...workflow,
      launchDirectory: process.cwd(),
      operator,
      waitForExit: (signal) => operator.waitForExit(signal),
      signal: controller.signal,
      registerRun: registerLiveRun,
    });
    process.exitCode = result.exitCode;
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}

export interface CliResult {
  exitCode: number;
  summary: RunSummary;
  logPath: string | null;
}

const usage = (
  commandName: string,
) => `usage: ${commandName} <command> [options]

Commands:
  mcp                           Discover live Runs through stdio MCP
  init --project <project-key>  Create config.yaml and three Project prompts
  run --project <project-key> (--parent <number> | --issue [<number>] | --document)

Project configuration: <launch directory>/<project-key>/config.yaml
Edit <project-key>/config.yaml and prompts/ before the first Run.
Run ${commandName} run --help for scope constraints.`;

const runHelp = (
  commandName: string,
) => `usage: ${commandName} run --project <project-key> (--parent <number> | --issue [<number>] | --document)

Exactly one of --parent, --issue, or --document is required.
--issue without a number uses the configured issueList.
--no-auto-merge applies only to --issue <number> or --document, and accepts no value.
--issue runs selected Issues through verified implementation, independent Review,
and required fixes in their original native conversations.
Runner owns publication and integration after verification.
--no-auto-merge retains CI-ready unmerged work and exits nonzero.

Example: ${commandName} run --project my-project --parent 42`;

const initHelp = (
  commandName: string,
) => `usage: ${commandName} init --project <project-key>

Creates <launch directory>/<project-key>/config.yaml and:
  prompts/implement.md
  prompts/review.md
  prompts/documentation.md

Project keys name one child using letters, digits, dot, underscore, or hyphen.
Existing destinations are refused. No credentials or plugin are needed.
Replace repository, checkout, targetBranch, and every
Agent start/resume command. Edit the three repository-specific prompts.
Configure the Git identity and access plus gh authentication as a normal user for Runner and Agents.
Then run ${commandName} run --project <project-key> --parent <number>.`;

function result(
  exitCode: number,
  project = "unknown",
  failure?: string,
): CliResult {
  return {
    exitCode,
    summary: {
      outcome: exitCode === 0 ? "no_work" : "failed",
      project,
      parentTicket: 0,
      targetBranch: "unresolved",
      ...(failure ? { failure } : {}),
    },
    logPath: null,
  };
}

function parseArguments(argv: string[], commandName: string): RunOptions {
  const cli = cac(commandName);
  cli
    .command("run")
    .option("--project <project>", "Project key")
    .option("--parent <ticket>", "Parent Ticket number")
    .option("--issue [ticket]", "Standalone Issue number")
    .option("--document", "Documentation Maintenance")
    .option("--auto-merge", "Merge after CI readiness")
    .option("--no-auto-merge", "Retain CI-ready work")
    .action(() => undefined);
  cli.parse(["node", commandName, ...argv]);
  const options = cli.options as Record<string, unknown>;
  if (cli.args.length || typeof options.project !== "string")
    throw new Error(
      `usage: ${commandName} run --project <project-key> (--parent <number> | --issue [<number>] | --document)`,
    );
  const selectors = [
    options.parent !== undefined,
    options.issue !== undefined,
    options.document === true,
  ];
  if (selectors.filter(Boolean).length !== 1)
    throw new Error(runHelp(commandName));
  if (argv.includes("--auto-merge") && argv.includes("--no-auto-merge"))
    throw new Error("auto-merge flags are mutually exclusive");
  if (typeof options.autoMerge !== "boolean")
    throw new Error("auto-merge flags do not accept a value");
  const ticket = (value: unknown): number | undefined => {
    if (value === undefined || value === true) return undefined;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new Error("a positive Parent Ticket or issue number is required");
    return number;
  };
  const parentTicket = ticket(options.parent);
  const issueTicket = ticket(options.issue);
  if (selectors[0] && parentTicket === undefined)
    throw new Error("a Parent Ticket number is required");
  if (
    (argv.includes("--auto-merge") || argv.includes("--no-auto-merge")) &&
    issueTicket === undefined &&
    !selectors[2]
  )
    throw new Error(
      "auto-merge flags require a value-bearing --issue or --document",
    );
  return {
    project: options.project,
    selector: selectors[0] ? "parent" : selectors[1] ? "issue" : "document",
    ...(parentTicket === undefined ? {} : { parentTicket }),
    ...(issueTicket === undefined ? {} : { issueTicket }),
    autoMerge: options.autoMerge,
  };
}

export async function executeCli(
  argv: string[],
  dependencies: CliDependencies,
): Promise<CliResult> {
  const { commandName, commandVersion } = dependencies;
  const command = argv[0];
  if (command === "--version" || command === "-v") {
    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    dependencies.operator.write(
      `${commandName} ${commandVersion} (core ${manifest.version})`,
    );
    return result(0);
  }
  if (
    !command ||
    command === "--help" ||
    command === "-h" ||
    (["run", "init"].includes(command) &&
      argv.some((arg) => arg === "--help" || arg === "-h"))
  ) {
    const help =
      command === "run" ? runHelp : command === "init" ? initHelp : usage;
    dependencies.operator.write(help(commandName));
    return result(0);
  }
  if (command === "init") {
    try {
      const cli = cac(commandName);
      cli
        .command("init")
        .option("--project <project>", "Project key")
        .action(() => undefined);
      cli.parse(["node", commandName, ...argv]);
      const { project } = cli.options as { project?: unknown };
      if (typeof project !== "string" || cli.args.length > 0)
        throw new Error(`usage: ${commandName} init --project <project-key>`);
      const directory = await initializeProject(
        dependencies.launchDirectory,
        project,
      );
      dependencies.operator.write(
        `Initialized Project at ${directory}. Edit config.yaml and prompts/, configure Git and gh authentication, then run ${commandName} run --project ${project} --parent <number>.`,
      );
      return result(0, project);
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error);
      dependencies.operator.write(
        `Startup failed (${commandName}): ${failure}`,
      );
      return result(1, "unknown", failure);
    }
  }
  if (command === "run") return executeRun(argv, dependencies);
  dependencies.operator.write(`Startup failed: ${usage(commandName)}`);
  return result(1, "unknown", usage(commandName));
}

export async function executeRun(
  argv: string[],
  dependencies: CliDependencies,
): Promise<CliResult> {
  let project = "unknown";
  let logPath: string | null = null;
  let parentTicket = 0;
  let targetBranch = "unresolved";
  let summary: RunSummary | undefined;
  let runId: string | undefined;
  let adapter: PlatformAdapter | undefined;
  let confirmations: TerminalConfirmations | undefined;
  let unregister: (() => Promise<void>) | undefined;
  let finished = false;
  let completeSnapshot: ((summary: RunSummary) => void) | undefined;
  let disposed = false;
  const dispose = async () => {
    if (disposed || typeof adapter?.dispose !== "function") return;
    disposed = true;
    try {
      await adapter.dispose();
    } catch (error) {
      dependencies.operator.write(
        `Platform Adapter disposal failed: ${String(error)}`,
      );
    }
  };
  try {
    dependencies.signal?.throwIfAborted();
    const options = parseArguments(argv, dependencies.commandName);
    project = options.project;
    parentTicket = options.parentTicket ?? options.issueTicket ?? 0;
    const loaded = await loadProject(dependencies.launchDirectory, project, {
      ...(options.selector === "document"
        ? { requireDocumentationMaintenance: true }
        : {}),
    });
    if (
      options.selector === "issue" &&
      options.issueTicket === undefined &&
      !loaded.config.issueList.length
    )
      throw new Error("issueList must not be empty for value-less --issue");
    targetBranch = loaded.config.targetBranch ?? "unresolved";
    const module = dependencies.adapter;
    if (module?.contractVersion !== adapterContractVersion)
      throw new Error("Platform Adapter requires contractVersion 1");
    if (typeof module.createPlatformAdapter !== "function")
      throw new Error(
        "Platform Adapter requires createPlatformAdapter(config) factory",
      );
    const initializing = Promise.resolve().then(async () => {
      dependencies.signal?.throwIfAborted();
      adapter = await module.createPlatformAdapter(
        loaded.config.platformAdapter,
      );
      if (finished) await dispose();
      return adapter;
    });
    void initializing.catch((error: unknown) => {
      if (finished)
        dependencies.operator.write(
          `Late Platform Adapter initialization failed: ${String(error)}`,
        );
    });
    const instance = dependencies.signal
      ? await cancellableOperation(() => initializing, dependencies.signal)
      : await initializing;
    if (
      !instance ||
      typeof instance !== "object" ||
      [
        "startSession",
        "resumeSession",
        "sendMessage",
        "closeSession",
        "dispose",
      ].some((method) => typeof Reflect.get(instance, method) !== "function") ||
      ["subscribeSessionEvents", "onCoreNotification"].some(
        (method) =>
          Reflect.has(instance, method) &&
          typeof Reflect.get(instance, method) !== "function",
      )
    )
      throw new Error(
        "Invalid Platform Adapter: required and provided optional methods must be callable",
      );
    dependencies.signal?.throwIfAborted();
    const clock = dependencies.clock ?? {
      now: () => new Date(),
      sleep: (ms: number, signal = dependencies.signal) =>
        delay(ms, undefined, signal ? { signal } : {}),
    };
    const liveRunId = (runId = randomUUID());
    const timestamp = clock.now().toISOString();
    const audit = new AuditLog(
      loaded.directory,
      timestamp,
      parentTicket,
      liveRunId,
    );
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      ...(dependencies.signal ? [dependencies.signal] : []),
    ]);
    confirmations = new TerminalConfirmations(
      dependencies.operator,
      signal,
      liveRunId,
      () => controller.abort(new OperatorCancelled("operator cancelled")),
    );
    const operator = serializeOperator(
      dependencies.operator,
      controller,
      signal,
      confirmations,
      { clock, logPath: audit.path },
    );
    const identity = liveRunIdentity(
      options,
      loaded.config.repository,
      liveRunId,
      timestamp,
    );
    const progress = new RunProgress();
    if (options.selector === "issue")
      for (const number of options.issueTicket === undefined
        ? loaded.config.issueList
        : [options.issueTicket])
        progress.discover(number);
    if (loaded.config.targetBranch)
      identity.targetBranch = loaded.config.targetBranch;
    const control = confirmations;
    let finalSnapshot: RunStatus | undefined;
    completeSnapshot = (summary) => {
      finalSnapshot = progress.snapshot(identity, control, logPath, {
        summary,
        finishedAt: clock.now().toISOString(),
      });
    };
    unregister = await dependencies.registerRun?.(
      () => finalSnapshot ?? progress.snapshot(identity, control, logPath),
      control,
    );
    dependencies.onPauseControl?.(confirmations);
    await supervisedAuditWrite(() => audit.create(), operator, signal);
    logPath = audit.path;
    const runSummary = await runProject(
      options,
      loaded,
      dependencies.tracker ?? new GitHubTracker(),
      dependencies.codeHost ?? new GitHubCodeHost(),
      {
        audit,
        progress,
        runId: liveRunId,
        runArguments: [...argv],
        onTargetBranch: (branch) => {
          identity.targetBranch = branch;
        },
        clock,
        operator,
        controller,
        confirmations,
        git: dependencies.gitWorkspace ?? new LocalGitWorkspace(),
        adapter: instance,
        signal,
      },
    );
    summary = runSummary;
    targetBranch = runSummary.targetBranch;
    const writeFinal = () =>
      audit.append({
        timestamp: clock.now().toISOString(),
        runId: liveRunId,
        project,
        parentTicket: runSummary.parentTicket,
        phase: "complete",
        operation: "run",
        target: runSummary.targetBranch,
        attempt: 1,
        result: runSummary.outcome,
        error: null,
      });
    if (!signal.aborted)
      await supervisedAuditWrite(writeFinal, operator, signal);
    else if (!dependencies.signal?.aborted) {
      // Cancellation or a shared fault has invalidated all further Pauses.
      await writeFinal().catch((error: unknown) =>
        operator.write(`Final audit write failed: ${String(error)}`),
      );
    }
    dependencies.operator.write(renderRunReport(runSummary));
    return {
      exitCode: ["succeeded", "no_work"].includes(runSummary.outcome) ? 0 : 1,
      summary: runSummary,
      logPath: audit.path,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const cancelled =
      error instanceof OperatorCancelled ||
      dependencies.signal?.aborted === true;
    const failed: RunSummary = {
      ...summary,
      ...(runId ? { runId } : {}),
      outcome: cancelled ? "cancelled" : "failed",
      project,
      parentTicket,
      targetBranch,
      failure: reason,
    };
    dependencies.operator.write(
      logPath
        ? renderRunReport(failed)
        : `Startup ${cancelled ? "cancelled" : "failed"} (${dependencies.commandName}): ${reason.replace(/\s+/gu, " ").trim()}`,
    );
    summary = failed;
    return { exitCode: 1, summary: failed, logPath };
  } finally {
    const cancelled =
      summary?.outcome === "cancelled" || dependencies.signal?.aborted;
    confirmations?.finish(cancelled);
    finished = true;
    try {
      if (unregister && summary && !cancelled) {
        completeSnapshot?.(summary);
        await dependencies.waitForExit?.(confirmations!.exitSignal);
      }
    } finally {
      await dispose();
      await unregister?.().catch(() =>
        dependencies.operator.write("Live Run registry cleanup failed"),
      );
    }
  }
}
