// IDs are nonempty strings, Issue numbers are positive safe integers,
// and times use ISO 8601 UTC.
export type RunId = string; // Unique per live CLI invocation, including restart.
export type ExecutionId = string; // One Issue execution within a Run.
export type AssignmentId = string; // Core request with an expected Handoff.
export type MessageId = string; // Unique Core message submission.
export type PauseId = string; // Unique per Pause, never reused within a Run.
export type NativeSessionReference = string; // Persistable native conversation ID.
export type SessionHandle = object; // Adapter-owned live target held in memory.

export type Stage =
  | "implement"
  | "review"
  | "fix_review"
  | "ci_repair"
  | "conflict_repair"
  | "documentation";

// Requested CLI work selection.
export type RunSelection =
  | { kind: "parent"; issueNumber: number }
  | { kind: "issue"; issueNumber?: number } // Omit to use configured issueList.
  | { kind: "document" }; // Core creates or restores the Maintenance Ticket.

export interface RunIdentity {
  runId: RunId;
  project: string;
  repository: string;
  selection: RunSelection;
  targetBranch?: string; // Omit until resolved during Run initialization.
  autoMerge: boolean;
  startedAt: string; // ISO 8601 UTC.
}

// Include available, applicable facts.
export interface IssueContext {
  issueNumber: number;
  executionId?: ExecutionId;
  stage?: Stage;
  assignmentId?: AssignmentId;
  worktree?: string; // Worktree for the current Issue phase.
  nativeSessionReference?: NativeSessionReference;
}

export type WorkScope =
  { kind: "run" } | { kind: "issue"; issue: IssueContext };

export const adapterContractVersion = 1 as const; // Independent of npm version.

export type PlatformAdapterConfig = Readonly<Record<string, unknown>>;

export interface PlatformAdapterModule {
  readonly contractVersion: typeof adapterContractVersion;
  // One instance per Run. Core validates version before invoking this factory.
  // Validate platform settings and native context; clean up untransferred
  // resources on failure. Core validates methods before workflow effects.
  // Validate each provided optional method.
  createPlatformAdapter(
    config: PlatformAdapterConfig, // platformAdapter mapping; defaults to {}.
  ): Promise<PlatformAdapter>;
}

export interface SessionOptions {
  command: string; // Full start command or expanded resume command.
  cwd: string; // Absolute, existing stage work directory.
  label: string; // Display name.
  signal: AbortSignal; // Run cancellation plus Session revocation.
}

export interface ResumeSessionOptions extends SessionOptions {
  nativeSessionReference: NativeSessionReference; // Exact saved reference.
}

export interface OpenedSession {
  handle: SessionHandle; // Unique owned live target.
  nativeSessionReference?: NativeSessionReference; // Actual ID if reliable.
}

export interface AgentMessage {
  messageId: MessageId; // Fresh ID for this submission.
  assignmentId: AssignmentId; // Stable across messages for the same Assignment.
  text: string; // Complete prompt, correction, or recovery message.
}

export interface PlatformAdapter {
  // Open a new owned Session; resolve when ready to receive input.
  startSession(options: SessionOptions): Promise<OpenedSession>;
  // Restore the exact conversation; resolve when ready for input.
  resumeSession(options: ResumeSessionOptions): Promise<OpenedSession>;
  // Accept submissions independently of input_ready.
  // Resolve on acknowledged submission; throw immediately on uncertain delivery.
  // Preserve the LF-normalized text supplied by Core.
  sendMessage(handle: SessionHandle, message: AgentMessage): Promise<void>;
  // Close the owned representation; an already closed target is a success.
  closeSession(handle: SessionHandle): Promise<void>;
  // Core calls once per transferred instance, even after late initialization.
  // Release Run-level resources; preserve retained Sessions and history.
  // Preserve the Supervisor.
  dispose(): Promise<void>;

  // Optional. Return async, idempotent subscription cleanup.
  // Enables state-driven recovery during Assignment execution.
  subscribeSessionEvents?(
    handle: SessionHandle,
    onEvent: (event: AgentEvent) => void,
  ): Promise<() => Promise<void>>;

  // Optional. Receive Core notifications for platform-specific handling.
  onCoreNotification?(notification: CoreNotification): void | Promise<void>;
}

export type AgentEvent =
  | { type: "session_closed" } // Unexpected Session closure.
  | { type: "input_ready" }; // Execution ended; Agent can accept another ordinary prompt.

export interface ErrorDetail {
  code: string; // Machine-readable diagnostic.
  message: string; // Sanitized human-readable explanation.
}

export type PauseAction =
  | "continue" // Proceed to the next workflow step.
  | "retry" // Repeat an eligible operation.
  | "restart" // Restart the affected workflow explicitly.
  | "skip" // Skip only when Core permits it.
  | "cancel"; // Cancel the Run and exit.

export interface PauseDetails {
  pauseId: PauseId;
  scope: WorkScope; // Affected Run or Issue.
  state: "active" | "queued"; // CLI confirmation state.
  message: string; // Explains the intervention and when to use each allowed action.
  allowedActions: readonly PauseAction[]; // Actions legal at snapshot time.
  openedAt: string; // ISO 8601 UTC.
  operation: string; // Core operation requiring intervention.
  reason: ErrorDetail;
  pullRequest?: PullRequestRef; // Diagnostic references, when applicable.
  handoffPath?: string;
  logPath?: string;
}

export type CoreNotification =
  // New Pause (active or queued), not promotion.
  | {
      type: "pause";
      runId: RunId;
      pause: PauseDetails;
    }
  // Successful delivery Batch or Documentation Maintenance, separately.
  | {
      type: "process";
      runId: RunId;
      event: "batch_completed";
      message: string; // E.g. "Batch 1 completed" or "Documentation Maintenance completed".
      completedIssues: readonly number[]; // Completed Issue numbers in this Batch.
    }
  // Orderly Run conclusion, including --no-auto-merge; not failure or cancellation.
  | {
      type: "process";
      runId: RunId;
      event: "run_completed";
      message: string; // "Run completed".
    }
  // Failed Run or best-effort abnormal exit.
  | {
      type: "error";
      runId: RunId;
      error: ErrorDetail;
      logPath?: string;
    };

export interface AgentConfig {
  start: string; // Opaque, nonempty command; passed unchanged.
  resume: string; // Required {sessionref}; Core replaces each occurrence literally.
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- Preserve the approved public type alias.
export type AgentProfiles = {
  implement: AgentConfig;
  ciRepair: AgentConfig;
  conflictRepair: AgentConfig;
  review?: AgentConfig; // Required when Review is enabled.
  documentation?: AgentConfig; // Required for documentation workflows.
};

export interface PullRequestRef {
  number: number;
  url: string;
  title?: string;
}

export type RunOutcome =
  "succeeded" | "no_work" | "incomplete" | "cancelled" | "failed";

export type IssueOutcome =
  | "completed"
  | "pr_ready"
  | "no_change"
  | "no_work"
  | "incomplete"
  | "cancelled"
  | "failed";

// User-facing workflow phases.
export type IssuePhase =
  | "pending"
  | "preparing"
  | "agent"
  | "publishing"
  | "waiting_for_ci"
  | "waiting_for_merge"
  | "cleanup"
  | "completed";

export interface IssueStatus {
  issue: IssueContext; // Current Stage and Session context when applicable.
  kind: "delivery" | "maintenance";
  phase: IssuePhase;
  pullRequest?: PullRequestRef;
  outcome?: IssueOutcome; // Final Issue result.
  detail?: string; // Current status or outcome explanation.
}

export interface LiveRun {
  run: RunIdentity;
  state:
    | "running"
    | "paused" // Any unresolved Run-wide Pause; Issue Pauses do not change state.
    | "cancelling"
    | "completed";
}

export interface RetainedEvidence {
  issueNumber?: number;
  executionId?: ExecutionId;
  recordedBranches: readonly string[];
  worktrees: readonly string[];
  paths: readonly string[]; // Retained checkpoint, Handoff, and other evidence paths.
}

// Current progress and final results in one snapshot.
export interface RunStatus extends LiveRun {
  issues: readonly IssueStatus[]; // All known planned, active, and finished Issues.
  pauses: readonly PauseDetails[]; // Unresolved Pauses in CLI FIFO order.
  logPath?: string;
  retainedEvidence?: readonly RetainedEvidence[]; // Final recovery resource report.
  outcome?: RunOutcome; // Final Run result.
  finishedAt?: string; // ISO 8601 UTC.
  failure?: ErrorDetail;
}
