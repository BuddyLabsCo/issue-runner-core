/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import type { AuditEvent } from "../../src/audit.ts";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import {
  executionCheckpointPath,
  type ImplementationProgress,
} from "../../src/recovery.ts";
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
import { testPause } from "../support/pause.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

for (const decision of [
  "retry",
  "cancel",
  "recovery",
  "external-rerun",
  "checks-resolved",
  "late-pause",
] as const) {
  await test(
    `a queued Run Pause preserves CI rerun admission for ${decision}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await batchRun(t);
      const issuePaused = deferred<void>();
      const admissionBlocked = deferred<void>();
      const latePause = deferred<string>();
      const runQueued = deferred<void>();
      const releaseCheckpoint = deferred<void>();
      const checkpointSaved = deferred<void>();
      const answer = deferred<string>();
      let control!: TerminalConfirmations;
      Object.assign(fixture.dependencies, {
        onPauseControl(value: TerminalConfirmations) {
          control = value;
          const advance = value.advance.bind(value);
          value.advance = (scope, action, signal) => {
            if (
              scope.kind === "issue" &&
              scope.issue.issueNumber === 52 &&
              value.pauses.some((p) => p.scope.kind === "run")
            )
              admissionBlocked.resolve();
            return advance(scope, action, signal);
          };
        },
      });
      Object.assign(fixture.dependencies.operator, {
        confirmationStatus(status: ConfirmationStatus) {
          if (status.pending.length) runQueued.resolve();
        },
        pause(message: string) {
          if (message.includes("CI evidence gate")) return answer.promise;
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
      let externalRerun = false;
      let checksPassed = false;
      let observedExternal = false;
      let observations = 0;
      fixture.state.onChecks = async (number) => {
        const pr = (
          await fixture.dependencies.codeHost.listPullRequests()
        ).find((pr) => pr.number === number)!;
        return pr.branch.endsWith("ticket-52") && !posts && !checksPassed
          ? [{ ...failedCheck, actionsRunId: "12345" }]
          : [];
      };
      fixture.dependencies.codeHost.observeActionsRun = async () => {
        if (decision === "late-pause" && ++observations === 2) {
          void testPause(control, "CI evidence gate").catch(() => undefined);
          latePause.resolve(
            control.pauses.find((p) => p.message === "CI evidence gate")!
              .pauseId,
          );
        }
        if (externalRerun) {
          observedExternal = true;
          checksPassed = true;
        }
        return {
          attempt: posts || externalRerun ? 2 : 1,
          status: "completed",
          conclusion: posts || externalRerun ? "success" : "failure",
        };
      };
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
            if (rerun?.retryable) {
              held = true;
              await issuePaused.promise;
              void testPause(control, "CI checkpoint gate").catch(
                () => undefined,
              );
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

      const running = fixture.run();
      try {
        await runQueued.promise;
        const [issue, run] = control.pauses;
        assert.equal(issue!.scope.kind, "issue");
        assert.equal(run!.scope.kind, "run");
        assert.equal(run!.state, "queued");
        releaseCheckpoint.resolve();
        await checkpointSaved.promise;
        // Observe admission waiting, not a timeout or a cancelled checkpoint.
        await admissionBlocked.promise;
        assert.equal(posts, 0, "a queued Run Pause must gate the actual POST");
        const blocked = await implementationProgress(fixture.directory, 52);
        if (
          decision === "retry" ||
          decision === "cancel" ||
          decision === "recovery"
        )
          assert.equal(
            blocked.publication!.ciRepair!.attempts.at(-1)!.actionsRerun
              ?.retryable,
            true,
          );
        const cancel = decision === "cancel" || decision === "recovery";
        if (decision === "external-rerun") externalRerun = true;
        if (decision === "checks-resolved") checksPassed = true;
        await control.respondToPause(
          control.runId,
          run!.pauseId,
          cancel ? "cancel" : "retry",
        );
        if (!cancel) {
          await control.respondToPause(control.runId, issue!.pauseId, "retry");
          if (decision === "late-pause") {
            const pauseId = await latePause.promise;
            assert.equal(posts, 0);
            externalRerun = true;
            await control.respondToPause(control.runId, pauseId, "retry");
          }
          const result = await running;
          assert.equal(result.summary.outcome, "succeeded");
          assert.equal(posts, decision === "retry" ? 1 : 0);
          const audit = (await fs.readFile(result.logPath!, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as AuditEvent);
          assert.equal(
            audit
              .reverse()
              .find(
                (event) =>
                  event.operation === "rerun_failed_actions_jobs" &&
                  event.target === "ticket:52",
              )!.result,
            posts ? "succeeded" : "skipped",
          );
          if (decision === "external-rerun" || decision === "late-pause")
            assert.equal(observedExternal, true);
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
          if (decision === "recovery") {
            // Restore the bytes captured before the graceful cancellation catch repaired anything.
            await publish(
              executionCheckpointPath(
                fixture.directory,
                blocked.input_hash,
                52,
              ),
              blocked,
            );
            fixture.dependencies.signal = new AbortController().signal;
            fixture.dependencies.operator.pause = async (message) => {
              assert.match(message, /Issue #51.*inspection unavailable/u);
              return "";
            };
            const recovered = await fixture.run();
            assert.ok(
              ["completed", "PR ready"].includes(
                recovered.summary.tickets!.find(
                  (ticket) => ticket.ticket === 52,
                )!.status,
              ),
              JSON.stringify(recovered),
            );
            assert.equal(
              posts,
              1,
              "matching recovery must dispatch the known-unsent rerun",
            );
          }
        }
      } finally {
        issuePaused.resolve();
        admissionBlocked.resolve();
        latePause.resolve("");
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
