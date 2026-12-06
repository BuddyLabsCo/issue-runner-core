import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { runIssueStage, type IssueStageContext } from "../agent/stage.ts";
import {
  nonempty,
  object,
  parseExecution,
  readHandoff,
} from "../agent/handoff.ts";
import type {
  RepairProgress,
  ImplementationProgress,
  PublicationProgress,
} from "../recovery.ts";
import type { LoadedProject } from "../config.ts";
import { conflictRepairInstructions } from "../prompts/conflict-repair.ts";
import { ciRepairInstructions } from "../prompts/ci-repair.ts";
import { renderPrompt } from "../prompts/load.ts";
import type {
  GitWorkspace,
  PullRequestObservation,
  WorkspaceEvidence,
} from "./contracts.ts";
import type { ReadOperation } from "./discovery.ts";
import type { RunContext } from "./run.ts";
import { verifyHandoffWorkspace, verifyWorkspace } from "./verification.ts";
import { OperationStopped, pauseForOperator } from "./operations.ts";
import { validCiRerunCheckpoint } from "./ci-rerun.ts";

function validateRepairBudget(
  progress: ImplementationProgress,
  loaded: LoadedProject,
  kind: "ci" | "conflict",
): void {
  const budget =
    progress.publication?.[kind === "ci" ? "ciRepair" : "conflictRepair"];
  if (budget === undefined) return;
  const invalid = () =>
    new Error(
      `unable to recover: incomplete or invalid ${kind === "ci" ? "CI" : "conflict"} repair context`,
    );
  object(budget);
  if (
    !Number.isSafeInteger(budget.consumed) ||
    budget.consumed < 0 ||
    budget.consumed > 2 ||
    !Number.isSafeInteger(budget.generation) ||
    budget.generation < 0 ||
    !Array.isArray(budget.attempts) ||
    (budget.retryAuthorized !== undefined &&
      (budget.retryAuthorized !== true || budget.consumed !== 2)) ||
    !progress.publication?.pullRequest
  )
    throw invalid();
  const handoffs = path.join(loaded.directory, "handoffs");
  const owned = (value: unknown): value is string =>
    nonempty(value) &&
    path.isAbsolute(value) &&
    path.dirname(value) === handoffs;
  const ids = new Set<string>();
  const bases = new Set([
    progress.publication.headSha,
    ...pushedRepairs(progress.publication).map(
      (item) => item.result!.commits.at(-1)!.sha,
    ),
  ]);
  for (const [index, attempt] of budget.attempts.entries()) {
    object(attempt);
    const suffix = `ticket-${progress.ticket}-${kind}-repair-${attempt.attempt_id}`;
    if (
      !nonempty(attempt.attempt_id) ||
      ids.has(attempt.attempt_id) ||
      attempt.worktree !==
        path.join(
          loaded.directory,
          "worktrees",
          progress.ownership_id,
          suffix,
        ) ||
      attempt.branch !== `sandcastle/run-${progress.ownership_id}/${suffix}` ||
      !bases.has(attempt.base) ||
      (kind === "conflict" &&
        (!nonempty(attempt.targetBase) || !nonempty(attempt.conflict))) ||
      (kind === "ci" &&
        (attempt.targetBase !== undefined || attempt.conflict !== undefined)) ||
      !Array.isArray(attempt.failedChecks) ||
      attempt.failedChecks.some(
        (check) =>
          !nonempty(check.name) ||
          !nonempty(check.state) ||
          typeof check.link !== "string" ||
          !["fail", "cancel"].includes(check.bucket),
      ) ||
      !Number.isSafeInteger(attempt.generation) ||
      attempt.generation < 0 ||
      attempt.generation > budget.generation ||
      (index > 0 &&
        attempt.generation < budget.attempts[index - 1]!.generation) ||
      !Array.isArray(attempt.superseded) ||
      !attempt.superseded.every(owned) ||
      (attempt.pendingPrompt !== undefined &&
        !nonempty(attempt.pendingPrompt)) ||
      (attempt.sessionid !== undefined && !nonempty(attempt.sessionid)) ||
      (attempt.verificationError !== undefined &&
        !nonempty(attempt.verificationError)) ||
      [attempt.worktreeCreated, attempt.counted, attempt.pushed].some(
        (value) => value !== undefined && value !== true,
      )
    )
      throw invalid();
    ids.add(attempt.attempt_id);
    for (const [key, id] of [
      ["probe", undefined],
      ["invocation", "invocation_id"],
    ] as const) {
      if (attempt[key] !== undefined) {
        const assignment = object(attempt[key]);
        if (
          (id !== undefined && !nonempty(assignment[id])) ||
          !owned(assignment.path)
        )
          throw invalid();
      }
    }
    if (attempt.invocation && !attempt.sessionid) throw invalid();
    if (attempt.result) {
      parseExecution(JSON.stringify(attempt.result));
      if (!attempt.invocation || !attempt.worktreeCreated || !attempt.counted)
        throw invalid();
    } else if (attempt.counted || attempt.verificationError) throw invalid();
    if (!validCiRerunCheckpoint(attempt, kind)) throw invalid();
    if (attempt.pendingPush !== undefined || attempt.pushed) {
      if (
        attempt.result?.outcome !== "committed" ||
        attempt.verificationError ||
        (attempt.pendingPush !== undefined &&
          (attempt.pushed ||
            attempt.pendingPush !== attempt.result.commits.at(-1)?.sha))
      )
        throw invalid();
    }
    if (
      !attempt.pushed &&
      index < budget.attempts.length - 1 &&
      !attempt.verificationError &&
      attempt.result?.outcome !== "no_change"
    )
      throw invalid();
  }
  if (
    budget.consumed !==
    budget.attempts.filter(
      (attempt) => attempt.generation === budget.generation && attempt.counted,
    ).length
  )
    throw invalid();
}

export function pendingRepair(
  attempt: RepairProgress | undefined,
): attempt is RepairProgress {
  return Boolean(
    attempt &&
    !attempt.pushed &&
    !attempt.verificationError &&
    attempt.result?.outcome !== "no_change",
  );
}

export async function repairPullRequest(
  input: IssueStageContext & {
    kind: "ci" | "conflict";
    context: Pick<RunContext, "setRepairPauseContext">;
    git: GitWorkspace;
    read: ReadOperation;
    alreadyObserved?: boolean;
    observeHead: (pendingHead?: string) => Promise<PullRequestObservation>;
    stopIfMerged: (observation: PullRequestObservation) => Promise<void>;
  },
): Promise<void> {
  const { progress, read, git, kind } = input;
  const name = kind === "ci" ? "CI" : "Conflict";
  const purpose = kind === "ci" ? "ci_repair" : "conflict_repair";
  const publication = progress.publication!;
  const budget = (publication[kind === "ci" ? "ciRepair" : "conflictRepair"] ??=
    {
      consumed: 0,
      generation: 0,
      attempts: [],
    });
  if (budget.retryAuthorized) {
    budget.consumed = 0;
    budget.generation++;
    delete budget.retryAuthorized;
    await input.persist();
  }
  const confirm = () =>
    read("confirm_publication", `ticket:${progress.ticket}`, async () =>
      input.stopIfMerged(await input.observeHead()),
    );
  let attempt = budget.attempts.at(-1);
  const resumingRepair = pendingRepair(attempt);
  if (!resumingRepair) {
    if (!input.alreadyObserved) await confirm();
    if (budget.consumed >= 2) {
      await pauseForOperator(
        input.operator,
        `${name} repair failed after two attempts. Resolve ${kind === "ci" ? "checks" : "the conflict"}, then retry.`,
        input.signal,
        true,
        { operation: `${kind}_repair` },
      );
      budget.retryAuthorized = true;
      if (kind === "ci")
        publication.discoveryNotBefore = input.clock.now().getTime() + 30_000;
      else publication.phase = "pending_merge";
      delete publication.checksDeadline;
      delete publication.checksStartedAt;
      await input.persist();
      return;
    }
    const id = randomUUID();
    attempt = {
      attempt_id: id,
      generation: budget.generation,
      worktree: path.join(
        input.loaded.directory,
        "worktrees",
        progress.ownership_id,
        `ticket-${progress.ticket}-${kind}-repair-${id}`,
      ),
      branch: `sandcastle/run-${progress.ownership_id}/ticket-${progress.ticket}-${kind}-repair-${id}`,
      base:
        pushedRepairs(publication).at(-1)?.result?.commits.at(-1)?.sha ??
        publication.headSha,
      ...(kind === "conflict"
        ? {
            targetBase: await read(
              "fetch_conflict_target",
              `ticket:${progress.ticket}`,
              () =>
                git.fetchTargetBranch(
                  input.loaded.config.checkout,
                  publication.targetBranch,
                ),
            ),
            conflict: publication.conflict!,
          }
        : {}),
      superseded: [],
      failedChecks: structuredClone(
        (publication.checks ?? []).filter(
          ({ bucket }) => bucket === "fail" || bucket === "cancel",
        ),
      ),
    };
    budget.attempts.push(attempt);
  }
  const repair = attempt!;
  input.context.setRepairPauseContext?.({ progress, stage: purpose, repair });
  if (!resumingRepair) await input.persist();
  else if (!repair.result && !input.alreadyObserved) await confirm();
  if (!repair.worktreeCreated) {
    await read(
      `create_${kind}_repair_worktree`,
      `ticket:${progress.ticket}`,
      async () => {
        let exists = false;
        try {
          const info = await lstat(repair.worktree);
          if (!info.isDirectory())
            throw new Error("Repair Worktree must be an owned directory");
          exists = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (exists) {
          verifyWorkspace(repair, await git.inspect(repair), {
            outcome: "no_change",
            summary: "Unstarted repair",
            commits: [],
            findings_file: null,
          });
          return;
        }
        await git.createWorktree({
          checkout: input.loaded.config.checkout,
          worktree: repair.worktree,
          branch: repair.branch,
          base: repair.base,
        });
      },
      { retry: "manual" },
    );
    repair.worktreeCreated = true;
    await input.persist();
  } else if (!existsSync(repair.worktree))
    throw new Error(
      `unable to recover: original ${name} repair Worktree is missing`,
    );
  if (repair.probe && !repair.sessionid) {
    let probe;
    try {
      probe = await readHandoff(repair.probe.path);
    } catch (cause) {
      throw new Error(
        `unable to recover: invalid native ${name} repair Probe`,
        {
          cause,
        },
      );
    }
    if (!probe)
      throw new Error(
        `unable to recover: missing native ${name} repair identity`,
      );
  }
  const persist = async () => {
    if (repair.result && !repair.counted) {
      budget.consumed++;
      repair.counted = true;
    }
    await input.persist();
  };
  if (!repair.result)
    await runIssueStage({
      ...input,
      persist,
      stage: repair,
      purpose,
      worktree: repair.worktree,
      task: (handoffPath) =>
        renderPrompt(
          kind === "ci" ? ciRepairInstructions : conflictRepairInstructions,
          {
            issue: String(progress.ticket),
            pr: publication.pullRequest!.url,
            checks: JSON.stringify(
              repair.failedChecks.map(({ name, state, link }) => ({
                name,
                state,
                link,
              })),
            ),
            base: repair.base,
            target_base: repair.targetBase,
            conflict: repair.conflict,
            path: JSON.stringify(handoffPath),
          },
        ),
      accept: async (text) => {
        const result = parseExecution(text);
        const { evidence, ancestry } = await read(
          `inspect_${kind}_repair`,
          `ticket:${progress.ticket}`,
          async () => ({
            evidence: await git.inspect(repair),
            ancestry: await inspectRepairAncestry(git, repair),
          }),
          { gateExemption: "observation" },
        );
        delete repair.verificationError;
        try {
          const verified = verifyHandoffWorkspace(repair, evidence, result);
          verifyRepairAncestry(repair, ancestry);
          return verified;
        } catch (error) {
          repair.verificationError =
            error instanceof Error ? error.message : String(error);
          input.operator.write(
            `${name} repair verification failed: ${repair.verificationError}; attempt consumed.`,
          );
        }
        return result;
      },
    });
  if (!repair.result)
    throw new OperationStopped(
      `Issue eligibility changed before ${name} repair dispatch`,
    );
  await persist();
  input.context.setRepairPauseContext?.(undefined);
  if (repair.verificationError || repair.result.outcome === "no_change") return;
  const resumingPush = repair.pendingPush !== undefined;
  const head = (repair.pendingPush = repair.result.commits.at(-1)!.sha);
  await input.persist();
  const target = `ticket:${progress.ticket}`;
  const pushOperation = `push_${kind}_repair`;
  const verifyAndObserve = async () => {
    verifyWorkspace(repair, await git.inspect(repair), repair.result!);
    verifyRepairAncestry(repair, await inspectRepairAncestry(git, repair));
    const current = await input.observeHead(head);
    if (current.pullRequest.headSha !== head) await input.stopIfMerged(current);
    return current;
  };
  const pushKey = JSON.stringify([pushOperation, target]);
  const pushOperationProgress = progress.operations?.[pushKey];
  let recovered = resumingPush
    ? await read("read_pending_repair_head", target, verifyAndObserve)
    : undefined;
  let observation: PullRequestObservation;
  if (recovered?.pullRequest.headSha === head) {
    observation = recovered;
    // The confirmed remote write supersedes its interrupted operation record.
    delete progress.operations?.[pushKey];
  } else {
    if (
      pushOperationProgress?.notBefore !== undefined ||
      (pushOperationProgress?.consumed ?? 0) >
        input.loaded.config.operationRetry
    )
      recovered = undefined;
    observation = await read(pushOperation, target, async () => {
      const current = recovered ?? (await verifyAndObserve());
      recovered = undefined;
      if (current.pullRequest.headSha === head) return current;
      await git.push(repair.worktree, publication.branch, head);
      const pushed = await input.observeHead(head);
      if (pushed.pullRequest.headSha !== head) {
        await input.stopIfMerged(pushed);
        throw new Error(
          "Repair push has not been confirmed at the intended head",
        );
      }
      return pushed;
    });
  }
  acceptRepairPush(publication, repair, input.clock.now().getTime());
  await input.stopIfMerged(observation);
  await input.persist();
}

export function acceptRepairPush(
  publication: PublicationProgress,
  repair: RepairProgress,
  now: number,
): void {
  repair.pushed = true;
  delete repair.pendingPush;
  publication.phase = "pr_created";
  delete publication.conflict;
  delete publication.mergeDeadline;
  delete publication.mergeStartedAt;
  publication.discoveryNotBefore = now + 30_000;
  delete publication.checksDeadline;
  delete publication.checksStartedAt;
  delete publication.checks;
  delete publication.checksState;
}

export function validateRepairContext(
  progress: ImplementationProgress,
  loaded: LoadedProject,
): void {
  const publication = progress.publication;
  if (
    (publication?.conflict !== undefined && !nonempty(publication.conflict)) ||
    (publication?.phase === "conflict_repair" &&
      !nonempty(publication.conflict))
  )
    throw new Error("unable to recover: missing explicit conflict evidence");
  validateRepairBudget(progress, loaded, "ci");
  validateRepairBudget(progress, loaded, "conflict");
}

export function pushedRepairs(
  publication: PublicationProgress,
): RepairProgress[] {
  const remaining = [
    ...(publication.ciRepair?.attempts ?? []),
    ...(publication.conflictRepair?.attempts ?? []),
  ].filter((attempt) => attempt.pushed);
  const ordered: RepairProgress[] = [];
  let head = publication.headSha;
  while (remaining.length) {
    const matches = remaining.filter((attempt) => attempt.base === head);
    if (matches.length !== 1)
      throw new Error("unable to recover: invalid repair ancestry chain");
    const attempt = matches[0]!;
    head = parseExecution(JSON.stringify(attempt.result)).commits.at(-1)!.sha;
    ordered.push(attempt);
    remaining.splice(remaining.indexOf(attempt), 1);
  }
  return ordered;
}

export async function inspectRepairAncestry(
  git: GitWorkspace,
  repair: RepairProgress,
): Promise<WorkspaceEvidence | undefined> {
  if (repair.targetBase !== undefined) {
    return git.inspect({
      worktree: repair.worktree,
      base: repair.targetBase,
    });
  }
}

export function verifyRepairAncestry(
  repair: RepairProgress,
  evidence: WorkspaceEvidence | undefined,
): void {
  if (repair.targetBase !== undefined && evidence?.base !== repair.targetBase)
    throw new Error(
      "Conflict repair must include the fetched Target Branch SHA in its ancestry",
    );
}
