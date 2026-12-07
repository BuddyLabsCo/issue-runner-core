/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import {
  batchDocumentationRun,
  documentationNoChange,
} from "../support/batch-documentation-run.ts";
import { deferred, publish } from "../support/implementation-run.ts";
import { sessionClosures } from "../support/scripted-adapter.ts";
import { child, parentDeliveryRun, parentRun } from "../support/parent-run.ts";
import type { CoreNotification, RunStatus } from "../../src/adapter.ts";
import type { CliDependencies } from "../../src/cli.ts";
import type { AuditEvent } from "../../src/audit.ts";
import type { BatchProgress } from "../../src/recovery.ts";
import { RunFault } from "../../src/run/operations.ts";
import { validConfig } from "../support/cli-project.ts";

function observe(
  deps: CliDependencies,
  deliver?: (notification: CoreNotification) => void | Promise<void>,
) {
  let read: (() => RunStatus) | undefined;
  const events: {
    notification: CoreNotification;
    status: RunStatus | undefined;
  }[] = [];
  deps.registerRun = async (getRun) => {
    read = getRun;
    return async () => {
      read = undefined;
    };
  };
  const create = deps.adapter.createPlatformAdapter.bind(deps.adapter);
  deps.adapter.createPlatformAdapter = async (...args) => ({
    ...(await create(...args)),
    onCoreNotification(notification) {
      events.push({ notification, status: read?.() });
      return deliver?.(notification);
    },
  });
  return events;
}

await test("no work publishes final status before notifying and waiting for exit", async (t) => {
  const fixture = await parentRun(t, []);
  const deps: CliDependencies = fixture.dependencies;
  const events = observe(deps);
  deps.waitForExit = async () => {
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status?.state, "completed");
  };
  const result = await fixture.run();
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.outcome, "no_work");
  assert.deepEqual(
    events.map(({ notification }) => notification),
    [
      {
        type: "process",
        runId: result.summary.runId,
        event: "run_completed",
        message: "Run completed",
      },
    ],
  );
  assert.equal(events[0]?.status?.outcome, "no_work");
});

for (const failMaintenance of [false, true]) {
  await test(`delivery milestone precedes ${failMaintenance ? "failed" : "successful"} maintenance without releasing the Batch barrier`, async (t) => {
    const fixture = await batchDocumentationRun(t, [
      child(51, { labels: ["ready-for-agent", "Docs"] }),
      child(52),
    ]);
    const closeSession = failMaintenance
      ? sessionClosures(fixture.dependencies.adapter)
      : undefined;
    let closed = 0;
    const closeTab = fixture.dependencies.terminalPlugin.closeTab.bind(
      fixture.dependencies.terminalPlugin,
    );
    fixture.dependencies.terminalPlugin.closeTab = async (tab) => {
      await closeTab(tab);
      closed++;
    };
    let closedAtFinal = 0;
    const events = observe(fixture.dependencies, (notification) => {
      if (
        notification.type === "process" &&
        notification.event === "run_completed"
      )
        closedAtFinal = closed;
    });
    fixture.state.onDocument = async (file) => {
      assert.deepEqual(
        events.map(
          ({ notification }) =>
            notification.type === "process" && notification.event,
        ),
        ["batch_completed"],
      );
      const recovery = path.join(fixture.directory, "recovery");
      const batchFile = (await readdir(recovery)).find((name) =>
        name.endsWith("-batch.json"),
      )!;
      assert.equal(
        (
          JSON.parse(
            await readFile(path.join(recovery, batchFile), "utf8"),
          ) as BatchProgress
        ).completed,
        undefined,
      );
      await publish(file, documentationNoChange);
    };
    if (failMaintenance) {
      const submit = fixture.dependencies.terminalPlugin.onInput.bind(
        fixture.dependencies.terminalPlugin,
      );
      fixture.dependencies.terminalPlugin.onInput = async (
        tab,
        text,
        chord,
      ) => {
        await submit(tab, text, chord);
        if (text.startsWith("Documentation assignment\n")) closeSession!(tab);
      };
    }
    const result = await fixture.run();
    assert.equal(
      result.summary.outcome,
      failMaintenance ? "failed" : "succeeded",
    );
    const milestones = events.filter(
      ({ notification }) =>
        notification.type === "process" &&
        notification.event === "batch_completed",
    );
    assert.deepEqual(
      milestones.map(
        ({ notification }) =>
          notification.type === "process" &&
          notification.event === "batch_completed" &&
          notification.completedIssues,
      ),
      failMaintenance ? [[51, 52]] : [[51, 52], [100]],
    );
    for (const { notification, status } of milestones) {
      assert.ok(
        notification.type === "process" &&
          notification.event === "batch_completed",
      );
      assert.equal(status?.state, "running");
      for (const number of notification.completedIssues) {
        assert.equal(
          status.issues.find(({ issue }) => issue.issueNumber === number)
            ?.phase,
          "completed",
        );
      }
    }
    assert.equal(events.at(-1)?.status?.outcome, result.summary.outcome);
    assert.equal(
      events.at(-1)?.notification.type,
      failMaintenance ? "error" : "process",
    );
    if (!failMaintenance) assert.equal(closedAtFinal, 3);
  });
}

for (const mode of ["absent", "throw", "reject", "pending"] as const) {
  await test(
    `notification delivery (${mode}) does not stop or replay workflow or delay normal exit`,
    { timeout: 5000 },
    async (t) => {
      const fixture = await parentDeliveryRun(t, [child(51), child(52)], {
        ...validConfig,
        maxBatchSize: 1,
      });
      const delivery = new Promise<void>(() => {
        /* Simulate an unsettled delivery. */
      });
      const events =
        mode === "absent"
          ? []
          : observe(fixture.dependencies, () => {
              if (mode === "throw")
                throw new Error("delivery offline token=secret");
              if (mode === "reject")
                return Promise.reject(
                  new Error("delivery offline token=secret"),
                );
              return delivery;
            });
      const result = await fixture.run();
      assert.equal(result.exitCode, 0);
      assert.deepEqual(fixture.dispatched, [51, 52]);
      assert.deepEqual(fixture.closures, [51, 52, 48]);
      if (mode !== "absent") {
        assert.deepEqual(
          events.map(
            ({ notification }) =>
              notification.type === "process" &&
              (notification.event === "batch_completed"
                ? notification.completedIssues
                : notification.event),
          ),
          [[51], [52], "run_completed"],
        );
        assert.equal(events.at(-1)?.status?.state, "completed");
      }
      const diagnostics = fixture.dependencies.messages.filter((message) =>
        message.includes("Core notification failed"),
      );
      assert.equal(
        diagnostics.length,
        mode === "throw" || mode === "reject" ? 3 : 0,
      );
      assert.ok(
        diagnostics.every((message) => message.includes("token=[redacted]")),
      );
      if (diagnostics.length) {
        const audit = (await readFile(result.logPath!, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as AuditEvent);
        assert.ok(
          audit.some(
            (event) =>
              event.operation === "onCoreNotification" &&
              event.result === "failed" &&
              event.error?.includes("token=[redacted]"),
          ),
        );
      }
      assert.deepEqual(fixture.dependencies.pauses, []);
    },
  );
}

await test("a transient failure followed by successful retry emits only Run completion", async (t) => {
  const fixture = await parentRun(t, []);
  const events = observe(fixture.dependencies);
  let reads = 0;
  const getParent = fixture.dependencies.tracker.getParent.bind(
    fixture.dependencies.tracker,
  );
  fixture.dependencies.tracker.getParent = async (...args) => {
    if (++reads === 1) throw new Error("temporary failure");
    return getParent(...args);
  };
  assert.equal((await fixture.run()).summary.outcome, "no_work");
  assert.ok(reads >= 2);
  assert.deepEqual(
    events.map(
      ({ notification }) =>
        notification.type === "process" && notification.event,
    ),
    ["run_completed"],
  );
});

await test("an explicit cancel from a Pause emits no final notification", async (t) => {
  const fixture = await parentRun(t, []);
  const events = observe(fixture.dependencies);
  fixture.dependencies.tracker.getParent = async () => {
    throw new Error("unavailable");
  };
  fixture.dependencies.operator.pause = async () => "q";
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "cancelled");
  assert.equal(result.exitCode, 1);
  assert.deepEqual(
    events.map(({ notification }) => notification.type),
    ["pause"],
  );
});

for (const prReady of [false, true]) {
  await test(`${prReady ? "PR Ready" : "incomplete delivery"} emits Run completion with unchanged outcome and exit code`, async (t) => {
    const fixture = await parentDeliveryRun(t, [
      child(51, prReady ? {} : { labels: [] }),
    ]);
    const events = observe(fixture.dependencies);
    const result = await fixture.run(
      prReady ? ["--issue", "51", "--no-auto-merge"] : ["--parent", "48"],
    );
    assert.equal(result.summary.outcome, "incomplete");
    assert.equal(result.exitCode, 1);
    assert.deepEqual(
      events.map(
        ({ notification }) =>
          notification.type === "process" && notification.event,
      ),
      ["run_completed"],
    );
    assert.equal(events[0]?.status?.outcome, "incomplete");
    if (prReady)
      assert.equal(
        events[0]?.status?.issues.find(({ issue }) => issue.issueNumber === 51)
          ?.outcome,
        "pr_ready",
      );
  });
}

await test("a failed Run publishes one sanitized error before waiting for exit", async (t) => {
  const fixture = await parentRun(t, []);
  const deps: CliDependencies = fixture.dependencies;
  const events = observe(deps);
  fixture.dependencies.tracker.getParent = async () => {
    throw new RunFault("unavailable ghp_secret");
  };
  deps.waitForExit = async () => {
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status?.state, "completed");
  };
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "failed");
  assert.equal(result.exitCode, 1);
  assert.deepEqual(
    events.map(({ notification }) => notification),
    [
      {
        type: "error",
        runId: result.summary.runId,
        error: { code: "RUN_FAILED", message: "unavailable [redacted]" },
        logPath: result.logPath,
      },
    ],
  );
  assert.deepEqual(events[0]?.status?.failure, {
    code: "RUN_FAILED",
    message: "unavailable [redacted]",
  });
  assert.match(
    fixture.dependencies.messages.join("\n"),
    /unavailable \[redacted\]/,
  );
  assert.doesNotMatch(fixture.dependencies.messages.join("\n"), /ghp_secret/);
});

await test("abnormal exit before Adapter initialization is a CLI diagnostic only", async (t) => {
  const fixture = await parentRun(t, []);
  const deps: CliDependencies = fixture.dependencies;
  const events = observe(deps);
  deps.adapter.createPlatformAdapter = async () => {
    throw new Error("adapter unavailable token=secret");
  };
  const result = await fixture.run();
  assert.equal(result.summary.outcome, "failed");
  assert.equal(result.exitCode, 1);
  assert.deepEqual(events, []);
  assert.match(
    fixture.dependencies.messages.join("\n"),
    /Startup failed.*adapter unavailable token=\[redacted\]/,
  );
});

await test(
  "abnormal exit after Adapter initialization awaits its error delivery only, within a bound",
  { timeout: 5000 },
  async (t) => {
    const fixture = await parentDeliveryRun(t, [child(51)]);
    const deps: CliDependencies = fixture.dependencies;
    const errorStarted = deferred<void>();
    const errorDelivered = deferred<void>();
    const events = observe(deps, (notification) => {
      if (notification.type === "error") {
        errorStarted.resolve();
        return errorDelivered.promise;
      }
      return new Promise<void>(() => {
        /* Simulate an unsettled delivery. */
      });
    });
    const originalWrite = deps.operator.write.bind(deps.operator);
    deps.operator.write = (message) => {
      if (
        /^Issue\s+Status\s+PR\s+Detail/u.test(message) &&
        !message.includes("Run failed:")
      )
        throw new Error("terminal report failed password=secret");
      originalWrite(message);
    };
    deps.waitForExit = async () =>
      assert.fail("abnormal exit must bypass the normal exit gate");
    let exited = false;
    const running = fixture.run().finally(() => {
      exited = true;
    });
    await errorStarted.promise;
    await setImmediate();
    assert.equal(exited, false);
    // Leave both deliveries pending: only the bounded error attempt delays exit.
    const result = await running;
    assert.equal(result.exitCode, 1);
    assert.equal(result.summary.outcome, "failed");
    assert.equal(result.summary.tickets?.[0]?.status, "completed");
    assert.deepEqual(
      events.map(({ notification }) =>
        notification.type === "process"
          ? notification.event
          : notification.type,
      ),
      ["batch_completed", "error"],
    );
    assert.equal(events[1]?.status?.outcome, "failed");
    assert.equal(events[1]?.status?.issues[0]?.phase, "completed");
    assert.deepEqual(events[1]?.notification, {
      type: "error",
      runId: result.summary.runId,
      error: {
        code: "RUN_FAILED",
        message: "terminal report failed password=[redacted]",
      },
      logPath: result.logPath,
    });
  },
);

await test("an initialized Adapter receives a bounded error even if Run registration fails", async (t) => {
  const fixture = await parentRun(t, []);
  const deps: CliDependencies = fixture.dependencies;
  const errorStarted = deferred<void>();
  const delivered = deferred<void>();
  const events = observe(deps, () => {
    errorStarted.resolve();
    return delivered.promise;
  });
  deps.registerRun = async () => {
    throw new Error("registry unavailable");
  };
  let exited = false;
  const running = fixture.run().finally(() => {
    exited = true;
  });
  await errorStarted.promise;
  await setImmediate();
  assert.equal(exited, false);
  delivered.resolve();
  const result = await running;
  assert.equal(result.exitCode, 1);
  assert.equal(result.logPath, null);
  assert.deepEqual(events, [
    {
      notification: {
        type: "error",
        runId: result.summary.runId,
        error: { code: "RUN_FAILED", message: "registry unavailable" },
      },
      status: undefined,
    },
  ]);
});

for (const documentation of [false, true]) {
  await test(`standalone ${documentation ? "maintenance" : "Issue"} publishes its successful milestone`, async (t) => {
    const fixture = documentation
      ? await batchDocumentationRun(t, [])
      : await parentDeliveryRun(t, [child(51)]);
    const events = observe(fixture.dependencies);
    const result = await fixture.run(
      documentation ? ["--document"] : ["--issue", "51"],
    );
    assert.equal(result.exitCode, 0, result.summary.failure);
    const milestone = events[0]?.notification;
    assert.ok(
      milestone?.type === "process" && milestone.event === "batch_completed",
    );
    const number = documentation ? 100 : 51;
    assert.deepEqual(milestone.completedIssues, [number]);
    assert.equal(
      events[0]?.status?.issues.find(
        ({ issue }) => issue.issueNumber === number,
      )?.phase,
      "completed",
    );
    assert.deepEqual(events[1]?.notification, {
      type: "process",
      runId: result.summary.runId,
      event: "run_completed",
      message: "Run completed",
    });
    assert.equal(events.length, 2);
  });
}
