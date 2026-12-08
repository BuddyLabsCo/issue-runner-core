import { rm } from "node:fs/promises";
import path from "node:path";
import type { LoadedProject } from "../config.ts";
import type { ImplementationProgress } from "../recovery.ts";
import type {
  PlatformAdapter,
  SessionHandle,
  SessionOptions,
  OpenedSession,
} from "../adapter.ts";
import type { GitWorkspace } from "./contracts.ts";
import type { ReadOperation } from "./discovery.ts";
import { publishedHead, verifiedPublication } from "./publication-evidence.ts";
import { validateNoChangeContext } from "./no-change-validation.ts";
import { verifiedImplementation } from "./review.ts";

export function executionAdapter(input: {
  adapter: PlatformAdapter;
  progress: ImplementationProgress;
  read: ReadOperation;
}) {
  const { adapter: platform, progress, read } = input;
  const owned = new Set<SessionHandle>();
  const launch = (
    options: SessionOptions,
    action: () => Promise<OpenedSession>,
  ) =>
    read(
      "open_session",
      options.label,
      async () => {
        const session = await action();
        owned.add(session.handle);
        return session;
      },
      { retry: "never" },
    );
  const adapter: PlatformAdapter = {
    startSession: (options) =>
      launch(options, () => platform.startSession(options)),
    resumeSession: (options) =>
      launch(options, () => platform.resumeSession(options)),
    sendMessage(handle, message) {
      if (!owned.has(handle)) throw new Error("Unknown owned Session");
      return platform.sendMessage(handle, message);
    },
    async closeSession(handle) {
      if (!owned.has(handle)) throw new Error("Unknown owned Session");
      await platform.closeSession(handle);
      owned.delete(handle);
    },
    ...(platform.subscribeSessionEvents
      ? {
          subscribeSessionEvents(handle, callback) {
            if (!owned.has(handle)) throw new Error("Unknown owned Session");
            return platform.subscribeSessionEvents!(handle, callback);
          },
        }
      : {}),
    dispose: () => platform.dispose(),
  };
  return {
    adapter,
    submitText: (action: () => Promise<void>) =>
      read(
        "submit_text",
        `ticket:${progress.ticket}:${progress.phase}`,
        action,
        { retry: "never" },
      ),
    async closeResidual() {
      for (const handle of owned)
        await read(
          "cleanup_tab",
          `ticket:${progress.ticket}`,
          () => adapter.closeSession(handle),
          { gateExemption: "cleanup" },
        );
    },
  };
}

export async function cleanupExecution(input: {
  progress: ImplementationProgress;
  retainWorktree?: boolean;
  loaded: LoadedProject;
  git: GitWorkspace;
  read: ReadOperation;
  persist: () => Promise<void>;
}): Promise<void> {
  const { progress, loaded, git, read, persist } = input;
  validateNoChangeContext(progress, loaded);
  if (
    progress.noChange?.delivery?.phase !== "delivered" &&
    !(
      progress.purpose === "documentation" &&
      progress.noChangeClosure === "completed"
    ) &&
    (!progress.publication ||
      verifiedPublication(progress).phase !== "delivered" ||
      !progress.publication.merge?.merged ||
      progress.publication.merge.headSha !==
        publishedHead(progress.publication) ||
      progress.publication.closure?.stateReason !== "completed")
  )
    throw new Error("Cleanup requires recorded completion evidence");
  const repairs = [
    ...(progress.publication?.ciRepair?.attempts ?? []),
    ...(progress.publication?.conflictRepair?.attempts ?? []),
  ];
  const resources = [
    {
      ...progress,
      headSha:
        verifiedImplementation(progress).commits.at(-1)?.sha ?? progress.base,
    },
    ...repairs.map((repair) => ({
      ...repair,
      headSha: repair.result?.commits.at(-1)?.sha ?? repair.base,
    })),
  ];
  if (
    progress.worktree !==
      path.join(
        loaded.directory,
        "worktrees",
        progress.execution_id,
        `ticket-${progress.ticket}`,
      ) ||
    progress.branch !==
      `issue-runner/${progress.ownership_id}/ticket-${progress.ticket}` ||
    resources.some(
      (resource) =>
        !path.isAbsolute(resource.worktree) ||
        !resource.worktree.startsWith(
          `${path.join(loaded.directory, "worktrees")}${path.sep}`,
        ),
    )
  )
    throw new Error("Cleanup Worktree ownership mismatch");
  const stages = [
    progress,
    ...(progress.noChange?.review ? [progress.noChange.review] : []),
    ...(progress.noChange?.fix ? [progress.noChange.fix] : []),
    ...(progress.reviews ?? []).flatMap((round) => [
      round,
      ...(round.fix ? [round.fix] : []),
    ]),
    ...repairs,
  ];
  const assigned = stages
    .flatMap((stage) => [
      stage.probe?.path,
      stage.invocation?.path,
      ...stage.superseded,
    ])
    .filter((file) => file !== undefined);
  if (
    assigned.some(
      (file) =>
        path.dirname(file) !== path.join(loaded.directory, "handoffs") ||
        !path.basename(file).startsWith(`${progress.ticket}-`) ||
        !file.endsWith(".json"),
    )
  )
    throw new Error("Cleanup handoff ownership mismatch");
  const findings = progress.noChange?.review?.findings;
  const files = [
    ...new Set(
      [...assigned, ...(findings ? [findings] : [])].flatMap((file) => [
        file,
        `${file}.tmp`,
      ]),
    ),
  ];
  const cleanup = (progress.cleanup ??= { worktrees: [], files: [] });
  if (
    !Array.isArray(cleanup.worktrees) ||
    !Array.isArray(cleanup.files) ||
    !cleanup.worktrees.every((file) =>
      resources.some((resource) => resource.worktree === file),
    ) ||
    !cleanup.files.every((file) => files.includes(file))
  )
    throw new Error("Invalid cleanup checkpoint");
  await persist();
  for (const resource of resources) {
    if (
      cleanup.worktrees.includes(resource.worktree) ||
      (input.retainWorktree && resource.worktree === progress.worktree)
    )
      continue;
    await read(
      "cleanup_worktree",
      resource.worktree,
      async () => {
        await git.cleanupWorktree({
          checkout: loaded.config.checkout,
          worktree: resource.worktree,
          branch: resource.branch,
          headSha: resource.headSha,
        });
        cleanup.worktrees.push(resource.worktree);
        await persist();
      },
      { gateExemption: "cleanup" },
    );
  }
  for (const file of files) {
    if (cleanup.files.includes(file)) continue;
    await read(
      "cleanup_handoff",
      file,
      async () => {
        await rm(file, { force: true });
        cleanup.files.push(file);
        await persist();
      },
      { gateExemption: "cleanup" },
    );
  }
}
