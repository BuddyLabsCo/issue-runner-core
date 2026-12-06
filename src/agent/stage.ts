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
import { OperatorCancelled, TicketSkipped } from "../run/operations.ts";
import type { PlatformAdapter } from "../adapter.ts";
import { NativeConversation } from "./conversation.ts";
import { object, readHandoff } from "./handoff.ts";
import { isNativeSessionReference, nativeSession } from "./native-identity.ts";
import { renderPrompt } from "../prompts/load.ts";
import {
  probeInstructions,
  probeCorrectionInstructions,
  handoffCorrectionInstructions,
  resumeInstructions,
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
  adapter: PlatformAdapter;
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
  const conversation = new NativeConversation(input.adapter, signal);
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
  try {
    let opened = false;
    let expected = sessionid();
    const saveIdentity = (ref: unknown) => {
      if (
        !isNativeSessionReference(ref, progress, input.runId) ||
        (expected !== undefined && ref !== expected)
      )
        throw new Error(
          "unable to recover: Invalid native session identity: expected the actual native ref and exact resume identity",
        );
      const identity = nativeSession(profile, ref);
      if (repairRole) {
        stage.sessionid = identity.sessionid;
        stage.resume = identity.resume;
      } else progress.roles[role] = identity;
      delete stage.launchPending;
    };
    const open = async () => {
      if (opened) return;
      if (expected !== undefined) {
        const saved = repairRole ? stage : progress.roles[role];
        if (
          !isNativeSessionReference(expected, progress, input.runId) ||
          saved?.resume !== nativeSession(profile, expected).resume
        )
          throw new Error("unable to recover: native resume command changed");
      }
      if (stage.launchPending && expected === undefined)
        throw new Error(
          "unable to recover: previous Session launch is uncertain; retained resources require inspection",
        );
      stage.launchPending = true;
      await persist();
      let identity: unknown;
      try {
        identity = await conversation.open(
          {
            cwd: input.worktree ?? progress.worktree,
            label: `issue-${progress.ticket} ${(input.progressLabel ?? purpose).replace(/_/gu, " ").replace(/ round /u, " r")}`,
          },
          profile,
          expected,
        );
        opened = true;
        if (!repairRole && role !== "review") input.onPrimaryTab?.(true);
      } catch (error) {
        const reason = `Agent Session launch is uncertain: ${String(error)}`;
        operator.write(reason);
        signal?.throwIfAborted();
        throw new Error(`unable to recover: ${reason}`, { cause: error });
      }
      if (identity !== undefined) {
        saveIdentity(identity);
        await persist();
        return;
      }
      if (primaryExecution && !stage.invocation) progress.phase = "probing";
      // A resumed Session must also prove its identity when the Adapter cannot.
      if (stage.probe) stage.superseded.push(stage.probe.path);
      stage.probe = { path: assignment(`${purpose}-probe`) };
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
      const probeId = randomUUID();
      const submit = (text: string) => {
        const action = () => conversation.submit(text, probeId);
        return input.submitText ? input.submitText(action) : action();
      };
      await submit(prompt());
      for (;;) {
        conversation.check();
        const observed = await readHandoff(stage.probe.path);
        if (observed !== undefined) {
          let probe: Record<string, unknown>;
          try {
            probe = object(JSON.parse(observed.text) as unknown);
            if (Object.keys(probe).join(",") !== "sessionid")
              throw new Error("Probe requires actual native identity only");
          } catch (error) {
            const reason =
              error instanceof Error ? error.message : String(error);
            operator.write(
              `Invalid Probe: ${reason}; rejected handoff=${stage.probe.path}`,
            );
            stage.superseded.push(stage.probe.path);
            stage.probe = { path: assignment(`${purpose}-probe`) };
            await persist();
            await submit(prompt(reason));
            continue;
          }
          saveIdentity(probe.sessionid);
          await persist();
          return;
        }
        await sleep(250);
      }
    };
    // Reconcile an already published Probe before opening another Session.
    if (!expected && stage.probe) {
      const observed = await readHandoff(stage.probe.path);
      if (observed) {
        let probe: Record<string, unknown>;
        try {
          probe = object(JSON.parse(observed.text) as unknown);
          if (Object.keys(probe).join(",") !== "sessionid")
            throw new Error("Probe requires actual native identity only");
        } catch (error) {
          throw new Error("unable to recover: invalid native Probe", {
            cause: error,
          });
        }
        saveIdentity(probe.sessionid);
        expected = sessionid();
        await persist();
      }
    }
    if (!sessionid()) {
      await open();
    }
    const submitWork = async (text: string) => {
      await open();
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
      const submit = () =>
        conversation.submit(
          text,
          stage.assignmentId ?? stage.invocation!.invocation_id,
        );
      await (input.submitText ? input.submitText(submit) : submit());
      return true;
    };
    let resumeIfMissing = stage.invocation !== undefined;
    if (!stage.invocation) {
      stage.invocation = {
        invocation_id: randomUUID(),
        path: assignment(purpose),
      };
      stage.pendingPrompt = await input.task(stage.invocation.path);
    }
    stage.assignmentId ??= stage.invocation.invocation_id;
    progress.phase = phase;
    await persist();
    show(stage.invocation.path);
    for (;;) {
      signal?.throwIfAborted();
      if (opened) conversation.check();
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
          const reason = error instanceof Error ? error.message : String(error);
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
        stage.result = result;
        delete stage.pendingPrompt;
        progress.phase = completed;
        await persist();
        signal?.throwIfAborted();
        if (opened) {
          await input.closeTab(async () => {
            await conversation.close();
            if (!repairRole && role !== "review") input.onPrimaryTab?.(false);
          });
        }
        return;
      }
      await sleep(250);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("unable to recover"))
      operator.write(error.message);
    throw error;
  } finally {
    conversation.revoke();
  }
}
