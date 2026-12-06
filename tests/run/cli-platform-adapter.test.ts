/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import { executeCli } from "../../src/cli.ts";
import { createCliDependencies } from "../support/cli-dependencies.ts";
import { createProject, validConfig } from "../support/cli-project.ts";
import type {
  PlatformAdapter,
  PlatformAdapterModule,
  AgentMessage,
} from "../../src/adapter.ts";
import { access, readFile, stat } from "node:fs/promises";
import {
  committed,
  deferred,
  implementationCommand,
  implementationRun,
  onlyRunId,
  publish,
} from "../support/implementation-run.ts";
import path from "node:path";
import { child, parentRun } from "../support/parent-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

const run = ["run", "--project", "demo", "--parent", "48"];

function unusedAdapter(): PlatformAdapter {
  return {
    async startSession() {
      assert.fail("unexpected start");
    },
    async resumeSession() {
      assert.fail("unexpected resume");
    },
    async sendMessage() {
      assert.fail("unexpected message");
    },
    async closeSession() {
      assert.fail("unexpected close");
    },
    async dispose() {
      /* No Run-level resources. */
    },
  };
}

await test("CLI passes opaque settings and disposes the transferred Adapter", async (t) => {
  const config = { nested: [null, false, "  opaque  "] };
  const { root } = await createProject(t, {
    ...validConfig,
    platformAdapter: config,
  });
  const deps = createCliDependencies(root);
  let disposed = 0;
  const result = await executeCli(run, {
    ...deps,
    adapter: {
      contractVersion: 1,
      async createPlatformAdapter(settings) {
        assert.deepEqual(settings, config);
        return {
          ...unusedAdapter(),
          async dispose() {
            disposed++;
          },
        };
      },
    },
  });
  assert.equal(result.summary.outcome, "no_work", result.summary.failure);
  assert.equal(disposed, 1);
});

await test("invalid modules and methods fail before any workflow effect", async (t) => {
  const { root } = await createProject(t);
  let wrongVersionCalls = 0;
  for (const module of [
    null,
    {
      contractVersion: 2,
      createPlatformAdapter() {
        wrongVersionCalls++;
        return Promise.resolve(unusedAdapter());
      },
    },
    { contractVersion: 1 },
    ...[
      "startSession",
      "resumeSession",
      "sendMessage",
      "closeSession",
      "dispose",
      "subscribeSessionEvents",
      "onCoreNotification",
    ].map((method) => ({
      contractVersion: 1,
      async createPlatformAdapter() {
        return { ...unusedAdapter(), [method]: false };
      },
    })),
  ]) {
    const deps = createCliDependencies(root);
    const result = await executeCli(run, {
      ...deps,
      adapter: module as unknown as PlatformAdapterModule,
    });
    assert.equal(result.summary.outcome, "failed");
    assert.equal(result.logPath, null);
    assert.deepEqual(deps.effects, []);
    assert.deepEqual(deps.reads, []);
    if (module?.contractVersion === 2)
      assert.match(result.summary.failure!, /contractVersion 1/);
  }
  assert.equal(wrongVersionCalls, 0);
});

await test("a late Adapter transfer after cancellation is disposed once", async (t) => {
  const { root } = await createProject(t);
  const factory = deferred<PlatformAdapter>();
  const entered = deferred<void>();
  const disposed = deferred<void>();
  let disposalCount = 0;
  const controller = new AbortController();
  const deps = createCliDependencies(root);
  const running = executeCli(run, {
    ...deps,
    signal: controller.signal,
    adapter: {
      contractVersion: 1,
      createPlatformAdapter() {
        entered.resolve();
        return factory.promise;
      },
    },
  });
  await entered.promise;
  controller.abort();
  const result = await running;
  assert.equal(result.summary.outcome, "cancelled");
  assert.equal(result.logPath, null);
  factory.resolve({
    ...unusedAdapter(),
    async dispose() {
      disposalCount++;
      disposed.resolve();
    },
  });
  await disposed.promise;
  assert.equal(disposalCount, 1);
  assert.deepEqual(deps.effects, []);
  assert.deepEqual(deps.reads, []);
});

await test("required-only Adapter delivers a verified PR and transfers exact native conversation for manual takeover", async (t) => {
  const fixture = await implementationRun(t);
  const reference = "native/$&/$`/$'/reference";
  const handle = {};
  const manualHandle = {};
  const messages: AgentMessage[] = [];
  let closed = false;
  let resumed = false;
  let disposed = false;
  const adapter: PlatformAdapter = {
    ...unusedAdapter(),
    async startSession(options) {
      assert.equal(options.command, validConfig.agents.implement.start);
      assert.equal(options.cwd, (await fixture.snapshot()).worktree);
      assert.ok((await stat(options.cwd)).isDirectory());
      assert.equal(options.signal.aborted, false);
      return { handle }; // Explicit Probe fallback.
    },
    async sendMessage(target, message) {
      assert.equal(target, handle);
      messages.push(message);
      if (message.text.startsWith("Session Probe\n")) {
        await publish(String(promptAssignment(message.text).path), {
          sessionid: reference,
        });
      } else {
        const saved = await fixture.snapshot();
        assert.deepEqual(saved.roles.implement, {
          sessionid: reference,
          resume: `any-cli --resume "${reference}"`,
        });
        fixture.state.evidence.commits = committed().commits;
        await publish(saved.invocation!.path, committed());
      }
    },
    async closeSession(target) {
      assert.equal(target, handle);
      assert.ok((await fixture.snapshot()).result);
      closed = true;
    },
    async resumeSession(options) {
      assert.ok(closed);
      assert.equal(options.nativeSessionReference, reference);
      assert.equal(options.command, `any-cli --resume "${reference}"`);
      assert.equal(options.cwd, (await fixture.snapshot()).worktree);
      resumed = true;
      return { handle: manualHandle, nativeSessionReference: reference };
    },
    async dispose() {
      disposed = true;
    },
  };
  const result = await executeCli(implementationCommand, {
    ...fixture.dependencies,
    adapter: {
      contractVersion: 1,
      async createPlatformAdapter() {
        return adapter;
      },
    },
  });
  assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
  assert.equal((await fixture.snapshot()).publication?.phase, "checks_ready");
  assert.equal(messages.length, 2);
  assert.notEqual(messages[0]!.messageId, messages[1]!.messageId);
  assert.notEqual(messages[0]!.assignmentId, messages[1]!.assignmentId);
  assert.ok(closed && resumed && disposed);
});

await test("a resumed Session without a returned reference must Probe the exact saved conversation", async (t) => {
  const fixture = await implementationRun(t);
  fixture.state.onTask = async () => fixture.controller.abort();
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const checkpoint = await fixture.snapshot();
  const reference = checkpoint.roles.implement!.sessionid;
  const handle = {};
  const messages: AgentMessage[] = [];
  const controller = new AbortController();
  fixture.dependencies.operator.pause = async () => "q";
  const result = await executeCli(implementationCommand, {
    ...fixture.dependencies,
    signal: controller.signal,
    adapter: {
      contractVersion: 1,
      async createPlatformAdapter() {
        return {
          ...unusedAdapter(),
          async resumeSession(options) {
            assert.equal(options.nativeSessionReference, reference);
            assert.equal(options.command, checkpoint.roles.implement!.resume);
            return { handle };
          },
          async sendMessage(target, message) {
            assert.equal(target, handle);
            messages.push(message);
            assert.match(message.text, /^Session Probe/);
            await publish(String(promptAssignment(message.text).path), {
              sessionid: "wrong-conversation",
            });
          },
        };
      },
    },
  });
  assert.equal(result.summary.outcome, "cancelled");
  assert.equal(messages.length, 1);
  assert.deepEqual(
    (await fixture.snapshot()).roles.implement,
    checkpoint.roles.implement,
  );
  assert.ok((await fixture.snapshot()).launchPending);
});

await test("uncertain initial launch retains its diagnostic and requires explicit restart on rerun", async (t) => {
  const fixture = await implementationRun(t);
  let launches = 0;
  fixture.dependencies.operator.pause = async () => "q";
  const adapter: PlatformAdapter = {
    ...unusedAdapter(),
    async startSession() {
      launches++;
      throw new Error(
        "start acknowledgement lost; retained platform resource session-123",
      );
    },
  };
  const deps = {
    ...fixture.dependencies,
    adapter: {
      contractVersion: 1 as const,
      async createPlatformAdapter() {
        return adapter;
      },
    },
  };
  const result = await executeCli(implementationCommand, deps);
  assert.equal(result.summary.outcome, "cancelled");
  assert.match(
    await readFile(result.logPath!, "utf8"),
    /retained platform resource session-123/,
  );
  const checkpoint = await fixture.snapshot();
  assert.ok(checkpoint.launchPending);
  assert.equal(checkpoint.roles.implement, undefined);
  const next = await executeCli(implementationCommand, {
    ...deps,
    signal: new AbortController().signal,
  });
  assert.equal(next.summary.outcome, "cancelled");
  assert.equal(launches, 1);
  assert.deepEqual(await fixture.snapshot(), checkpoint);
});

for (const identity of [
  "",
  " ",
  "latest",
  "last",
  "live_run_id",
  "ownership_id",
  "execution_id",
  null,
  42,
]) {
  await test(`invalid initial Probe identity ${String(identity)} pauses before business dispatch and retains evidence`, async (t) => {
    const fixture = await implementationRun(t);
    fixture.state.onProbe = async (assignment) => {
      await publish(String(assignment.path), {
        sessionid:
          identity === "live_run_id"
            ? await onlyRunId(fixture.directory)
            : identity === "ownership_id" || identity === "execution_id"
              ? (await fixture.snapshot())[identity]
              : identity,
      });
    };
    let pauses = 0;
    fixture.dependencies.operator.pause = async () => {
      pauses++;
      return "q";
    };
    const result = await fixture.run();
    assert.equal(result.summary.outcome, "cancelled");
    assert.equal(pauses, 1);
    assert.equal(fixture.state.probeCount, 1);
    assert.equal(fixture.state.taskCount, 0);
    assert.deepEqual(fixture.state.closedTabs, []);
    const saved = await fixture.snapshot();
    assert.equal(saved.roles.implement, undefined);
    assert.ok(saved.launchPending);
    await access(saved.worktree);
    await access(saved.probe!.path);
    assert.match(
      await readFile(result.logPath!, "utf8"),
      /Invalid native session identity/,
    );
  });
}

for (const assignmentId of ["", 42, null]) {
  await test(`malformed restored Assignment ${String(assignmentId)} cannot dispatch`, async (t) => {
    const fixture = await implementationRun(t);
    fixture.state.onTask = async () => fixture.controller.abort();
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    const saved = await fixture.snapshot();
    await publish(
      path.join(fixture.directory, "recovery", `${saved.input_hash}-50.json`),
      { ...saved, assignmentId },
    );
    fixture.dependencies.signal = new AbortController().signal;
    let pauses = 0;
    fixture.dependencies.operator.pause = async () => {
      pauses++;
      return "q";
    };
    const before = fixture.state.submissions.length;
    assert.equal((await fixture.run()).summary.outcome, "cancelled");
    assert.equal(pauses, 1);
    assert.equal(fixture.state.submissions.length, before);
    assert.equal((await fixture.snapshot()).assignmentId, assignmentId);
  });
}

await test("scripted Adapter passes absent resume identity through and verifies Probe before resuming business Handoff", async (t) => {
  const fixture = await implementationRun(t);
  fixture.state.onTask = async () => fixture.controller.abort();
  assert.equal((await fixture.run()).summary.outcome, "cancelled");
  const saved = await fixture.snapshot();
  const ref = saved.roles.implement!.sessionid;
  fixture.dependencies.signal = new AbortController().signal;
  const before = fixture.state.submissions.length;
  const commands: string[] = [];
  fixture.dependencies.terminalPlugin.execute = async (_tab, command) => {
    commands.push(command);
    return commands.length === 1 ? undefined : ref;
  };
  const submit = fixture.dependencies.terminalPlugin.onInput.bind(
    fixture.dependencies.terminalPlugin,
  );
  fixture.dependencies.terminalPlugin.onInput = async (handle, text, chord) => {
    await submit(handle, text, chord);
    if (text === "continue") {
      assert.equal((await fixture.snapshot()).roles.implement!.sessionid, ref);
      assert.equal((await fixture.snapshot()).launchPending, undefined);
      fixture.state.evidence.commits = committed().commits;
      await publish(saved.invocation!.path, committed());
    }
  };
  const result = await fixture.run();
  assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
  assert.deepEqual(commands, [
    saved.roles.implement!.resume,
    saved.roles.implement!.resume,
  ]);
  const submissions = fixture.state.submissions.slice(before);
  assert.equal(submissions.length, 2);
  assert.match(submissions[0]!.text, /^Session Probe/);
  assert.equal(submissions[1]!.text, "continue");
  assert.equal(submissions[0]!.tab, submissions[1]!.tab);
  assert.ok((await fixture.snapshot()).result);
});

await test("concurrent sibling Issues cannot claim the same live Session handle", async (t) => {
  const fixture = await parentRun(t, [child(51), child(52)]);
  const firstMessage = deferred<void>();
  const shared = {};
  let starts = 0;
  let submissions = 0;
  let closes = 0;
  fixture.dependencies.operator.pause = async (message) => {
    assert.match(message, /restart the entire Issue/);
    return "q";
  };
  const result = await executeCli(
    ["run", "--project", "demo", "--parent", "48"],
    {
      ...fixture.dependencies,
      adapter: {
        contractVersion: 1,
        async createPlatformAdapter() {
          return {
            ...unusedAdapter(),
            async startSession() {
              if (++starts === 2) await firstMessage.promise;
              return {
                handle: shared,
                nativeSessionReference: "shared-native",
              };
            },
            async sendMessage(handle) {
              assert.equal(handle, shared);
              submissions++;
              firstMessage.resolve();
            },
            async closeSession() {
              closes++;
            },
          };
        },
      },
    },
  );
  assert.equal(result.summary.outcome, "cancelled");
  assert.equal(starts, 2);
  assert.equal(submissions, 1);
  assert.equal(closes, 0);
  assert.match(
    await readFile(result.logPath!, "utf8"),
    /Invalid or duplicate owned Session handle/,
  );
});
