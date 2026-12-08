import { renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CommitEvidence,
  PullRequestIdentity,
  RequiredCheck,
  PullRequestState,
  PullRequestMergeFacts,
} from "./run/contracts.ts";
import type { RunScope } from "./run/scope.ts";

export const checkpointVersion = 2;

export function executionCheckpointPath(
  directory: string,
  inputHash: string,
  number: number,
  documentation = false,
): string {
  return path.join(
    directory,
    "recovery",
    `${inputHash}-${documentation ? "document-" : ""}${number}.json`,
  );
}

export function sameRepositoryName(value: unknown, expected: string): boolean {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.toLowerCase() === expected.toLowerCase()
  );
}

export interface NativeSession {
  sessionid: string;
  resume: string;
}

export interface ExecutionResult {
  outcome: "committed" | "no_change";
  summary: string;
  commits: CommitEvidence[];
  findings_file: null;
}

export interface PRExecutionResult extends ExecutionResult {
  pr_title: string;
  pr_body: string;
}

export interface Invocation {
  invocation_id: string;
  path: string;
}

export interface ReviewResult {
  outcome: "passed" | "findings";
  summary: string;
  commits: [];
  findings_file: string | null;
}

export interface AssignmentSubmission {
  assignmentId: string;
  handoffPath: string;
  text: string;
}

export interface UncertainSubmission extends AssignmentSubmission {
  messageId: string;
  error: string;
}

export type FollowupKind = "recovery" | "correction";

export interface AssignmentBudget {
  recovery: number;
  correction: number;
  exhausted?: FollowupKind;
}

export interface SubmissionProgress {
  budget?: AssignmentBudget;
  uncertainSubmission?: UncertainSubmission;
}

export interface ProbeProgress extends SubmissionProgress {
  completed?: boolean;
  path: string;
  assignmentId?: string;
}

export interface StageProgress<R> extends SubmissionProgress {
  sessionid?: string;
  launchPending?: boolean;
  assignmentId?: string;
  resume?: string;
  probe?: ProbeProgress;
  invocation?: Invocation;
  pendingPrompt?: string;
  result?: R;
  superseded: string[];
}

export interface ReviewProgress extends StageProgress<ReviewResult> {
  round: number;
  base: string;
  head: string;
  findings: string;
  fix?: StageProgress<ExecutionResult>;
}

export interface OperationProgress {
  consumed: number;
  error: string;
  notBefore?: number;
}

export interface NoChangeProgress {
  assessment: PRExecutionResult;
  head: string;
  review?: StageProgress<ReviewResult> & { findings: string };
  fix?: StageProgress<PRExecutionResult>;
  delivery?: {
    phase: "pending_comment" | "commented" | "delivered";
    comment: string;
    closure?: { state: "closed"; stateReason: "completed" };
    deliveryLabels?: string[];
  };
}

export interface ReservationIdentity {
  issueId: string;
  repositoryId: string;
  labelId: string;
  runnerId: string;
}

export interface ImplementationProgress extends StageProgress<PRExecutionResult> {
  checkpoint_version: typeof checkpointVersion;
  run_scope: RunScope;
  operations?: Record<string, OperationProgress>;
  manualProbe?: ProbeProgress;
  reservation?: ReservationIdentity;
  purpose?: "documentation";
  noChangeClosure?: "pending" | "completed";
  noChange?: NoChangeProgress;
  ownership_id: string;
  run_arguments: readonly string[];
  input_hash: string;
  execution_id: string;
  project: string;
  repository: string;
  ticket: number;
  target_branch: string;
  worktree: string;
  branch: string;
  base: string;
  phase:
    | "reserved"
    | "worktree_created"
    | "probing"
    | "implementing"
    | "implementation_completed"
    | "documenting"
    | "documentation_completed"
    | "reviewing"
    | "review_completed"
    | "fixing_review"
    | "fix_review_completed"
    | "repairing_ci"
    | "ci_repair_completed"
    | "repairing_conflict"
    | "conflict_repair_completed"
    | "publication_eligible";
  roles: Partial<
    Record<"implement" | "review" | "documentation", NativeSession>
  >;
  pr_title?: string;
  pr_body?: string;
  reviews?: ReviewProgress[];
  publication?: PublicationProgress;
  cleanup?: { worktrees: string[]; files: string[] };
}

export interface PublicationProgress {
  phase:
    | "pending_push"
    | "pushed"
    | "pending_pr"
    | "pr_created"
    | "checks_ready"
    | "checks_failed"
    | "conflict_repair"
    | "pending_merge"
    | "merge_requested"
    | "merged"
    | "delivered";
  repositoryId: string;
  branch: string;
  targetBranch: string;
  headSha: string;
  title: string;
  body: string;
  commits: CommitEvidence[];
  pullRequest?: PullRequestIdentity;
  creationAttempted?: boolean;
  discoveryNotBefore?: number;
  checksDeadline?: number;
  checksStartedAt?: number;
  checks?: RequiredCheck[];
  checksState?: PullRequestMergeFacts;
  mergeDeadline?: number;
  mergeStartedAt?: number;
  merge?: PullRequestState;
  closure?: { state: "closed"; stateReason: "completed" };
  deliveryLabels?: string[];
  conflict?: string;
  ciRepair?: RepairBudget;
  conflictRepair?: RepairBudget;
}

export interface RepairBudget {
  consumed: number;
  generation: number;
  retryAuthorized?: boolean;
  attempts: RepairProgress[];
}

export interface RepairProgress extends StageProgress<ExecutionResult> {
  attempt_id: string;
  generation: number;
  worktree: string;
  branch: string;
  base: string;
  failedChecks: RequiredCheck[];
  targetBase?: string;
  conflict?: string;
  worktreeCreated?: boolean;
  counted?: boolean;
  verificationError?: string;
  pendingPush?: string;
  pushed?: boolean;
  actionsRerun?: {
    runId: string;
    previousAttempt: number;
    retryable?: true;
    failureAcknowledged?: true;
  };
  checksReconciled?: true;
}

export interface BatchProgress {
  checkpoint_version: typeof checkpointVersion;
  run_scope: RunScope;
  ownership_id: string;
  run_arguments: readonly string[];
  input_hash: string;
  repository: string;
  target_branch: string;
  tickets: number[];
  completed?: boolean;
  deliveredWork?: true;
  documentation?: string;
}

export interface MaintenanceProgress {
  checkpoint_version: typeof checkpointVersion;
  run_scope: RunScope;
  ownership_id: string;
  run_arguments: readonly string[];
  input_hash: string;
  repository: string;
  target_branch: string;
  phase: "scheduled" | "ticket_created" | "delivered" | "completed" | "skipped";
  creationAttempted?: boolean;
  ticket?: number;
  batch?: string;
}

function checkpointData(
  file: string,
  progress: ImplementationProgress | BatchProgress | MaintenanceProgress,
) {
  return {
    temp: `${file}.tmp`,
    text: `${JSON.stringify(progress, null, 2)}\n`,
  };
}

export async function saveProgress(
  file: string,
  progress: ImplementationProgress | BatchProgress | MaintenanceProgress,
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const { temp, text } = checkpointData(file, progress);
  await writeFile(temp, text);
  await rename(temp, file);
}

// Commit uncertainty in the admitted turn; the retryable checkpoint already created the directory.
export function saveDispatchProgress(
  file: string,
  progress: ImplementationProgress,
): undefined {
  const { temp, text } = checkpointData(file, progress);
  writeFileSync(temp, text);
  renameSync(temp, file);
}
