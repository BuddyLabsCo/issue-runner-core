/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import { promptAssignment } from "./prompt-assignment.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { executeCli } from "../../src/cli.ts";
import type { ImplementationProgress } from "../../src/recovery.ts";
import type { CreateTabOptions } from "../../src/terminal.ts";
import type {
  GitWorkspace,
  Ticket,
  Tracker,
  WorkspaceEvidence,
} from "../../src/run/contracts.ts";
import { createProject, validConfig } from "./cli-project.ts";
import {
  createCliDependencies,
  adapterModule,
  type TestTerminal,
} from "./cli-dependencies.ts";

export const deliveryCommand = ["run", "--project", "demo", "--issue", "50"];
export const implementationCommand = [...deliveryCommand, "--no-auto-merge"];

export const implementationCommit = {
  sha: "b".repeat(40),
  message: "feat: implement the Issue",
};

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export async function onlyRunId(directory: string): Promise<string> {
  const logs = path.join(directory, "logs");
  const files = await readdir(logs);
  assert.equal(files.length, 1);
  const first = (await readFile(path.join(logs, files[0]!), "utf8")).split(
    "\n",
  )[0]!;
  const { runId } = JSON.parse(first) as { runId: string };
  assert.ok(runId);
  return runId;
}

export async function implementationProgress(
  directory: string,
  ticket: number,
): Promise<ImplementationProgress> {
  const recovery = path.join(directory, "recovery");
  const files = (await readdir(recovery)).filter((file) =>
    file.endsWith(`-${ticket}.json`),
  );
  assert.equal(files.length, 1);
  return JSON.parse(
    await readFile(path.join(recovery, files[0]!), "utf8"),
  ) as ImplementationProgress;
}

export async function implementationRun(
  t: TestContext,
  config: typeof validConfig & {
    workflow?: { review?: boolean; maxReviewRounds?: number };
    platformAdapter?: Record<string, unknown>;
    agentRecoveryLimit?: number;
    handoffCorrectionLimit?: number;
  } = validConfig,
) {
  const { root, directory } = await createProject(t, {
    ...config,
    workflow: { review: false, ...config.workflow },
  });
  const deps = createCliDependencies(root);
  const controller = new AbortController();
  const state = {
    events: [] as string[],
    submissions: [] as {
      tab: object;
      text: string;
      chord?: string;
    }[],
    ticket: {
      number: 50,
      state: "open",
      stateReason: null,
      title: "Implement the Issue",
      body: "Accepted scope",
      labels: ["ready-for-agent"],
      assignees: [],
    } as Ticket,
    evidence: {
      worktree: "",
      branch: "",
      base: "a".repeat(40),
      clean: true,
      changed: true,
      commits: [],
    } as WorkspaceEvidence,
    expectedPath: "",
    agentEnvironments: [] as Readonly<Record<string, string>>[],
    tabOptions: [] as CreateTabOptions[],
    manualTabs: [] as {
      handle: object;
      options: CreateTabOptions;
      commands: string[];
    }[],
    closedTabs: [] as object[],
    sleeps: [] as number[],
    taskCount: 0,
    probeCount: 0,
    cleanup: [] as Parameters<GitWorkspace["cleanupWorktree"]>[0][],
    onProbe: async (assignment: Record<string, unknown>) => {
      await publish(String(assignment.path), {
        sessionid: "native/$&/$`/$'/session",
      });
    },
    onTask: async (file: string) => {
      state.evidence.commits = [implementationCommit];
      await publish(file, committed());
    },
    onCorrection: async (file: string) => {
      await publish(file, committed());
    },
    onSleep: async (ms: number) => {
      assert.ok(ms > 0);
    },
    onClose: async () => {
      /* Controlled by the scenario. */
    },
  };
  const snapshot = () => implementationProgress(directory, state.ticket.number);
  const terminal: TestTerminal = {
    ...deps.terminalPlugin,
    async createTab(options) {
      if (options.label.endsWith(" (manual)")) {
        const handle = {};
        state.manualTabs.push({ handle, options, commands: [] });
        return this.bindTab(handle, options);
      }
      state.events.push("open");
      state.tabOptions.push(options);
      state.agentEnvironments.push(options.env);
      return this.bindTab({}, options);
    },
    async execute(handle, command) {
      const manual = state.manualTabs.find((tab) => tab.handle === handle);
      if (manual) {
        manual.commands.push(command);
        return Object.values((await snapshot()).roles).find(
          (role) => role.resume === command,
        )?.sessionid;
      }
      return deps.terminalPlugin.execute.call(this, handle, command);
    },
    async onInput(tab, text, chord) {
      state.submissions.push({
        tab,
        text,
        ...(chord ? { chord } : {}),
      });
      state.events.push("submit");
      if (text.startsWith("Session Probe\n")) {
        state.probeCount += 1;
        const assignment = promptAssignment(text) as Record<string, unknown>;
        await state.onProbe(assignment);
      } else if (text.startsWith("Implementation assignment\n")) {
        state.taskCount += 1;
        state.expectedPath = (await snapshot()).invocation!.path;
        await state.onTask(state.expectedPath);
      } else if (text.startsWith("Correct the implementation handoff:")) {
        state.expectedPath = (await snapshot()).invocation!.path;
        await state.onCorrection(state.expectedPath);
      }
    },
    async closeTab(tab) {
      assert.match((await snapshot()).phase, /completed$/u);
      state.closedTabs.push(tab);
      state.events.push("close");
      await state.onClose();
    },
  };
  const dependencies = {
    ...deps,
    signal: controller.signal,
    terminalPlugin: terminal,
    adapter: adapterModule(terminal),
    tracker: {
      ...deps.tracker,
      async getTicket() {
        return structuredClone(state.ticket);
      },
      async listBlockersPage() {
        return { blockers: [] as Ticket[], nextPage: null as number | null };
      },
      async addLabel(_repo: string, _ticket: number, label: string) {
        state.events.push("reserve");
        state.ticket.labels!.push(label);
      },
      async addAssignee(_repo: string, _ticket: number, account: string) {
        state.ticket.assignees!.push(account);
      },
    },
    gitWorkspace: {
      ...deps.gitWorkspace,
      async cleanupWorktree(
        input: Parameters<GitWorkspace["cleanupWorktree"]>[0],
      ) {
        state.cleanup.push(input);
      },
      async fetchTargetBranch() {
        state.events.push("fetch");
        return "a".repeat(40);
      },
      async createWorktree(input: {
        worktree: string;
        branch: string;
        base: string;
      }) {
        state.events.push("worktree");
        state.evidence.worktree = input.worktree;
        state.evidence.branch = input.branch;
        await mkdir(input.worktree, { recursive: true });
      },
      async inspect(input: { base: string } = { base: state.evidence.base }) {
        state.events.push("verify");
        const evidence = structuredClone(state.evidence);
        const baseIndex = evidence.commits.findIndex(
          (commit) => commit.sha === input.base,
        );
        if (input.base !== evidence.base && baseIndex >= 0) {
          evidence.base = input.base;
          evidence.commits = evidence.commits.slice(baseIndex + 1);
        }
        return evidence;
      },
    },
    clock: {
      ...deps.clock,
      async sleep(ms: number) {
        state.sleeps.push(ms);
        await state.onSleep(ms);
      },
    },
  };
  dependencies.codeHost.readDeliveryIssue = async () =>
    structuredClone(state.ticket);
  return {
    state,
    dependencies,
    directory,
    controller,
    snapshot,
    run: () => executeCli(implementationCommand, dependencies),
  };
}

export function execution(ticket = 50) {
  return {
    outcome: "committed",
    summary: "Implemented and verified.",
    commits: [
      {
        ...implementationCommit,
        sha:
          ticket === 50
            ? implementationCommit.sha
            : ticket.toString(16).padStart(40, "b"),
      },
    ],
    findings_file: null,
  };
}

export function committed(ticket = 50) {
  return {
    ...execution(ticket),
    pr_title: `feat: [issue-${ticket}] implement${ticket === 50 ? " the Issue" : ""}`,
    pr_body: `Implement${ticket === 50 ? " the Issue" : ""}.\n\nCloses #${ticket}`,
  };
}

export async function publish(file: string, value: unknown) {
  await writeFile(`${file}.tmp`, JSON.stringify(value));
  await rename(`${file}.tmp`, file);
}

export function recordPostStartEligibilityReads(tracker: Tracker): string[] {
  const reads: string[] = [];
  let reserved = false;
  const reserve = tracker.reserveIssue.bind(tracker);
  const start = tracker.readIssueStart.bind(tracker);
  const ticket = tracker.getTicket.bind(tracker);
  const blockers = tracker.listBlockersPage.bind(tracker);
  tracker.reserveIssue = async (...args) => {
    const markers = await reserve(...args);
    reserved = true;
    return markers;
  };
  tracker.readIssueStart = (...args) => {
    if (reserved) reads.push("Issue start");
    return start(...args);
  };
  tracker.getTicket = (...args) => {
    if (reserved) reads.push("Issue");
    return ticket(...args);
  };
  tracker.listBlockersPage = (...args) => {
    if (reserved) reads.push("blockers");
    return blockers(...args);
  };
  return reads;
}
