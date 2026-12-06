import assert from "node:assert/strict";
import test from "node:test";
import { validConfig } from "../support/cli-project.ts";
import {
  deferred,
  implementationProgress,
} from "../support/implementation-run.ts";
import { child, parentRun } from "../support/parent-run.ts";

for (const response of ["", "q", null] as const) {
  await test(
    `an Issue Pause permits sibling PR creation before ${response === "" ? "retry" : response === "q" ? "q cancellation" : "EOF cancellation"}`,
    { timeout: 10_000 },
    async (t) => {
      const fixture = await parentRun(t, [child(51), child(52)], {
        ...validConfig,
        operationRetry: 0,
      });
      const releaseInspection = deferred<void>();
      const paused = deferred<void>();
      const answer = deferred<string | null>();
      let failed = false;
      const siblingCreated = deferred<void>();
      let listings = 0;
      let creations = 0;
      const inspect = fixture.dependencies.gitWorkspace.inspect.bind(
        fixture.dependencies.gitWorkspace,
      );
      fixture.dependencies.gitWorkspace.inspect = async (input) => {
        if (input.worktree.endsWith("ticket-51") && !failed) {
          failed = true;
          await releaseInspection.promise;
          throw new Error("Sibling Git unavailable");
        }
        return inspect(input);
      };
      fixture.dependencies.operator.pause = async (message) => {
        if (message.includes("Integration is not scripted in this fixture"))
          return "s";
        paused.resolve();
        return answer.promise;
      };
      const host = fixture.dependencies.codeHost;
      const list = host.listPullRequests.bind(host);
      host.listPullRequests = async () => {
        if (++listings === 1) {
          releaseInspection.resolve();
          await paused.promise;
        }
        return list();
      };
      const create = host.createPullRequest.bind(host);
      host.createPullRequest = async (input) => {
        creations++;
        const result = await create(input);
        if (creations === 1) siblingCreated.resolve();
        return result;
      };
      // Hold the sibling's reconciliation until the Issue Pause has opened.
      const running = fixture.run();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          paused.promise,
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Sibling pause did not start")),
              3000,
            );
          }),
        ]);
        clearTimeout(timeout);
        await siblingCreated.promise;
        assert.equal(creations, 1);
        assert.equal(
          (await implementationProgress(fixture.directory, 51)).phase,
          "reserved",
        );
      } finally {
        clearTimeout(timeout);
        releaseInspection.resolve();
        answer.resolve(response);
        await running;
      }
      const result = await running;
      assert.equal(
        result.summary.outcome,
        response === "" ? "incomplete" : "cancelled",
        JSON.stringify(result),
      );
      assert.equal(creations, response === "" ? 2 : 1);
    },
  );
}
