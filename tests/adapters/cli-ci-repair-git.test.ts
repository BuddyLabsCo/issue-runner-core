/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import { adapterModule } from "../support/cli-dependencies.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { LocalGitWorkspace } from "../../src/adapters/git-workspace.ts";
import { executeCli } from "../../src/cli.ts";
import type { CreateTabOptions } from "../support/cli-dependencies.ts";
import { failedCheck } from "../support/ci-repair-run.ts";
import { publicationRun } from "../support/publication-run.ts";
import {
  deliveryCommand as implementationCommand,
  publish,
} from "../support/implementation-run.ts";
import { validConfig } from "../support/cli-project.ts";

const execute = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execute(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8", timeout: 60_000 },
  );
  return stdout.trim();
}

await test("real Git inspection orders merge parents before children despite skewed commit times", async (t) => {
  const worktree = await mkdtemp(path.join(tmpdir(), "core-topology "));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  await git(worktree, "init", "--initial-branch=main");
  const tree = await git(worktree, "write-tree");
  const commit = async (message: string, day: number, ...parents: string[]) => {
    const date = `2026-01-0${day}T00:00:00Z`;
    const { stdout } = await execute(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        tree,
        "-m",
        message,
        ...parents.flatMap((parent) => ["-p", parent]),
      ],
      {
        cwd: worktree,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        },
      },
    );
    return stdout.trim();
  };
  const base = await commit("Base", 1);
  const ancestor = await commit("Shared ancestor", 7, base);
  const left = await commit("Left branch", 6, ancestor);
  const right = await commit("Right branch first", 3, ancestor);
  const rightTip = await commit("Right branch second", 4, right);
  const merge = await commit("Merge branches", 5, left, rightTip);
  await git(worktree, "update-ref", "refs/heads/main", merge);

  const reverseLog = (
    await git(worktree, "log", "--reverse", "--format=%H", `${base}..HEAD`)
  ).split("\n");
  assert.ok(
    reverseLog.indexOf(right) < reverseLog.indexOf(ancestor),
    "ordinary reverse log must misorder this history",
  );
  const evidence = await new LocalGitWorkspace().inspect({ worktree, base });
  const shas = evidence.commits.map(({ sha }) => sha);
  assert.equal(shas.length, 5);
  assert.deepEqual(
    new Set(shas),
    new Set([ancestor, left, right, rightTip, merge]),
  );
  for (const [parent, child] of [
    [ancestor, left],
    [ancestor, right],
    [right, rightTip],
    [left, merge],
    [rightTip, merge],
  ] as const)
    assert.ok(shas.indexOf(parent) < shas.indexOf(child));
  assert.equal(shas.at(-1), await git(worktree, "rev-parse", "HEAD"));
});

for (const kind of ["ci", "conflict"] as const) {
  for (const emptyFirst of [false, true]) {
    await test(`real Git ${kind} repairs preserve the original PR branch${emptyFirst ? " after rejecting invalid Git evidence" : ""}`, async (t) => {
      const root = await mkdtemp(path.join(tmpdir(), "core-ci-git "));
      t.after(() => rm(root, { recursive: true, force: true }));
      const origin = path.join(root, "origin");
      const checkout = path.join(root, "checkout");
      await mkdir(origin);
      await git(origin, "init", "--initial-branch=main");
      await writeFile(path.join(origin, "README.md"), "initial\n");
      await git(origin, "add", ".");
      await git(origin, "commit", "-m", "Initial base");
      const base = await git(origin, "rev-parse", "HEAD");
      await git(root, "clone", origin, checkout);
      const fixture = await publicationRun(t, { ...validConfig, checkout });
      const workspace = new LocalGitWorkspace();
      const push = workspace.push.bind(workspace);
      let targetBase = base;
      let merged = false;
      const pushed: { worktree: string; branch: string; head: string }[] = [];
      workspace.push = async (worktree, branch, head) => {
        assert.equal(head, await git(worktree, "rev-parse", "HEAD"));
        const saved = await fixture.snapshot();
        const pending =
          saved.publication![
            kind === "ci" ? "ciRepair" : "conflictRepair"
          ]?.attempts.at(-1);
        if (pending) assert.equal(pending.pendingPush, head);
        await push(worktree, branch, head);
        pushed.push({ worktree, branch, head });
        fixture.publicationState.pushes++;
        fixture.publicationState.branches.set(branch, head);
        for (const pr of fixture.publicationState.pullRequests)
          pr.headSha = head;
        if (kind === "conflict" && pushed.length === 1) {
          await writeFile(
            path.join(origin, "README.md"),
            "target branch change\n",
          );
          await git(origin, "add", ".");
          await git(
            origin,
            "commit",
            "-m",
            "Advance target",
            "-m",
            "This commit has a body.",
          );
          targetBase = await git(origin, "rev-parse", "HEAD");
        }
      };
      fixture.dependencies.codeHost.resolveTargetBranch = async () => "main";
      fixture.publicationState.onChecks = async () =>
        kind === "ci" && pushed.length === 1 ? [failedCheck] : [];
      fixture.dependencies.codeHost.deliveryMergeFacts = async () => ({
        headSha: pushed.at(-1)!.head,
        createdAt: "2026-10-30T00:00:00Z",
        merged,
        mergeRequested: false,
        mergeable: "unknown",
        mergeFailure: null,
      });
      fixture.dependencies.codeHost.requestSquashMerge = async () => {
        if (pushed.length === 1)
          return {
            outcome: "conflict",
            error: new Error("README merge conflict"),
          };
        merged = true;
        return { outcome: "accepted" };
      };
      Object.assign(fixture.dependencies.tracker, {
        async closeTicket() {
          fixture.state.ticket.state = "closed";
          fixture.state.ticket.stateReason = "completed";
        },
      });
      const tabs = new Map<object, CreateTabOptions>();
      const environments: Readonly<Record<string, string>>[] = [];
      let repairs = 0;
      fixture.dependencies.adapter = adapterModule({
        ...fixture.dependencies.terminalPlugin,
        async createTab(options) {
          const tab = {};
          tabs.set(tab, options);
          assert.deepEqual(options.env, {});
          environments.push(options.env);
          return this.bindTab(tab, options);
        },
        async onInput(tab, text) {
          const options = tabs.get(tab)!;
          if (text.startsWith("Session Probe\n")) {
            const assignment = promptAssignment(text) as {
              path: string;
              role: string;
            };
            await publish(assignment.path, {
              sessionid: `native-${tabs.size}`,
            });
          } else if (
            text.startsWith("Implementation assignment\n") ||
            text.startsWith(
              `${kind === "ci" ? "CI" : "Conflict"} repair assignment\n`,
            )
          ) {
            const assignment = promptAssignment(text) as {
              path: string;
            };
            const repair = !text.startsWith("Implementation");
            const empty = repair && ++repairs === 1 && emptyFirst;
            if (kind === "conflict" && repair && !empty) {
              await assert.rejects(
                git(options.cwd, "merge", "--no-ff", targetBase),
              );
              await writeFile(
                path.join(options.cwd, "README.md"),
                "resolved target and feature\n",
              );
              await git(options.cwd, "add", ".");
            } else if (!empty || kind === "conflict") {
              await writeFile(
                path.join(
                  options.cwd,
                  kind === "conflict" && !repair
                    ? "README.md"
                    : repair
                      ? "fixed.txt"
                      : "feature.txt",
                ),
                "changed\n",
              );
              await git(options.cwd, "add", ".");
            }
            const message = repair ? `fix: ${kind} repair` : "feat: implement";
            await git(options.cwd, "commit", "--allow-empty", "-m", message);
            if (kind === "ci" && repair && !empty)
              await git(
                options.cwd,
                "commit",
                "--allow-empty",
                "-m",
                "fix: CI follow-up",
              );
            const rangeBase = repair
              ? (await fixture.snapshot()).publication![
                  kind === "ci" ? "ciRepair" : "conflictRepair"
                ]!.attempts.at(-1)!.base
              : base;
            const commits = await Promise.all(
              (
                await git(
                  options.cwd,
                  "log",
                  "--topo-order",
                  "--format=%H",
                  `${rangeBase}..HEAD`,
                )
              )
                .split("\n")
                .map(async (sha) => ({
                  sha,
                  message: await git(
                    options.cwd,
                    "show",
                    "-s",
                    "--format=%B",
                    sha,
                  ),
                })),
            );
            await publish(assignment.path, {
              outcome: "committed",
              summary: "Completed",
              commits,
              findings_file: null,
              ...(text.startsWith("Implementation assignment\n")
                ? {
                    pr_title: "fix: [issue-50] repair build",
                    pr_body: "Repair.\n\nCloses #50",
                  }
                : {}),
            });
          }
        },
        async closeTab(tab) {
          assert.ok(tabs.has(tab));
        },
      });
      const result = await executeCli(
        kind === "ci"
          ? [...implementationCommand, "--no-auto-merge"]
          : implementationCommand,
        { ...fixture.dependencies, gitWorkspace: workspace },
      );
      assert.match(
        result.summary.tickets![0]!.detail,
        kind === "ci" ? /CI-ready/u : /delivered/u,
        JSON.stringify(result),
      );
      const saved = await fixture.snapshot();
      assert.equal(saved.base, base);
      assert.equal(
        saved.publication![kind === "ci" ? "ciRepair" : "conflictRepair"]!
          .consumed,
        emptyFirst ? 2 : 1,
      );
      assert.equal(pushed.length, 2);
      assert.equal(pushed[0]!.branch, saved.branch);
      assert.equal(pushed[1]!.branch, saved.branch);
      assert.notEqual(pushed[1]!.worktree, saved.worktree);
      assert.equal(
        await git(origin, "rev-parse", `refs/heads/${saved.branch}`),
        pushed[1]!.head,
      );
      assert.equal(
        await git(checkout, "merge-base", pushed[0]!.head, pushed[1]!.head),
        pushed[0]!.head,
      );
      assert.notEqual(
        saved.publication![
          kind === "ci" ? "ciRepair" : "conflictRepair"
        ]!.attempts.at(-1)!.branch,
        saved.branch,
      );
      assert.equal(
        await git(origin, "rev-parse", "refs/heads/main"),
        targetBase,
      );
      if (kind === "conflict") {
        assert.notEqual(targetBase, base);
        assert.deepEqual(
          saved.publication!.conflictRepair!.attempts.at(-1)!.result!.commits,
          [
            {
              sha: targetBase,
              message: "Advance target\n\nThis commit has a body.",
            },
            { sha: pushed[1]!.head, message: "fix: conflict repair" },
          ],
        );
        assert.equal(
          await git(checkout, "merge-base", targetBase, pushed[1]!.head),
          targetBase,
        );
        if (emptyFirst)
          assert.match(
            saved.publication!.conflictRepair!.attempts[0]!.verificationError!,
            /Target Branch SHA/u,
          );
        for (const resource of [
          saved,
          ...saved.publication!.conflictRepair!.attempts,
        ]) {
          await assert.rejects(access(resource.worktree), { code: "ENOENT" });
          assert.equal(
            await git(
              checkout,
              "for-each-ref",
              "--format=%(refname)",
              `refs/heads/${resource.branch}`,
            ),
            "",
          );
          await assert.rejects(access(resource.invocation!.path), {
            code: "ENOENT",
          });
        }
      } else {
        assert.deepEqual(
          saved.publication!.ciRepair!.attempts.at(-1)!.result!.commits,
          [
            {
              sha: await git(checkout, "rev-parse", `${pushed[1]!.head}^`),
              message: "fix: ci repair",
            },
            { sha: pushed[1]!.head, message: "fix: CI follow-up" },
          ],
        );
      }
      assert.equal(await git(checkout, "rev-parse", "HEAD"), base);
      assert.equal(fixture.publicationState.creations, 1);
      assert.equal(fixture.dependencies.pauses.length, 0);
      for (const env of environments) assert.deepEqual(env, {});
    });
  }
}
