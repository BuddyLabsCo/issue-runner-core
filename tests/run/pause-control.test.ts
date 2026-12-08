import assert from "node:assert/strict";
import test from "node:test";
import { TerminalConfirmations } from "../../src/run/confirmations.ts";
import { deferred } from "../support/implementation-run.ts";

await test("Core consumes decisions by Run and Pause ID, with queued scope gating and no stale CLI response", async () => {
  const input = [deferred<string>(), deferred<string>()];
  const displayed: string[] = [];
  const controller = new AbortController();
  const queue = new TerminalConfirmations(
    {
      write() {
        /* No output needed. */
      },
      pause(message) {
        displayed.push(message);
        return input[displayed.length - 1]!.promise;
      },
    },
    controller.signal,
    "run-1",
    () => controller.abort(),
  );
  const first = queue.open({
    scope: { kind: "issue", issue: { issueNumber: 51 } },
    operation: "inspect",
    message: "Inspect Issue 51",
    reason: {
      code: "FAILED",
      message: "Inspection failed \u001b[31mghp_example_token\u001b[0m",
    },
    openedAt: "2026-01-01T00:00:00.000Z",
    allowedActions: ["retry", "skip", "cancel"],
  });
  const second = queue.open({
    scope: { kind: "run" },
    operation: "fetch",
    message: "Fetch branch",
    reason: { code: "FAILED", message: "Fetch failed" },
    openedAt: "2026-01-01T00:00:00.000Z",
    allowedActions: ["retry", "cancel"],
  });
  const [active, queued] = queue.pauses;
  assert.equal(active!.state, "active");
  assert.equal(active!.reason.message, "Inspection failed [redacted]");
  assert.equal(queued!.state, "queued");
  assert.notEqual(active!.pauseId, queued!.pauseId);
  let started = false;
  const work = queue.advance(
    { kind: "issue", issue: { issueNumber: 52 } },
    () => {
      started = true;
      return Promise.resolve();
    },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started, false);
  await assert.rejects(
    queue.respondToPause("other-run", queued!.pauseId, "retry"),
    /RUN_NOT_FOUND/,
  );
  await assert.rejects(
    queue.respondToPause("run-1", queued!.pauseId, "skip"),
    /ACTION_NOT_ALLOWED/,
  );
  await queue.respondToPause("run-1", queued!.pauseId, "retry");
  assert.deepEqual(
    queue.pauses.map((p) => p.pauseId),
    [active!.pauseId],
  );
  assert.equal(await second, "");
  await work;
  assert.equal(started, true);
  await queue.respondToPause("run-1", active!.pauseId, "skip");
  await assert.rejects(
    queue.respondToPause("run-1", active!.pauseId, "retry"),
    /PAUSE_NOT_FOUND/,
  );
  input[0]!.resolve("");
  assert.equal(await first, "s");
  assert.deepEqual(queue.pauses, []);
  assert.deepEqual(displayed, ["Inspect Issue 51"]);
});

await test("an accepted active decision promotes the next prompt and a late answer cannot consume it", async () => {
  const answers = [deferred<string>(), deferred<string>(), deferred<string>()];
  const displayed: string[] = [];
  const controller = new AbortController();
  const unsupported = deferred<void>();
  const control = new TerminalConfirmations(
    {
      write(message) {
        if (message === "Unsupported input.") unsupported.resolve();
      },
      pause(message) {
        displayed.push(message);
        return answers[displayed.length - 1]!.promise;
      },
    },
    controller.signal,
    "run-1",
    () => controller.abort(new Error("cancelled")),
  );
  const details = {
    scope: { kind: "issue", issue: { issueNumber: 51 } } as const,
    operation: "submit_text",
    message:
      "Uncertain message delivery: c to continue, r to retry, q to cancel",
    reason: { code: "DELIVERY_UNCERTAIN", message: "Delivery uncertain" },
    openedAt: "2026-01-01T00:00:00.000Z",
    allowedActions: ["continue", "retry", "cancel"] as const,
  };
  let continued = 0;
  const first = control.open(details).then((answer) => {
    continued++;
    return answer;
  });
  const second = control.open(details);
  const [active, queued] = control.pauses;
  await new Promise<void>((resolve) => setImmediate(resolve));
  await control.respondToPause(control.runId, active!.pauseId, "continue");
  assert.equal(continued, 0, "acceptance precedes the action");
  assert.equal(await first, "c");
  assert.equal(continued, 1);
  assert.equal(control.pauses[0]!.pauseId, queued!.pauseId);
  answers[0]!.resolve("q");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.signal.aborted, false);
  assert.equal(control.pauses[0]!.pauseId, queued!.pauseId);
  answers[1]!.resolve("");
  await unsupported.promise;
  assert.equal(
    control.pauses[0]!.pauseId,
    queued!.pauseId,
    "Enter cannot guess between continue and retry",
  );
  answers[2]!.resolve("r");
  assert.equal(await second, "r");
  const renewed = control.open(details);
  const fresh = control.pauses[0]!.pauseId;
  assert.notEqual(fresh, queued!.pauseId);
  await assert.rejects(
    control.respondToPause(control.runId, queued!.pauseId, "retry"),
    { code: "PAUSE_NOT_FOUND" },
  );
  const invalidated = assert.rejects(renewed, /Issue ended/);
  control.invalidateIssue(51);
  await invalidated;
  await assert.rejects(control.respondToPause(control.runId, fresh, "cancel"), {
    code: "PAUSE_NOT_FOUND",
  });
  assert.equal(controller.signal.aborted, false);
  control.finish();
  await assert.rejects(control.respondToPause(control.runId, fresh, "cancel"), {
    code: "RUN_COMPLETED",
  });
});

await test("cancellation consumes the Run and invalidates queued decisions", async () => {
  const controller = new AbortController();
  const control = new TerminalConfirmations(
    {
      write() {
        /* No output needed. */
      },
      pause: () =>
        new Promise(() => {
          /* Uncooperative input. */
        }),
    },
    controller.signal,
    "run-1",
    () => controller.abort(new Error("cancelled")),
  );
  const details = {
    scope: { kind: "run" } as const,
    operation: "fetch",
    message: "Retry fetch",
    reason: { code: "FAILED", message: "Fetch failed" },
    openedAt: "2026-01-01T00:00:00.000Z",
    allowedActions: ["retry", "cancel"] as const,
  };
  const first = control.open(details);
  const second = control.open(details);
  const [active, queued] = control.pauses;
  const rejected = assert.rejects(first, /cancelled/);
  await control.respondToPause(control.runId, queued!.pauseId, "cancel");
  assert.equal(
    controller.signal.aborted,
    false,
    "cancellation is acknowledged before execution",
  );
  assert.deepEqual(control.pauses, []);
  assert.equal(await second, "q");
  await rejected;
  assert.deepEqual(control.pauses, []);
  await assert.rejects(
    control.respondToPause(control.runId, active!.pauseId, "retry"),
    { code: "RUN_CANCELLING" },
  );
});

await test("end acknowledges once, invalidates every Pause and stops admission before cancellation", async () => {
  const run = new AbortController();
  let cancellations = 0;
  const control = new TerminalConfirmations(
    {
      write() {
        /* No output needed. */
      },
      pause: () =>
        new Promise(() => {
          /* Input stays pending. */
        }),
    },
    run.signal,
    "run-1",
    () => {
      cancellations++;
      run.abort(new Error("cancelled"));
    },
  );
  const details = {
    scope: { kind: "run" } as const,
    operation: "fetch",
    message: "Retry fetch",
    reason: { code: "FAILED", message: "Fetch failed" },
    openedAt: "2026-01-01T00:00:00.000Z",
    allowedActions: ["retry", "cancel"] as const,
  };
  const first = assert.rejects(control.open(details), /cancelled/);
  const second = assert.rejects(control.open(details), /cancelled/);
  const pauseId = control.pauses[0]!.pauseId;
  await control.end();
  await control.end();
  assert.equal(run.signal.aborted, false);
  assert.equal(control.cancelling, true);
  assert.deepEqual(control.pauses, []);
  await assert.rejects(
    control.respondToPause(control.runId, pauseId, "retry"),
    {
      code: "RUN_CANCELLING",
    },
  );
  const stopped = assert.rejects(
    control.advance({ kind: "run" }, () => {
      assert.fail("Admission after end");
    }),
    /cancelled/,
  );
  await Promise.all([first, second, stopped]);
  assert.equal(cancellations, 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(control.exitSignal.aborted, true);
});
