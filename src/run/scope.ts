import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { LoadedProject } from "../config.ts";

// Version 2 uses a separate recovery namespace; legacy checkpoints stay untouched.
export const runScopeVersion = 2;

export interface RunScope {
  version: typeof runScopeVersion;
  project: string;
  repository: string;
  checkout: string;
  targetBranch: string;
  selector:
    | { kind: "issue"; ticket: number }
    | { kind: "issue"; issueList: number[] }
    | { kind: "parent"; ticket: number; issueList?: number[] }
    | { kind: "document" };
  review?: { enabled: boolean; maxReviewRounds?: number };
}

function canonicalPath(value: string): string {
  try {
    return realpathSync.native(value);
  } catch {
    return path.resolve(value);
  }
}

export function runScope(
  options: {
    selector: "parent" | "issue" | "document";
    parentTicket?: number;
    issueTicket?: number;
  },
  loaded: LoadedProject,
  targetBranch: string,
): RunScope {
  const { review, maxReviewRounds } = loaded.config.workflow;
  const selector = (): RunScope["selector"] => {
    if (options.selector === "parent") {
      if (options.parentTicket === undefined)
        throw new Error("Parent Ticket is required for a Parent Run scope");
      return {
        kind: "parent",
        ticket: options.parentTicket,
        ...(loaded.config.issueList.length
          ? { issueList: loaded.config.issueList }
          : {}),
      };
    }
    if (options.selector === "issue")
      return options.issueTicket === undefined
        ? { kind: "issue", issueList: loaded.config.issueList }
        : { kind: "issue", ticket: options.issueTicket };
    return { kind: "document" };
  };
  return {
    version: runScopeVersion,
    project: loaded.directory,
    repository: loaded.config.repository.toLowerCase(),
    checkout: canonicalPath(loaded.config.checkout),
    targetBranch,
    selector: selector(),
    ...(options.selector === "document"
      ? {}
      : {
          review: {
            enabled: review,
            ...(review && maxReviewRounds !== undefined
              ? { maxReviewRounds }
              : {}),
          },
        }),
  };
}

export function runScopeId(scope: RunScope): string {
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}
