import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { validConfig } from "../support/cli-project.ts";
import {
  deferred,
  implementationProgress,
} from "../support/implementation-run.ts";
import type {
  ConfirmationStatus,
  TerminalConfirmations,
} from "../../src/run/confirmations.ts";
import { sessionClosures } from "../support/scripted-adapter.ts";
import { child, parentDeliveryRun, parentRun } from "../support/parent-run.ts";

await test(
  "unsupported Run-level skip keeps sibling mutations gated until cancellation",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await parentRun(t, [child(51), child(52)], {
      ...validConfig,
      operationRetry: 0,
    });
    const siblingHeld = deferred<void>();
    const releaseSibling = deferred<void>();
    const firstPause = deferred<void>();
    const secondPause = deferred<void>();
    const firstAnswer = deferred<string>();
    const secondAnswer = deferred<string>();
    const siblingMutation = deferred<void>();
    const tracker = fixture.dependencies.tracker;
    const read = tracker.readIssueStart.bind(tracker);
    tracker.readIssueStart = async (...args) => {
      const result = await read(...args);
      if (args[1] === 52) {
        siblingHeld.resolve();
        await releaseSibling.promise;
      }
      return result;
    };
    fixture.dependencies.gitWorkspace.fetchTargetBranch = async () => {
      await siblingHeld.promise;
      throw new Error("shared Target Branch unavailable");
    };
    const assign = fixture.dependencies.tracker.addAssignee.bind(
      fixture.dependencies.tracker,
    );
    fixture.dependencies.tracker.addAssignee = async (
      repository,
      number,
      account,
    ) => {
      if (number === 52) siblingMutation.resolve();
      await assign(repository, number, account);
    };
    let pauses = 0;
    fixture.dependencies.operator.pause = (message) => {
      assert.match(message, /shared Target Branch unavailable/);
      assert.doesNotMatch(message, /s to skip/);
      if (++pauses === 1) {
        firstPause.resolve();
        return firstAnswer.promise;
      }
      secondPause.resolve();
      return secondAnswer.promise;
    };
    const running = fixture.run();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await firstPause.promise;
      releaseSibling.resolve();
      firstAnswer.resolve("s");
      await secondPause.promise;
      await Promise.race([
        siblingMutation.promise,
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, 100);
        }),
      ]);
      assert.equal(
        fixture.writes.includes("assignee:52"),
        false,
        "unsupported input must not authorize a sibling mutation while the next pause is open",
      );
    } finally {
      clearTimeout(deadline);
      releaseSibling.resolve();
      firstAnswer.resolve("q");
      secondAnswer.resolve("q");
      await running;
    }
    assert.equal((await running).summary.outcome, "cancelled");
    assert.equal(pauses, 2);
  },
);

await test(
  "a queued Run Pause gates a concurrent Batch before CLI promotion",
  { timeout: 10_000 },
  async (t) => {
    const fixture = await parentDeliveryRun(
      t,
      [child(51), child(52), child(53)],
      {
        ...validConfig,
        operationRetry: 0,
      },
    );
    const firstPrompt = deferred<void>();
    const queued = deferred<void>();
    const siblingHeld = deferred<void>();
    const releaseSibling = deferred<void>();
    const releaseFetch = deferred<void>();
    const bothDispatched = deferred<void>();
    const answer = deferred<string>();
    let control!: TerminalConfirmations;
    Object.assign(fixture.dependencies, {
      onPauseControl(value: TerminalConfirmations) {
        control = value;
      },
    });
    Object.assign(fixture.dependencies.operator, {
      confirmationStatus(status: ConfirmationStatus) {
        if (status.pending.length) queued.resolve();
      },
      pause(message: string) {
        assert.match(message, /Issue #51.*Issue inspection unavailable/);
        firstPrompt.resolve();
        return answer.promise;
      },
    });
    const tracker = fixture.dependencies.tracker;
    const originalRead = tracker.readIssueStart.bind(tracker);
    tracker.readIssueStart = async (...args) => {
      if (args[1] === 51) {
        await siblingHeld.promise;
        throw new Error("Issue inspection unavailable");
      }
      if (args[1] === 52) await releaseFetch.promise;
      if (args[1] === 53) {
        siblingHeld.resolve();
        await releaseSibling.promise;
      }
      return originalRead(...args);
    };
    let fetches = 0;
    const fetch = fixture.dependencies.gitWorkspace.fetchTargetBranch.bind(
      fixture.dependencies.gitWorkspace,
    );
    fixture.dependencies.gitWorkspace.fetchTargetBranch = async (...args) => {
      if (++fetches === 1) throw new Error("shared branch unavailable");
      return fetch(...args);
    };
    const submit = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
      await submit(tab, text);
      if (fixture.dispatched.length === 2) bothDispatched.resolve();
    };
    const running = fixture.run();
    try {
      await firstPrompt.promise;
      releaseFetch.resolve();
      await queued.promise;
      const [issue, run] = control.pauses;
      assert.deepEqual(issue!.scope, {
        kind: "issue",
        issue: { issueNumber: 51 },
      });
      assert.equal(issue!.operation, "start_issue");
      assert.equal(run!.scope.kind, "run");
      assert.equal(run!.state, "queued");
      assert.equal(run!.operation, "fetch_target_branch");
      assert.ok(run!.logPath);
      assert.deepEqual(run!.allowedActions, ["retry", "cancel"]);
      releaseSibling.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      assert.equal(fixture.writes.includes("assignee:53"), false);
      assert.deepEqual(fixture.dispatched, []);
      await control.respondToPause(control.runId, run!.pauseId, "retry");
      await bothDispatched.promise;
      assert.deepEqual(
        control.pauses.map((p) => p.pauseId),
        [issue!.pauseId],
      );
      assert.deepEqual([...fixture.dispatched].sort(), [52, 53]);
      await control.respondToPause(control.runId, issue!.pauseId, "skip");
      answer.resolve("");
      assert.equal((await running).summary.outcome, "incomplete");
      assert.equal(fetches, 2);
      assert.equal(fixture.writes.includes("assignee:51"), false);
    } finally {
      releaseFetch.resolve();
      releaseSibling.resolve();
      answer.resolve("q");
      fixture.controller.abort();
      await running;
    }
  },
);

for (const response of ["", "q"] as const) {
  await test(
    `an Issue Pause leaves sibling Agent dispatch available before ${response === "" ? "retry" : "cancellation"}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await parentDeliveryRun(t, [child(51), child(52)], {
        ...validConfig,
        operationRetry: 0,
      });
      const paused = deferred<void>();
      const siblingInspecting = deferred<void>();
      const siblingDispatched = deferred<void>();
      const answer = deferred<string>();
      let failed = false;
      const inspect = fixture.dependencies.gitWorkspace.inspect.bind(
        fixture.dependencies.gitWorkspace,
      );
      fixture.dependencies.gitWorkspace.inspect = async (input) => {
        if (input.worktree.endsWith("ticket-51") && !failed) {
          failed = true;
          await siblingInspecting.promise;
          throw new Error("Git temporarily unavailable");
        }
        if (input.worktree.endsWith("ticket-52")) {
          siblingInspecting.resolve();
          await paused.promise;
        }
        return inspect(input);
      };
      fixture.dependencies.operator.pause = async (message) => {
        assert.match(message, /Issue #51.*Git temporarily unavailable/);
        paused.resolve();
        return answer.promise;
      };
      const submit = fixture.dependencies.terminalPlugin.onInput.bind(
        fixture.dependencies.terminalPlugin,
      );
      fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
        await submit(tab, text);
        if (fixture.dispatched.includes(52)) siblingDispatched.resolve();
      };
      const running = fixture.run();
      try {
        await siblingDispatched.promise;
        assert.deepEqual(fixture.dispatched, [52]);
      } finally {
        answer.resolve(response);
      }
      const result = await running;
      assert.equal(
        result.summary.outcome,
        response === "" ? "succeeded" : "cancelled",
      );
      assert.deepEqual(
        [...fixture.dispatched].sort(),
        response === "" ? [51, 52] : [52],
      );
    },
  );
}

for (const sharedFailure of [false, true]) {
  await test(`an Issue-local failure leaves sibling Operator input active until ${sharedFailure ? "a shared input failure" : "retry"}`, async (t) => {
    const fixture = await parentDeliveryRun(t, [child(51), child(52)], {
      ...validConfig,
      operationRetry: 0,
    });
    const assigned = deferred<void>();
    const paused = deferred<void>();
    const answer = deferred<string>();
    let pauseSignal: AbortSignal | undefined;
    const failed = deferred<void>();
    let lookupFailed = false;
    fixture.dependencies.operator.pause = async (
      _message: string,
      signal?: AbortSignal,
    ) => {
      pauseSignal = signal;
      paused.resolve();
      return answer.promise;
    };
    const inspect = fixture.dependencies.gitWorkspace.inspect.bind(
      fixture.dependencies.gitWorkspace,
    );
    fixture.dependencies.gitWorkspace.inspect = async (input) => {
      if (!lookupFailed && input.worktree.endsWith("ticket-51")) {
        await assigned.promise;
        lookupFailed = true;
        throw new Error("Git unavailable");
      }
      return inspect(input);
    };
    const submitText = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    const closeSession = sessionClosures(fixture.dependencies.adapter);
    let failedOnce = false;
    fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
      if (text.startsWith("Implementation assignment\n")) {
        assigned.resolve();
        await paused.promise;
        if (!failedOnce) {
          failedOnce = true;
          failed.resolve();
          closeSession(tab);
          return;
        }
      }
      await submitText(tab, text);
    };
    const running = fixture.run();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await failed.promise;
      await Promise.race([
        running.then(() =>
          assert.fail(
            "Issue-local failure must not terminate the unresolved sibling pause",
          ),
        ),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, 100);
        }),
      ]);
      assert.equal(pauseSignal?.aborted, false);
      if (sharedFailure)
        answer.reject(new Error("shared Operator input failed"));
      else answer.resolve("");
      const result = await running;
      assert.equal(result.summary.outcome, "failed");
      assert.match(
        result.summary.failure!,
        sharedFailure
          ? /shared Operator input failed/u
          : /Agent Session unexpectedly closed/u,
      );
      const sibling = await implementationProgress(fixture.directory, 51);
      if (sharedFailure) assert.equal(sibling.phase, "reserved");
      else assert.equal(sibling.publication?.phase, "delivered");
      assert.equal(
        (await implementationProgress(fixture.directory, 52)).phase,
        "implementing",
      );
      assert.equal(
        fixture.children[0]!.state,
        sharedFailure ? "open" : "closed",
      );
      assert.equal(fixture.children[1]!.state, "open");
      assert.equal(fixture.merged.size, sharedFailure ? 0 : 1);
    } finally {
      clearTimeout(deadline);
      answer.resolve("");
      await running;
    }
  });
}

await test(
  "explicit cancellation closes real Operator input after an Issue-local sibling failure",
  { timeout: 10_000 },
  async (t) => {
    const childProcess = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import assert from "node:assert/strict";
      import test from "node:test";
      import { TerminalOperator } from ${JSON.stringify(new URL("../../src/adapters/terminal.ts", import.meta.url).href)};
      import { parentRun, child } from ${JSON.stringify(new URL("../support/parent-run.ts", import.meta.url).href)};
      import { validConfig } from ${JSON.stringify(new URL("../support/cli-project.ts", import.meta.url).href)};
      import { sessionClosures } from ${JSON.stringify(new URL("../support/scripted-adapter.ts", import.meta.url).href)};
      await test("real paused input", async (t) => {
        const fixture = await parentRun(t, [child(51), child(52)], { ...validConfig, operationRetry: 0 });
        let assigned;
        const taskStarted = new Promise((resolve) => { assigned = resolve; });
        let paused;
        const inputStarted = new Promise((resolve) => { paused = resolve; });
        class ObservedOperator extends TerminalOperator {
          pause(message, signal) {
            const result = super.pause(message, signal);
            paused();
            return result;
          }
        }
        fixture.dependencies.operator = new ObservedOperator(fixture.controller.signal);
        const inspect = fixture.dependencies.gitWorkspace.inspect.bind(fixture.dependencies.gitWorkspace);
        fixture.dependencies.gitWorkspace.inspect = async (input) => {
          if (input.worktree.endsWith("ticket-51")) {
            await taskStarted;
            throw new Error("Git unavailable");
          }
          return inspect(input);
        };
        const closeSession = sessionClosures(fixture.dependencies.adapter);
        const submit = fixture.dependencies.terminalPlugin.onInput.bind(fixture.dependencies.terminalPlugin);
        fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
          if (text.startsWith("Implementation assignment\\n")) {
            assigned();
            await inputStarted;
            console.log("ISSUE_FAILURE");
            closeSession(tab);
            return;
          }
          return submit(tab, text);
        };
        const result = await fixture.run();
        assert.equal(result.summary.outcome, "cancelled");
        assert.equal(fixture.controller.signal.aborted, false);
        console.log("COMPLETED_WITH_OPEN_STDIN");
      });
    `,
      ],
      { signal: t.signal },
    );
    let stdout = "";
    let cancelled = false;
    let stderr = "";
    childProcess.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      if (stdout.includes("ISSUE_FAILURE") && !cancelled) {
        cancelled = true;
        childProcess.stdin.write("q\n");
      }
    });
    childProcess.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    const result: unknown[] = await once(childProcess, "close");
    assert.equal(result[0], 0, `${stdout}\n${stderr}`);
    assert.match(stdout, /COMPLETED_WITH_OPEN_STDIN/u);
  },
);
