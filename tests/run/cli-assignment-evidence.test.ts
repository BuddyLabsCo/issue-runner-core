/* eslint-disable @typescript-eslint/require-await -- Scripted external boundaries. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFile, unlink } from "node:fs/promises";
import { reviewRun, findings, fixCommit } from "../support/review-run.ts";
import { ciRepairRun, repairCommit } from "../support/ci-repair-run.ts";
import { conflictRepairRun } from "../support/conflict-repair-run.ts";
import { documentationRun } from "../support/documentation-run.ts";
import { promptAssignment } from "../support/prompt-assignment.ts";
import type { ImplementationProgress } from "../../src/recovery.ts";
import type {
  AgentEvent,
  AgentMessage,
  PlatformAdapter,
} from "../../src/adapter.ts";
import {
  committed,
  implementationCommit,
  implementationRun,
  publish,
} from "../support/implementation-run.ts";

for (const [name, create, prefix] of [
  ["Probe", implementationRun, "Session Probe"],
  ["Implementation", implementationRun, "Implementation assignment"],
  ["Review", (t: TestContext) => reviewRun(t, 1), "Review assignment"],
  [
    "Review fix",
    async (t: TestContext) => {
      const fixture = await reviewRun(t, 1);
      fixture.reviewState.onReview = findings;
      return fixture;
    },
    "Fix assignment",
  ],
  ["CI repair", ciRepairRun, "CI repair assignment"],
  ["conflict repair", conflictRepairRun, "Conflict repair assignment"],
  ["Documentation", documentationRun, "Documentation assignment"],
] as const) {
  for (const mode of ["recovery", "correction"] as const) {
    await test(
      `${name} ${mode} preserves the assignment and accepts verified evidence`,
      { timeout: 10_000 },
      async (t) => {
        const fixture = await create(t);
        const factory = fixture.dependencies.adapter.createPlatformAdapter.bind(
          fixture.dependencies.adapter,
        );
        const callbacks = new Map<object, (event: AgentEvent) => void>();
        let original: AgentMessage | undefined;
        let file: string;
        let evidence: Record<string, unknown>;
        let accepted: Record<string, unknown>;
        let active: string;
        const completedPhases: string[] = [];
        fixture.state.onClose = async () => {
          completedPhases.push((await fixture.snapshot()).phase);
        };
        let recovered = false;
        fixture.dependencies.adapter.createPlatformAdapter = async (
          ...args
        ) => {
          const base = await factory(...args);
          return {
            ...base,
            async subscribeSessionEvents(handle, callback) {
              callbacks.set(handle, callback);
              return async () => {
                callbacks.delete(handle);
              };
            },
            async sendMessage(handle, message) {
              if (!original?.assignmentId && message.text.startsWith(prefix)) {
                original = message;
                file = promptAssignment(message.text).path;
                await base.sendMessage(handle, message);
                evidence = JSON.parse(await readFile(file, "utf8")) as Record<
                  string,
                  unknown
                >;
                accepted =
                  name === "Probe"
                    ? { sessionid: "replacement-native" }
                    : { ...evidence, summary: "Accepted replacement evidence" };
                if (mode === "recovery") {
                  await unlink(file);
                  callbacks.get(handle)!({ type: "input_ready" });
                  callbacks.get(handle)!({ type: "input_ready" });
                } else await publish(file, {});
              } else if (
                original?.assignmentId &&
                message.assignmentId === original.assignmentId
              ) {
                assert.equal(recovered, false);
                assert.notEqual(message.messageId, original.messageId);
                const next = promptAssignment(message.text).path;
                if (mode === "recovery") {
                  assert.equal(next, file);
                  assert.match(
                    message.text,
                    /^Continue (?:unfinished work|the unfinished Session Probe)/u,
                  );
                } else {
                  assert.notEqual(next, file);
                  assert.match(
                    message.text,
                    /Correct the (?:previous Probe|.*handoff)/u,
                  );
                  await publish(file, evidence); // Distinct valid superseded evidence.
                }
                recovered = true;
                active = next;
                await publish(next, accepted);
                callbacks.get(handle)!({ type: "input_ready" });
              } else await base.sendMessage(handle, message);
            },
          } satisfies PlatformAdapter;
        };
        const result = await fixture.run();
        assert.equal(
          result.summary.outcome,
          name === "Documentation" || name === "conflict repair"
            ? "succeeded"
            : "incomplete",
          JSON.stringify(result),
        );
        assert.ok(recovered);
        const saved: ImplementationProgress = await fixture.snapshot();
        const stage =
          name === "Review"
            ? saved.reviews![0]!
            : name === "Review fix"
              ? saved.reviews![0]!.fix!
              : name === "CI repair"
                ? saved.publication!.ciRepair!.attempts[0]!
                : name === "conflict repair"
                  ? saved.publication!.conflictRepair!.attempts[0]!
                  : saved;
        if (name !== "Probe")
          assert.equal(stage.assignmentId, original!.assignmentId);
        if (name === "Probe") {
          assert.equal(saved.probe!.assignmentId, original!.assignmentId);
          assert.equal(saved.probe!.completed, true);
          assert.equal(saved.probe!.budget![mode], 1);
          assert.equal(saved.probe!.uncertainSubmission, undefined);
          assert.equal(saved.probe!.path, active!);
          assert.equal(saved.roles.implement!.sessionid, accepted!.sessionid);
          assert.deepEqual(saved.result, committed());
          assert.equal(fixture.state.taskCount, 1);
        } else {
          assert.deepEqual(stage.result, accepted!);
          assert.equal(stage.invocation!.path, active!);
          assert.equal(stage.uncertainSubmission, undefined);
          assert.equal(stage.budget![mode], 1);
        }
        assert.equal(stage.superseded.includes(file!), mode === "correction");
        const phase =
          name === "Review"
            ? "review_completed"
            : name === "Review fix"
              ? "fix_review_completed"
              : name === "CI repair"
                ? "ci_repair_completed"
                : name === "conflict repair"
                  ? "conflict_repair_completed"
                  : name === "Documentation"
                    ? "documentation_completed"
                    : "implementation_completed";
        assert.ok(
          completedPhases.includes(phase),
          JSON.stringify(completedPhases),
        );
        if (name === "CI repair" || name === "conflict repair") {
          const attempt =
            saved.publication![
              name === "CI repair" ? "ciRepair" : "conflictRepair"
            ]!.attempts[0]!;
          assert.equal(attempt.pushed, true);
          assert.equal(attempt.verificationError, undefined);
          assert.equal(saved.publication!.pullRequest!.number, 81);
          assert.equal(
            saved.publication!.phase,
            name === "conflict repair" ? "delivered" : "checks_ready",
          );
          assert.equal(
            (await fixture.dependencies.codeHost.listPullRequests())[0]!
              .headSha,
            repairCommit.sha,
          );
        } else if (name === "Documentation") {
          assert.equal(saved.publication!.phase, "delivered");
          assert.equal(fixture.state.ticket.state, "closed");
        } else {
          assert.match(result.summary.tickets![0]!.detail, /CI-ready/u);
          assert.equal(
            saved.publication!.headSha,
            name === "Review fix" ? fixCommit.sha : implementationCommit.sha,
          );
        }
        assert.equal(fixture.dependencies.pauses.length, 0);
      },
    );
  }
}
