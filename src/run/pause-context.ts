import type { runStandalone } from "./standalone.ts";
import { scopeOperator } from "./operations.ts";
import type { IssueContext, PauseDetails } from "../adapter.ts";
import {
  executionCheckpointPath,
  type ImplementationProgress,
  type RepairProgress,
  type StageProgress,
} from "../recovery.ts";
import { stageDetails, stageForPhase } from "../agent/stage.ts";

export interface RepairPauseContext {
  progress: ImplementationProgress;
  stage: "ci_repair" | "conflict_repair";
  repair: RepairProgress;
}

export function issuePauseContext(
  number: number,
  progress?: ImplementationProgress,
  activeRepair?: RepairPauseContext,
): {
  issue: IssueContext;
  references: Pick<PauseDetails, "pullRequest" | "handoffPath">;
} {
  const issue: IssueContext = { issueNumber: number };
  if (!progress) return { issue, references: {} };
  issue.executionId = progress.execution_id;
  issue.worktree = progress.worktree;
  const stage = activeRepair?.stage ?? stageForPhase(progress);
  let active: StageProgress<unknown> | undefined = progress;
  let native = progress.roles[progress.purpose ?? "implement"]?.sessionid;
  switch (stage) {
    case "ci_repair":
    case "conflict_repair": {
      const repair =
        activeRepair?.repair ??
        progress.publication?.[
          stage === "ci_repair" ? "ciRepair" : "conflictRepair"
        ]?.attempts.at(-1);
      active = repair;
      native = repair?.sessionid;
      if (repair) issue.worktree = repair.worktree;
      break;
    }
    case "review":
      active = progress.noChange?.review ?? progress.reviews?.at(-1);
      native = progress.roles.review?.sessionid;
      break;
    case "fix_review":
      active = progress.noChange?.fix ?? progress.reviews?.at(-1)?.fix;
      break;
  }
  if (stage) {
    issue.stage = stage;
    if (native) issue.nativeSessionReference = native;
    const assignmentId = active?.assignmentId ?? active?.probe?.assignmentId;
    if (assignmentId) issue.assignmentId = assignmentId;
  }
  const pr = progress.publication?.pullRequest;
  const handoffPath = active?.invocation?.path ?? active?.probe?.path;
  return {
    issue,
    references: {
      ...(pr
        ? {
            pullRequest: {
              number: pr.number,
              url: pr.url,
              title: progress.publication!.title,
            },
          }
        : {}),
      ...(handoffPath ? { handoffPath } : {}),
    },
  };
}

export function scopeIssue(
  input: Parameters<typeof runStandalone>[0],
): Parameters<typeof runStandalone>[0] {
  const { context, number } = input;
  const current = () =>
    context.retained?.get(
      executionCheckpointPath(
        input.loaded.directory,
        context.inputHash,
        number,
        input.documentation,
      ),
    );
  let repairContext: RepairPauseContext | undefined;
  const pauseContext = () => {
    const progress = current();
    return issuePauseContext(
      number,
      progress,
      repairContext?.progress === progress ? repairContext : undefined,
    );
  };
  const operator = scopeOperator(
    context.operator,
    input.documentation
      ? "the current Documentation Maintenance occurrence"
      : `Issue #${number}`,
    () => {
      const p = current();
      const phase =
        repairContext && repairContext.progress === p
          ? stageDetails[repairContext.stage].phase
          : p?.phase;
      return `Issue #${number} ${phase ?? (input.documentation ? "documentation" : "implement")}${p?.publication ? ` publication ${p.publication.phase}` : ""}`;
    },
    () => ({
      kind: "issue",
      issue: pauseContext().issue,
    }),
    () => pauseContext().references,
  );
  return {
    ...input,
    context: {
      ...context,
      operator,
      setRepairPauseContext: (value) => {
        repairContext = value;
        if (value) context.progress?.repairs.set(number, value);
        else context.progress?.repairs.delete(number);
      },
      advance: (action) =>
        operator.advance ? operator.advance(action) : action(),
    },
    read: (operation, target, action, settings) =>
      input.read(operation, target, action, { operator, ...settings }),
  };
}
