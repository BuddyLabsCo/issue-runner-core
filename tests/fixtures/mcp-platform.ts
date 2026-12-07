import { runCli } from "../../src/cli-entry.ts";
import { launchCli } from "../../src/cli.ts";
import { createCliDependencies } from "../support/cli-dependencies.ts";

const args = process.argv.slice(2);
const fixture = createCliDependencies(process.cwd());
if (args[0] === "mcp") {
  await runCli({
    ...fixture,
    adapter: {
      contractVersion: 1,
      createPlatformAdapter() {
        throw new Error("MCP must not create an Adapter");
      },
    },
  });
} else {
  await launchCli(fixture, {
    clock: fixture.clock,
    gitWorkspace: fixture.gitWorkspace,
    tracker: {
      ...fixture.tracker,
      getTicket: () => Promise.reject(new Error("Issue unavailable")),
    },
    codeHost: {
      ...fixture.codeHost,
      resolveTargetBranch: () =>
        Promise.reject(new Error("Branch unavailable")),
    },
  });
}
