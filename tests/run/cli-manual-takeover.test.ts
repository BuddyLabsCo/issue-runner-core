/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile } from "node:fs/promises";
import { executeCli } from "../../src/cli.ts";
import {
  committed,
  implementationCommand,
  implementationRun,
  publish,
} from "../support/implementation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";

for (const scenario of [
  "missing",
  "probe-mismatch",
  "returned-mismatch",
  "malformed-handle",
] as const) {
  await test(`manual takeover ${scenario} validates exact identity without business dispatch`, async (t) => {
    const fixture = await implementationRun(t);
    const handle = {};
    const manual = {};
    const reference = "verified-native";
    let manualMessages = 0;
    let manualClosed = 0;
    let pauses = 0;
    fixture.dependencies.operator.pause = async (message) => {
      assert.match(message, /Manual takeover failed/);
      pauses++;
      return "";
    };
    const result = await executeCli(implementationCommand, {
      ...fixture.dependencies,
      adapter: {
        contractVersion: 1,
        async createPlatformAdapter() {
          return {
            async dispose() {
              /* No Run-level resources. */
            },
            async startSession() {
              return { handle, nativeSessionReference: reference };
            },
            async resumeSession() {
              if (scenario === "malformed-handle")
                return {
                  handle: null as unknown as object,
                  nativeSessionReference: reference,
                };
              return {
                handle: manual,
                ...(scenario === "returned-mismatch"
                  ? { nativeSessionReference: "wrong-native" }
                  : {}),
              };
            },
            async sendMessage(target, message) {
              if (target === handle) {
                fixture.state.evidence.commits = committed().commits;
                await publish(
                  (await fixture.snapshot()).invocation!.path,
                  committed(),
                );
              } else {
                assert.equal(target, manual);
                manualMessages++;
                assert.match(message.text, /^Session Probe/);
                await publish(String(promptAssignment(message.text).path), {
                  sessionid:
                    scenario === "probe-mismatch" ? "wrong-native" : reference,
                });
              }
            },
            async closeSession(target) {
              if (target === manual) manualClosed++;
              else assert.equal(target, handle);
            },
          };
        },
      },
    });
    assert.match(result.summary.tickets![0]!.detail, /CI-ready/);
    assert.equal(
      manualMessages,
      scenario === "missing" || scenario === "probe-mismatch" ? 1 : 0,
    );
    assert.equal(pauses, scenario === "missing" ? 0 : 1);
    assert.equal(
      manualClosed,
      scenario === "returned-mismatch" || scenario === "probe-mismatch" ? 1 : 0,
    );
    const saved = await fixture.snapshot();
    assert.equal(saved.roles.implement!.sessionid, reference);
    await access(saved.worktree);
    const audit = await readFile(result.logPath!, "utf8");
    if (scenario.endsWith("mismatch")) {
      assert.match(
        audit,
        /expected \\"verified-native\\".*observed \\"wrong-native\\"/,
      );
    }
    if (scenario === "probe-mismatch") {
      assert.ok(
        result.summary.retainedEvidence!.some(({ paths }) =>
          paths.some((file) => file.includes("manual-probe")),
        ),
      );
    }
  });
}
