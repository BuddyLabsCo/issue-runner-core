import path from "node:path";
import type { AgentConfig, LoadedProject } from "../config.ts";
import type {
  ImplementationProgress,
  NativeSession,
  RepairProgress,
  StageProgress,
} from "../recovery.ts";
import { nonempty, object, readHandoff } from "./handoff.ts";

type NativeRole = "implement" | "review" | "documentation";

export function isNativeSessionReference(
  ref: unknown,
  progress: ImplementationProgress,
  runId: string,
): ref is string {
  return (
    nonempty(ref) &&
    ![
      runId,
      progress.execution_id,
      progress.ownership_id,
      "latest",
      "last",
    ].includes(ref)
  );
}

export function verifyNativeIdentity(
  ref: unknown,
  expected: string | undefined,
  progress: ImplementationProgress,
  runId: string,
): string {
  if (
    !isNativeSessionReference(ref, progress, runId) ||
    (expected !== undefined && expected !== ref)
  ) {
    const describe = (value: unknown) =>
      typeof value === "string"
        ? JSON.stringify(value).replace(
            /[\u007f-\u009f\u2028\u2029]/gu,
            (character) =>
              "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
          )
        : value === null ||
            typeof value === "number" ||
            typeof value === "boolean"
          ? String(value)
          : typeof value;
    throw new Error(
      `unable to recover: Invalid native session identity: expected ${expected === undefined ? "actual native ref" : describe(expected)}, observed ${describe(ref)}`,
    );
  }
  return ref;
}

export function nativeSession(
  profile: AgentConfig,
  sessionid: string,
): NativeSession {
  return {
    sessionid,
    resume: profile.resume.replaceAll("{sessionref}", () => sessionid),
  };
}

function assertNativeSession(
  saved: Record<string, unknown>,
  profile: AgentConfig,
  label: string,
): void {
  const sessionid = saved.sessionid;
  const expected = nonempty(sessionid)
    ? nativeSession(profile, sessionid)
    : undefined;
  if (expected === undefined || saved.resume !== expected.resume)
    throw new Error(
      `unable to recover: native ${label} conversation identity changed; restart to use the current Agent configuration`,
    );
}

function pendingFix(progress: ImplementationProgress): boolean {
  const noChange = progress.noChange;
  if (
    progress.result?.outcome === "no_change" &&
    noChange !== undefined &&
    noChange.delivery === undefined &&
    noChange.review?.result?.outcome === "findings" &&
    noChange.fix?.result === undefined
  )
    return true;
  return (progress.reviews ?? []).some(
    (round) =>
      round.result?.outcome === "findings" && round.fix?.result === undefined,
  );
}

function futureReview(
  progress: ImplementationProgress,
  loaded: LoadedProject,
): boolean {
  if (!loaded.config.workflow.review || progress.result === undefined)
    return false;
  if (progress.result.outcome === "no_change") {
    const noChange = progress.noChange;
    if (noChange?.delivery !== undefined) return false;
    if (noChange?.review?.result === undefined) return true;
    return noChange.review.result.outcome === "findings";
  }
  if (progress.publication !== undefined) return false;
  const reviews = progress.reviews;
  if (reviews === undefined || reviews.length === 0) return true;
  const last = reviews.at(-1)!;
  if (last.result === undefined) return true;
  if (last.result.outcome === "passed") return false;
  const max = loaded.config.workflow.maxReviewRounds;
  return max === undefined || last.round < max;
}

export function pendingProbe(stage: Partial<StageProgress<unknown>>): boolean {
  return (
    stage.launchPending === true &&
    stage.probe !== undefined &&
    stage.sessionid === undefined &&
    stage.resume === undefined &&
    stage.invocation === undefined &&
    stage.result === undefined &&
    stage.assignmentId === undefined &&
    stage.pendingPrompt === undefined
  );
}

export function isCurrentProbePath(
  file: unknown,
  directory: string,
  ticket: number,
  purpose: string,
  superseded: readonly string[],
): file is string {
  return (
    nonempty(file) &&
    path.isAbsolute(file) &&
    path.dirname(file) === path.join(directory, "handoffs") &&
    path.basename(file).startsWith(`${ticket}-${purpose}-probe-`) &&
    !superseded.includes(file)
  );
}

async function requiresSavedIdentity(
  stage: Partial<StageProgress<unknown>> | undefined,
): Promise<boolean> {
  if (stage === undefined) return false;
  if (stage.invocation !== undefined || stage.result !== undefined) return true;
  if (pendingProbe(stage)) return false;
  if (stage.probe === undefined) return false;
  return (await readHandoff(stage.probe.path)) !== undefined;
}

async function requiresSavedRoleIdentity(
  progress: ImplementationProgress,
  role: NativeRole,
): Promise<boolean> {
  if (role === "documentation") return requiresSavedIdentity(progress);
  if (role === "review") {
    if (await requiresSavedIdentity(progress.noChange?.review)) return true;
    for (const round of progress.reviews ?? [])
      if (await requiresSavedIdentity(round)) return true;
    return false;
  }
  for (const stage of [
    progress,
    progress.noChange?.fix,
    ...(progress.reviews ?? []).map((round) => round.fix),
  ])
    if (await requiresSavedIdentity(stage)) return true;
  return false;
}

function resumableRoles(
  progress: ImplementationProgress,
  loaded: LoadedProject,
): Set<NativeRole> {
  const roles = new Set<NativeRole>();
  if (progress.purpose === "documentation") {
    if (progress.result === undefined) roles.add("documentation");
  } else {
    if (progress.result === undefined || pendingFix(progress))
      roles.add("implement");
    if (futureReview(progress, loaded)) {
      roles.add("implement");
      roles.add("review");
    }
  }
  return roles;
}

export async function validateNativeSessions(
  progress: ImplementationProgress,
  loaded: LoadedProject,
): Promise<void> {
  for (const role of resumableRoles(progress, loaded)) {
    const saved = progress.roles[role];
    const profile = loaded.config.agents[role];
    if (profile === undefined)
      throw new Error(
        `unable to recover: native ${role} conversation identity changed; restart to use the current Agent configuration`,
      );
    if (saved !== undefined) assertNativeSession(object(saved), profile, role);
    else if (await requiresSavedRoleIdentity(progress, role))
      throw new Error(
        `unable to recover: native ${role} conversation identity is missing; restart to use the current Agent configuration`,
      );
  }
  for (const [kind, attempts] of [
    ["CI repair", progress.publication?.ciRepair?.attempts],
    ["conflict repair", progress.publication?.conflictRepair?.attempts],
  ] as const) {
    const profile =
      loaded.config.agents[
        kind === "CI repair" ? "ciRepair" : "conflictRepair"
      ];
    for (const attempt of attempts ?? []) {
      const saved = object(attempt) as Partial<RepairProgress>;
      if (saved.result !== undefined) continue;
      if (saved.sessionid === undefined) {
        if (await requiresSavedIdentity(saved))
          throw new Error(
            `unable to recover: native ${kind} conversation identity is missing; restart to use the current Agent configuration`,
          );
        continue;
      }
      assertNativeSession(object(saved), profile, kind);
    }
  }
}
