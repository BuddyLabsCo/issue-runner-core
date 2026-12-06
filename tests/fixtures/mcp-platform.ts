import { runCli } from "../../src/cli-entry.ts";
import { executeCli } from "../../src/cli.ts";
import { registerLiveRun } from "../../src/adapters/run-registry.ts";
import { TerminalOperator } from "../../src/adapters/terminal.ts";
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
  const result = await executeCli(args, {
    ...fixture,
    operator: new TerminalOperator(),
    registerRun: registerLiveRun,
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
  process.exitCode = result.exitCode;
}
