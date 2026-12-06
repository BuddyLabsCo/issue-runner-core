import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { LoadedProject } from "../config.ts";
import type {
  ExecutionResult,
  ImplementationProgress,
  ReviewResult,
  StageProgress,
} from "../recovery.ts";
import type { Clock, OperatorIO, Ticket } from "../run/contracts.ts";
import type { TerminalConfirmations } from "../run/confirmations.ts";
import {
  OperatorCancelled,
  TicketSkipped,
  pauseForOperator,
} from "../run/operations.ts";
import type { TerminalPlugin, EnhancementModule } from "../terminal.ts";
import { NativeConversations, type ConversationTab } from "./conversation.ts";
import { nonempty, object, readHandoff } from "./handoff.ts";
import { nativeSession } from "./native-identity.ts";
import { renderPrompt } from "../prompts/load.ts";
import {
  probeInstructions,
  probeCorrectionInstructions,
  handoffCorrectionInstructions,
  resumeInstructions,
  recoveryInstructions,
  probeRecoveryInstructions,
} from "../prompts/session.ts";

export interface IssueStageContext {
  runId: string;
  loaded: LoadedProject;
  progress: ImplementationProgress;
  ticket: Ticket;
  persist: () => Promise<void>;
  beforeDispatch?: () => Promise<boolean>;
  closeTab: (close: () => Promise<void>) => Promise<void>;
  onPrimaryTab?: (open: boolean) => void;
  withEnvironment: <T>(
    action: (env: Readonly<Record<string, string>>) => Promise<T>,
  ) => Promise<T>;
  terminal: TerminalPlugin;
  enhancements?: Readonly<Record<string, EnhancementModule>>;
  confirmations?: TerminalConfirmations;
  submitText?: (action: () => Promise<void>) => Promise<void>;
  clock: Clock;
  operator: OperatorIO;
  signal?: AbortSignal;
}

const stageDetails = {
  documentation: {
    name: "documentation",
    phase: "documenting",
    completed: "documentation_completed",
  },
  implement: {
    name: "implementation",
    phase: "implementing",
    completed: "implementation_completed",
  },
  review: {
    name: "Review",
    phase: "reviewing",
    completed: "review_completed",
  },
  fix_review: {
    name: "Review fix",
    phase: "fixing_review",
    completed: "fix_review_completed",
  },
  conflict_repair: {
    name: "Conflict repair",
    phase: "repairing_conflict",
    completed: "conflict_repair_completed",
  },
  ci_repair: {
    name: "CI repair",
    phase: "repairing_ci",
    completed: "ci_repair_completed",
  },
} as const;

export async function runIssueStage<R extends ExecutionResult | ReviewResult>(
  input: IssueStageContext & {
    stage: StageProgress<R>;
    purpose:
      | "implement"
      | "documentation"
      | "review"
      | "fix_review"
      | "ci_repair"
      | "conflict_repair";
    worktree?: string;
    progressLabel?: string;
    task: (handoffPath: string) => string | Promise<string>;
    accept: (text: string) => Promise<R>;
  },
): Promise<void> {
  const { loaded, progress, stage, purpose, signal, clock, operator } = input;
  const role =
    purpose === "review"
      ? "review"
      : purpose === "documentation"
        ? "documentation"
        : "implement";
  const primaryExecution =
    purpose === "implement" || purpose === "documentation";
  const { name, phase, completed } = stageDetails[purpose];
  const repairRole =
    purpose === "ci_repair"
      ? "ciRepair"
      : purpose === "conflict_repair"
        ? "conflictRepair"
        : undefined;
  const profile = loaded.config.agents[repairRole ?? role]!;
  const sessionid = () =>
    repairRole ? stage.sessionid : progress.roles[role]?.sessionid;
  const conversations = new NativeConversations(
    input.terminal,
    signal,
    (message) => operator.write(message),
    input.submitText,
    input.confirmations,
  );
  const persist = input.persist;
  const assignment = (phase: string) =>
    path.join(
      loaded.directory,
      "handoffs",
      `${progress.ticket}-${phase}-${clock.now().toISOString().replace(/[:.]/gu, "")}-${randomUUID()}.json`,
    );
  const show = (file: string) =>
    operator.write(
      `Issue #${progress.ticket} ${input.progressLabel ?? purpose} sessionid=${sessionid()} handoff=${file}`,
    );
  const sleep = async (ms: number) => {
    signal?.throwIfAborted();
    await clock.sleep(ms);
    signal?.throwIfAborted();
  };
  await mkdir(path.join(loaded.directory, "handoffs"), { recursive: true });
  await input.withEnvironment(async (env) => {
    try {
      let tab: ConversationTab | undefined;
      const saveIdentity = (ref: unknown, expected?: string) => {
        if (
          !nonempty(ref) ||
          [
            input.runId,
            progress.execution_id,
            progress.ownership_id,
            "latest",
            "last",
          ].includes(ref) ||
          (expected !== undefined && ref !== expected)
        )
          throw new Error(
            "Invalid native session identity: expected the actual native ref and exact resume identity",
          );
        const identity = nativeSession(profile, ref);
        if (repairRole) {
          stage.sessionid = identity.sessionid;
          stage.agent = identity.agent;
          stage.resume = identity.resume;
        } else progress.roles[role] = identity;
      };
      const open = async () => {
        if (!repairRole && role !== "review") input.onPrimaryTab?.(true);
        tab ??= await conversations.create(
          {
            cwd: input.worktree ?? progress.worktree,
            env,
            label: `issue-${progress.ticket} ${(input.progressLabel ?? purpose).replace(/_/gu, " ").replace(/ round /u, " r")}`,
            submitKey: profile.submitKey ?? "Enter",
            ...(signal ? { signal } : {}),
          },
          input.enhancements?.[profile.agent],
          loaded.config.terminalPlugins.enhancements,
        );
        const expected = sessionid();
        if (expected !== undefined) saveIdentity(expected, expected);
        let identity: unknown;
        for (;;) {
          try {
            identity = await conversations.ready(tab, profile, expected, () =>
              sleep(loaded.config.terminalPlugins.agentStartDelay * 1000),
            );
            break;
          } catch (error) {
            signal?.throwIfAborted();
            if (
              error instanceof OperatorCancelled ||
              error instanceof TicketSkipped
            )
              throw error;
            await pauseForOperator(
              operator,
              `Agent readiness failed: ${error instanceof Error ? error.message : String(error)}`,
              signal,
              true,
            );
          }
        }
        if (input.enhancements?.[profile.agent] || identity !== undefined) {
          saveIdentity(identity, expected);
          if (expected === undefined) await persist();
        }
        signal?.throwIfAborted();
        return tab;
      };
      // A readable Probe handoff is observed before opening a tab.
      if (
        !sessionid() &&
        !(stage.probe && (await readHandoff(stage.probe.path)))
      )
        await open();
      const submitWork = async (text: string) => {
        const tab = await open();
        const pending = stage.pendingPrompt;
        let allowed = false;
        try {
          if (pending !== undefined) {
            // An interrupted transport attempt must not blindly replay the prompt.
            delete stage.pendingPrompt;
            await persist();
          }
          const permitted =
            !input.beforeDispatch || (await input.beforeDispatch());
          signal?.throwIfAborted();
          allowed = permitted;
        } finally {
          if (!allowed && pending !== undefined) {
            stage.pendingPrompt = pending;
            await persist();
          }
        }
        if (!allowed) return false;
        await conversations.submit(tab, text, {
          expectedFile: stage.invocation!.path,
          recoveryText: renderPrompt(recoveryInstructions, {
            name,
            path: JSON.stringify(stage.invocation!.path),
          }),
        });
        return true;
      };
      const submitProbe = async (text: string) => {
        const tab = await open();
        if (sessionid()) return;
        await conversations.submit(tab, text, {
          expectedFile: stage.probe!.path,
          recoveryText: renderPrompt(probeRecoveryInstructions, {
            temporary: JSON.stringify(`${stage.probe!.path}.tmp`),
            path: JSON.stringify(stage.probe!.path),
          }),
        });
      };
      if (!sessionid()) {
        stage.probe ??= { path: assignment(`${purpose}-probe`) };
        if (primaryExecution) progress.phase = "probing";
        await persist();
        const prompt = (error?: string) =>
          renderPrompt(probeInstructions, {
            correction: error
              ? renderPrompt(probeCorrectionInstructions, { reason: error })
              : "",
            issue: String(progress.ticket),
            temporary: JSON.stringify(`${stage.probe!.path}.tmp`),
            path: JSON.stringify(stage.probe!.path),
          });
        if (
          (purpose !== "documentation" && !repairRole) ||
          !(await readHandoff(stage.probe.path))
        )
          await submitProbe(prompt());
        while (!sessionid()) {
          signal?.throwIfAborted();
          if (tab) conversations.check(tab);
          const observed = await readHandoff(stage.probe.path);
          if (observed !== undefined) {
            try {
              const probe = object(JSON.parse(observed.text) as unknown);
              if (Object.keys(probe).join(",") !== "sessionid")
                throw new Error("Probe requires actual native identity only");
              try {
                saveIdentity(probe.sessionid);
              } catch (error) {
                throw new Error("Probe requires actual native identity", {
                  cause: error,
                });
              }
            } catch (error) {
              const reason =
                error instanceof Error ? error.message : String(error);
              if (!tab)
                throw new Error(
                  `unable to recover: invalid native ${name} Probe: ${reason}`,
                  { cause: error },
                );
              operator.write(
                `Invalid Probe: ${reason}. Correct the Probe in the native conversation; rejected handoff=${stage.probe.path}`,
              );
              stage.superseded.push(stage.probe.path);
              stage.probe = {
                path: assignment(`${purpose}-probe`),
              };
              await persist();
              await submitProbe(prompt(reason));
              continue;
            }
            if (tab) await conversations.complete(tab);
            await persist();
            break;
          }
          await sleep(250);
        }
      }
      let resumeIfMissing = stage.invocation !== undefined;
      if (!stage.invocation) {
        stage.invocation = {
          invocation_id: randomUUID(),
          path: assignment(purpose),
        };
        stage.pendingPrompt = await input.task(stage.invocation.path);
      }
      progress.phase = phase;
      await persist();
      show(stage.invocation.path);
      for (;;) {
        signal?.throwIfAborted();
        if (tab) conversations.check(tab);
        const observed = await readHandoff(stage.invocation.path);
        if (observed === undefined && stage.pendingPrompt !== undefined) {
          if (!(await submitWork(stage.pendingPrompt))) return;
          resumeIfMissing = false;
          continue;
        }
        if (
          resumeIfMissing &&
          observed === undefined &&
          !(await submitWork(resumeInstructions))
        )
          return;
        resumeIfMissing = false;
        if (observed !== undefined) {
          let result;
          try {
            result = await input.accept(observed.text);
            signal?.throwIfAborted();
          } catch (error) {
            signal?.throwIfAborted();
            if (
              error instanceof OperatorCancelled ||
              error instanceof TicketSkipped
            )
              throw error;
            const reason =
              error instanceof Error ? error.message : String(error);
            operator.write(`Invalid ${name} handoff: ${reason}`);
            stage.superseded.push(stage.invocation.path);
            stage.invocation = {
              invocation_id: randomUUID(),
              path: assignment(purpose),
            };
            stage.pendingPrompt = renderPrompt(handoffCorrectionInstructions, {
              name,
              reason,
              path: JSON.stringify(stage.invocation.path),
            });
            await persist();
            show(stage.invocation.path);
            continue;
          }
          if (tab) await conversations.complete(tab);
          stage.result = result;
          delete stage.pendingPrompt;
          progress.phase = completed;
          await persist();
          signal?.throwIfAborted();
          if (tab) {
            const owned = tab;
            await input.closeTab(async () => {
              await conversations.close(owned);
              if (!repairRole && role !== "review") input.onPrimaryTab?.(false);
            });
          }
          return;
        }
        await sleep(250);
      }
    } finally {
      await conversations.stopAll();
    }
  });
}
