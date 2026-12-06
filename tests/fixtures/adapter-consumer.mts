import type * as Contract from "issue-runner-core/adapter";
import {
  adapterContractVersion,
  type PlatformAdapter,
  type PlatformAdapterModule,
  type SessionOptions,
  type ResumeSessionOptions,
  type SessionHandle,
  type AgentEvent,
} from "issue-runner-core/adapter";

const required = {
  startSession(options: SessionOptions) {
    return Promise.resolve({ handle: { label: options.label } });
  },
  resumeSession(options: ResumeSessionOptions) {
    return Promise.resolve({
      handle: { label: options.label },
      nativeSessionReference: options.nativeSessionReference,
    });
  },
  sendMessage() {
    return Promise.resolve();
  },
  closeSession() {
    return Promise.resolve();
  },
  dispose() {
    return Promise.resolve();
  },
} satisfies PlatformAdapter;

const events = {
  subscribeSessionEvents(
    _handle: SessionHandle,
    onEvent: (event: AgentEvent) => void,
  ) {
    onEvent({ type: "input_ready" });
    return Promise.resolve(() => Promise.resolve());
  },
} satisfies Pick<PlatformAdapter, "subscribeSessionEvents">;

const notifications = {
  onCoreNotification() {
    return Promise.resolve();
  },
} satisfies Pick<PlatformAdapter, "onCoreNotification">;

export const adapters = {
  neither: {
    contractVersion: adapterContractVersion,
    createPlatformAdapter: () => Promise.resolve({ ...required }),
  },
  events: {
    contractVersion: adapterContractVersion,
    createPlatformAdapter: () => Promise.resolve({ ...required, ...events }),
  },
  notifications: {
    contractVersion: adapterContractVersion,
    createPlatformAdapter: () =>
      Promise.resolve({ ...required, ...notifications }),
  },
  both: {
    contractVersion: adapterContractVersion,
    createPlatformAdapter: () =>
      Promise.resolve({ ...required, ...events, ...notifications }),
  },
} satisfies Record<
  "neither" | "events" | "notifications" | "both",
  PlatformAdapterModule
>;

// Check the public declarations against the approved contract, not Core internals.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;

export type ContractChecks = [
  Assert<Equal<typeof adapterContractVersion, 1>>,
  Assert<Equal<Contract.RunId, string>>,
  Assert<Equal<Contract.ExecutionId, string>>,
  Assert<Equal<Contract.AssignmentId, string>>,
  Assert<Equal<Contract.MessageId, string>>,
  Assert<Equal<Contract.PauseId, string>>,
  Assert<Equal<Contract.NativeSessionReference, string>>,
  Assert<Equal<Contract.SessionHandle, object>>,
  Assert<
    Equal<
      Contract.Stage,
      | "implement"
      | "review"
      | "fix_review"
      | "ci_repair"
      | "conflict_repair"
      | "documentation"
    >
  >,
  Assert<
    Equal<
      Contract.RunSelection,
      | { kind: "parent"; issueNumber: number }
      | { kind: "issue"; issueNumber?: number }
      | { kind: "document" }
    >
  >,
  Assert<
    Equal<
      Contract.RunIdentity,
      {
        runId: Contract.RunId;
        project: string;
        repository: string;
        selection: Contract.RunSelection;
        targetBranch?: string;
        autoMerge: boolean;
        startedAt: string;
      }
    >
  >,
  Assert<
    Equal<
      Contract.IssueContext,
      {
        issueNumber: number;
        executionId?: Contract.ExecutionId;
        stage?: Contract.Stage;
        assignmentId?: Contract.AssignmentId;
        worktree?: string;
        nativeSessionReference?: Contract.NativeSessionReference;
      }
    >
  >,
  Assert<
    Equal<
      Contract.WorkScope,
      { kind: "run" } | { kind: "issue"; issue: Contract.IssueContext }
    >
  >,
  Assert<
    Equal<Contract.PlatformAdapterConfig, Readonly<Record<string, unknown>>>
  >,
  Assert<
    Equal<
      Contract.PlatformAdapterModule,
      {
        readonly contractVersion: 1;
        createPlatformAdapter(
          config: Contract.PlatformAdapterConfig,
        ): Promise<Contract.PlatformAdapter>;
      }
    >
  >,
  Assert<
    Equal<
      Contract.SessionOptions,
      {
        command: string;
        cwd: string;
        label: string;
        signal: AbortSignal;
      }
    >
  >,
  Assert<
    Equal<
      Contract.ResumeSessionOptions,
      {
        command: string;
        cwd: string;
        label: string;
        signal: AbortSignal;
        nativeSessionReference: Contract.NativeSessionReference;
      }
    >
  >,
  Assert<
    Equal<
      Contract.OpenedSession,
      {
        handle: Contract.SessionHandle;
        nativeSessionReference?: Contract.NativeSessionReference;
      }
    >
  >,
  Assert<
    Equal<
      Contract.AgentMessage,
      {
        messageId: Contract.MessageId;
        assignmentId: Contract.AssignmentId;
        text: string;
      }
    >
  >,
  Assert<
    Equal<
      Contract.PlatformAdapter,
      {
        startSession(
          options: Contract.SessionOptions,
        ): Promise<Contract.OpenedSession>;
        resumeSession(
          options: Contract.ResumeSessionOptions,
        ): Promise<Contract.OpenedSession>;
        sendMessage(
          handle: Contract.SessionHandle,
          message: Contract.AgentMessage,
        ): Promise<void>;
        closeSession(handle: Contract.SessionHandle): Promise<void>;
        dispose(): Promise<void>;
        subscribeSessionEvents?(
          handle: Contract.SessionHandle,
          onEvent: (event: Contract.AgentEvent) => void,
        ): Promise<() => Promise<void>>;
        onCoreNotification?(
          notification: Contract.CoreNotification,
        ): void | Promise<void>;
      }
    >
  >,
  Assert<
    Equal<
      Contract.AgentEvent,
      { type: "session_closed" } | { type: "input_ready" }
    >
  >,
  Assert<
    Equal<
      Contract.ErrorDetail,
      {
        code: string;
        message: string;
      }
    >
  >,
  Assert<
    Equal<
      Contract.PauseAction,
      "continue" | "retry" | "restart" | "skip" | "cancel"
    >
  >,
  Assert<
    Equal<
      Contract.PauseDetails,
      {
        pauseId: Contract.PauseId;
        scope: Contract.WorkScope;
        state: "active" | "queued";
        message: string;
        allowedActions: readonly Contract.PauseAction[];
        openedAt: string;
        operation: string;
        reason: Contract.ErrorDetail;
        pullRequest?: Contract.PullRequestRef;
        handoffPath?: string;
        logPath?: string;
      }
    >
  >,
  Assert<
    Equal<
      Contract.CoreNotification,
      | {
          type: "pause";
          runId: Contract.RunId;
          pause: Contract.PauseDetails;
        }
      | {
          type: "process";
          runId: Contract.RunId;
          event: "batch_completed";
          message: string;
          completedIssues: readonly number[];
        }
      | {
          type: "process";
          runId: Contract.RunId;
          event: "run_completed";
          message: string;
        }
      | {
          type: "error";
          runId: Contract.RunId;
          error: Contract.ErrorDetail;
          logPath?: string;
        }
    >
  >,
  Assert<
    Equal<
      Contract.AgentConfig,
      {
        start: string;
        resume: string;
      }
    >
  >,
  Assert<
    Equal<
      Contract.AgentProfiles,
      {
        implement: Contract.AgentConfig;
        ciRepair: Contract.AgentConfig;
        conflictRepair: Contract.AgentConfig;
        review?: Contract.AgentConfig;
        documentation?: Contract.AgentConfig;
      }
    >
  >,
  Assert<
    Equal<
      Contract.PullRequestRef,
      {
        number: number;
        url: string;
        title?: string;
      }
    >
  >,
  Assert<
    Equal<
      Contract.RunOutcome,
      "succeeded" | "no_work" | "incomplete" | "cancelled" | "failed"
    >
  >,
  Assert<
    Equal<
      Contract.IssueOutcome,
      | "completed"
      | "pr_ready"
      | "no_change"
      | "no_work"
      | "incomplete"
      | "cancelled"
      | "failed"
    >
  >,
  Assert<
    Equal<
      Contract.IssuePhase,
      | "pending"
      | "preparing"
      | "agent"
      | "publishing"
      | "waiting_for_ci"
      | "waiting_for_merge"
      | "cleanup"
      | "completed"
    >
  >,
  Assert<
    Equal<
      Contract.IssueStatus,
      {
        issue: Contract.IssueContext;
        kind: "delivery" | "maintenance";
        phase: Contract.IssuePhase;
        pullRequest?: Contract.PullRequestRef;
        outcome?: Contract.IssueOutcome;
        detail?: string;
      }
    >
  >,
  Assert<
    Equal<
      Contract.LiveRun,
      {
        run: Contract.RunIdentity;
        state: "running" | "paused" | "cancelling" | "completed";
      }
    >
  >,
  Assert<
    Equal<
      Contract.RetainedEvidence,
      {
        issueNumber?: number;
        executionId?: Contract.ExecutionId;
        recordedBranches: readonly string[];
        worktrees: readonly string[];
        paths: readonly string[];
      }
    >
  >,
  Assert<
    Equal<
      Contract.RunStatus,
      {
        run: Contract.RunIdentity;
        state: "running" | "paused" | "cancelling" | "completed";
        issues: readonly Contract.IssueStatus[];
        pauses: readonly Contract.PauseDetails[];
        logPath?: string;
        retainedEvidence?: readonly Contract.RetainedEvidence[];
        outcome?: Contract.RunOutcome;
        finishedAt?: string;
        failure?: Contract.ErrorDetail;
      }
    >
  >,
];
