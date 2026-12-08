/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  NativeConversation,
  ownSessions,
} from "../../src/agent/conversation.ts";
import { deferred } from "../support/implementation-run.ts";
import type { AgentMessage, PlatformAdapter } from "../../src/adapter.ts";

for (const decision of ["dispatch", "cancel", "cancel-before-queue"] as const) {
  await test(
    `queued submission waits for a timed-out predecessor: ${decision}`,
    { timeout: 10_000 },
    async (t) => {
      const entered = deferred<void>();
      const ack = deferred<void>();
      const messages: AgentMessage[] = [];
      const adapter: PlatformAdapter = {
        async startSession() {
          return { handle: {} };
        },
        async resumeSession() {
          assert.fail("unexpected resume");
        },
        async sendMessage(_handle, message) {
          messages.push(message);
          if (messages.length === 1) {
            entered.resolve();
            await ack.promise;
          }
        },
        async closeSession() {
          /* Owned representation released. */
        },
        async dispose() {
          /* No Run-level resources. */
        },
      };
      const conversation = new NativeConversation(ownSessions(adapter));
      await conversation.open(
        { cwd: tmpdir(), label: "test" },
        { start: "agent", resume: "agent {sessionref}" },
      );
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const first = conversation.submit({
        text: "line one\nline two\n",
        assignmentId: "assignment",
        handoffPath: path.join(tmpdir(), "test-first.json"),
        messageId: randomUUID(),
      });
      const timedOut = assert.rejects(
        first,
        /message delivery is uncertain.*timed out/,
      );
      await entered.promise;
      t.mock.timers.tick(60_000);
      await timedOut;
      if (decision === "cancel-before-queue") conversation.revoke();
      const second = conversation.submit({
        text: "next",
        assignmentId: "assignment",
        handoffPath: path.join(tmpdir(), "test-next.json"),
        messageId: randomUUID(),
      });
      let settled = false;
      const outcome = second.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      if (decision !== "cancel-before-queue") {
        t.mock.timers.tick(60_001);
        await setImmediate();
        assert.equal(settled, false);
      }
      assert.deepEqual(
        messages.map((message) => message.text),
        ["line one\nline two\n"],
      );
      if (decision !== "dispatch") {
        conversation.revoke();
        await assert.rejects(second, { name: "AbortError" });
        await setImmediate();
        ack.resolve();
        await setImmediate();
        assert.equal(messages.length, 1);
        await conversation.close();
        return;
      }
      ack.resolve();
      assert.equal(await second, true);
      await outcome;
      assert.deepEqual(
        messages.map((message) => message.text),
        ["line one\nline two\n", "next"],
      );
      assert.notEqual(messages[0]!.messageId, messages[1]!.messageId);
      await conversation.close();
    },
  );
}
