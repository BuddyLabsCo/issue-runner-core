import path from "node:path";
import type { runStandalone } from "./standalone.ts";
import { scopeOperator } from "./operations.ts";
import type { IssueContext, PauseDetails, Stage } from "../adapter.ts";
import type { ImplementationProgress, StageProgress } from "../recovery.ts";

export function issuePauseContext(
  number: number,
  progress?: ImplementationProgress,
): {
  issue: IssueContext;
  references: Pick<PauseDetails, "pullRequest" | "handoffPath">;
} {
  const issue: IssueContext = { issueNumber: number };
  if (!progress) return { issue, references: {} };
  issue.executionId = progress.execution_id;
  issue.worktree = progress.worktree;
  const stages: Partial<Record<ImplementationProgress["phase"], Stage>> = {
    probing: progress.purpose ?? "implement",
    implementing: "implement",
    implementation_completed: "implement",
    documenting: "documentation",
    documentation_completed: "documentation",
    reviewing: "review",
    review_completed: "review",
    fixing_review: "fix_review",
    fix_review_completed: "fix_review",
    repairing_ci: "ci_repair",
    ci_repair_completed: "ci_repair",
    repairing_conflict: "conflict_repair",
    conflict_repair_completed: "conflict_repair",
  };
  const stage = stages[progress.phase];
  const repair =
    stage === "ci_repair"
      ? progress.publication?.ciRepair?.attempts.at(-1)
      : stage === "conflict_repair"
        ? progress.publication?.conflictRepair?.attempts.at(-1)
        : undefined;
  const active: StageProgress<unknown> | undefined =
    repair ??
    (stage === "review"
      ? (progress.noChange?.review ?? progress.reviews?.at(-1))
      : stage === "fix_review"
        ? (progress.noChange?.fix ?? progress.reviews?.at(-1)?.fix)
        : progress);
  if (stage) {
    issue.stage = stage;
    const native =
      repair?.sessionid ??
      progress.roles[
        stage === "review" ? "review" : (progress.purpose ?? "implement")
      ]?.sessionid;
    if (native) issue.nativeSessionReference = native;
    if (active?.assignmentId) issue.assignmentId = active.assignmentId;
    if (repair) issue.worktree = repair.worktree;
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
      path.join(
        input.loaded.directory,
        "recovery",
        `${context.inputHash}-${input.documentation ? "document-" : ""}${number}.json`,
      ),
    );
  const operator = scopeOperator(
    context.operator,
    input.documentation
      ? "the current Documentation Maintenance occurrence"
      : `Issue #${number}`,
    () => {
      const p = current();
      return `Issue #${number} ${p?.phase ?? (input.documentation ? "documentation" : "implement")}${p?.publication ? ` publication ${p.publication.phase}` : ""}`;
    },
    () => ({
      kind: "issue",
      issue: issuePauseContext(number, current()).issue,
    }),
    () => issuePauseContext(number, current()).references,
  );
  return {
    ...input,
    context: {
      ...context,
      operator,
      advance: (action) =>
        operator.advance ? operator.advance(action) : action(),
    },
    read: (operation, target, action, settings) =>
      input.read(operation, target, action, { operator, ...settings }),
  };
}
