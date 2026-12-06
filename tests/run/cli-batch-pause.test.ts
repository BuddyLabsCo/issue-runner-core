import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { validConfig } from "../support/cli-project.ts";
import {
  deferred,
  implementationProgress,
} from "../support/implementation-run.ts";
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

for (const response of ["", "q"] as const) {
  await test(`a non-Agent pause gates sibling operations and dispatch until ${response === "" ? "retry" : "cancellation"}`, async (t) => {
    const fixture = await parentRun(t, [child(51), child(52)], {
      ...validConfig,
      operationRetry: 0,
    });
    const paused = deferred<void>();
    const siblingObserved = deferred<void>();
    const siblingInspecting = deferred<void>();
    const answer = deferred<string>();
    let waiting = false;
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
        siblingObserved.resolve();
      }
      return inspect(input);
    };
    fixture.dependencies.operator.pause = async (message) => {
      if (message.includes("Integration is not scripted in this fixture"))
        return "s";
      waiting = true;
      paused.resolve();
      const result = await answer.promise;
      waiting = false;
      return result;
    };
    let opens = 0;
    const createTab = fixture.dependencies.terminalPlugin.createTab.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.createTab = async (options) => {
      assert.equal(
        waiting,
        false,
        "a paused Run must not open another Agent tab",
      );
      opens += 1;
      return createTab(options);
    };
    const running = fixture.run();
    try {
      await siblingObserved.promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assert.equal(opens, 0);
    } finally {
      answer.resolve(response);
    }
    const result = await running;
    assert.equal(
      result.summary.outcome,
      response === "" ? "incomplete" : "cancelled",
    );
    assert.deepEqual(
      [...fixture.dispatched].sort(),
      response === "" ? [51, 52] : [],
    );
  });

  await test(`a pause gates Probe submission in an already-open sibling tab until ${response === "" ? "retry" : "cancellation"}`, async (t) => {
    const fixture = await parentRun(t, [child(51), child(52)], {
      ...validConfig,
      operationRetry: 0,
    });
    const starting = deferred<void>();
    const paused = deferred<void>();
    const startupFinished = deferred<void>();
    const answer = deferred<string>();
    let failed = false;
    const inspect = fixture.dependencies.gitWorkspace.inspect.bind(
      fixture.dependencies.gitWorkspace,
    );
    fixture.dependencies.gitWorkspace.inspect = async (input) => {
      if (input.worktree.endsWith("ticket-51") && !failed) {
        failed = true;
        await starting.promise;
        throw new Error("Git temporarily unavailable");
      }
      return inspect(input);
    };
    const start = fixture.dependencies.terminalPlugin.execute.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.execute = async (tab, command) => {
      await start(tab, command);
      starting.resolve();
      await paused.promise;
      startupFinished.resolve();
      return undefined;
    };
    fixture.dependencies.operator.pause = async (message) => {
      if (message.includes("Integration is not scripted in this fixture"))
        return "s";
      paused.resolve();
      return answer.promise;
    };
    const submitted: string[] = [];
    const submitText = fixture.dependencies.terminalPlugin.onInput.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
      submitted.push(text);
      await submitText(tab, text);
    };
    const running = fixture.run();
    try {
      await startupFinished.promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(submitted, [validConfig.agents.implement.start]);
    } finally {
      answer.resolve(response);
    }
    const result = await running;
    assert.equal(
      result.summary.outcome,
      response === "" ? "incomplete" : "cancelled",
    );
    assert.deepEqual(
      [...fixture.dispatched].sort(),
      response === "" ? [51, 52] : [],
    );
    if (response === "q")
      assert.deepEqual(submitted, [validConfig.agents.implement.start]);
  });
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
    let failedOnce = false;
    fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
      if (text.startsWith("Implementation assignment\n")) {
        assigned.resolve();
        await paused.promise;
        if (!failedOnce) {
          failedOnce = true;
          failed.resolve();
          throw new Error("sibling transport failed");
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
          : /sibling transport failed/u,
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
        const submit = fixture.dependencies.terminalPlugin.onInput.bind(fixture.dependencies.terminalPlugin);
        fixture.dependencies.terminalPlugin.onInput = async (tab, text) => {
          if (text.startsWith("Implementation assignment\\n")) {
            assigned();
            await inputStarted;
            console.log("ISSUE_FAILURE");
            throw new Error("sibling transport failed");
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
