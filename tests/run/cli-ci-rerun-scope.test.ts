/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { AuditLog, type AuditEvent } from "../../src/audit.ts";
import type { ImplementationProgress } from "../../src/recovery.ts";
import type {
  ConfirmationStatus,
  TerminalConfirmations,
} from "../../src/run/confirmations.ts";
import { batchRun } from "../support/batch-integration-run.ts";
import { failedCheck } from "../support/ci-repair-run.ts";
import { validConfig } from "../support/cli-project.ts";
import {
  deferred,
  implementationProgress,
  publish,
} from "../support/implementation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

for (const decision of ["retry", "cancel"] as const) {
  await test(
    `a queued Run Pause during CI dispatch persistence gates the POST until ${decision}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await batchRun(t);
      const issuePaused = deferred<void>();
      const dispatchPersisting = deferred<void>();
      const runQueued = deferred<void>();
      const releaseCheckpoint = deferred<void>();
      const checkpointSaved = deferred<void>();
      const answer = deferred<string>();
      let control!: TerminalConfirmations;
      Object.assign(fixture.dependencies, {
        onPauseControl(value: TerminalConfirmations) {
          control = value;
        },
      });
      Object.assign(fixture.dependencies.operator, {
        confirmationStatus(status: ConfirmationStatus) {
          if (status.pending.length) runQueued.resolve();
        },
        pause(message: string) {
          assert.match(message, /Issue #51.*inspection unavailable/);
          issuePaused.resolve();
          return answer.promise;
        },
      });
      const inspect = fixture.dependencies.gitWorkspace.inspect.bind(
        fixture.dependencies.gitWorkspace,
      );
      let inspectionFailures = 0;
      fixture.dependencies.gitWorkspace.inspect = async (input) => {
        if (
          input.worktree.endsWith("ticket-51") &&
          inspectionFailures++ <= validConfig.operationRetry
        )
          throw new Error("inspection unavailable");
        return inspect(input);
      };
      const submit = fixture.dependencies.terminalPlugin.onInput.bind(
        fixture.dependencies.terminalPlugin,
      );
      fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
        if (text.startsWith("Session Probe\n")) {
          const assignment = promptAssignment(text);
          if (assignment.role === "ciRepair") {
            await publish(assignment.path, { sessionid: "ci-repair-52" });
            return;
          }
        } else if (text.startsWith("CI repair assignment\n")) {
          await publish(promptAssignment(text).path, {
            outcome: "no_change",
            summary: "Checks require a rerun",
            commits: [],
            findings_file: null,
          });
          return;
        }
        await submit(tab, text);
      };
      let posts = 0;
      fixture.state.onChecks = async (number) => {
        const pr = (
          await fixture.dependencies.codeHost.listPullRequests()
        ).find((pr) => pr.number === number)!;
        return pr.branch.endsWith("ticket-52") && !posts
          ? [{ ...failedCheck, actionsRunId: "12345" }]
          : [];
      };
      fixture.dependencies.codeHost.observeActionsRun = async () => ({
        attempt: posts ? 2 : 1,
        status: "completed",
        conclusion: posts ? "success" : "failure",
      });
      fixture.dependencies.codeHost.rerunFailedJobs = async () => {
        posts++;
      };

      const rename = fs.rename.bind(fs);
      let held = false;
      const renameMock = t.mock.method(
        fs,
        "rename",
        async (
          source: Parameters<typeof fs.rename>[0],
          destination: Parameters<typeof fs.rename>[1],
        ) => {
          if (
            !held &&
            typeof source === "string" &&
            source.endsWith("-52.json.tmp")
          ) {
            const progress = JSON.parse(
              await fs.readFile(source, "utf8"),
            ) as ImplementationProgress;
            const rerun =
              progress.publication?.ciRepair?.attempts.at(-1)?.actionsRerun;
            if (rerun && !rerun.retryable) {
              held = true;
              dispatchPersisting.resolve();
              await releaseCheckpoint.promise;
              await rename(source, destination);
              checkpointSaved.resolve();
              return;
            }
          }
          await rename(source, destination);
        },
      );
      syncBuiltinESMExports();

      const append = Reflect.get(AuditLog.prototype, "append");
      let auditFailed = false;
      t.mock.method(
        AuditLog.prototype,
        "append",
        async function (this: AuditLog, event: AuditEvent) {
          if (
            event.operation === "start_issue" &&
            event.target === "ticket:53" &&
            event.result === "succeeded" &&
            !auditFailed
          ) {
            auditFailed = true;
            await dispatchPersisting.promise;
            await issuePaused.promise;
            throw new Error("audit unavailable");
          }
          await append.call(this, event);
        },
      );

      const running = fixture.run();
      try {
        await runQueued.promise;
        const [issue, run] = control.pauses;
        assert.equal(issue!.scope.kind, "issue");
        assert.equal(run!.scope.kind, "run");
        assert.equal(run!.state, "queued");
        releaseCheckpoint.resolve();
        await checkpointSaved.promise;
        // Allow the completed persistence continuation to reach POST admission.
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(posts, 0, "a queued Run Pause must gate the actual POST");
        await control.respondToPause(control.runId, run!.pauseId, decision);
        if (decision === "retry") {
          await control.respondToPause(control.runId, issue!.pauseId, "retry");
          assert.equal((await running).summary.outcome, "succeeded");
          assert.equal(posts, 1);
        } else {
          assert.equal((await running).summary.outcome, "cancelled");
          assert.equal(posts, 0);
          const checkpoint = await implementationProgress(
            fixture.directory,
            52,
          );
          assert.equal(
            checkpoint.publication!.ciRepair!.attempts.at(-1)!.actionsRerun
              ?.retryable,
            true,
          );
        }
      } finally {
        issuePaused.resolve();
        dispatchPersisting.resolve();
        releaseCheckpoint.resolve();
        answer.resolve("q");
        fixture.controller.abort();
        await running;
        renameMock.mock.restore();
        syncBuiltinESMExports();
      }
    },
  );
}
