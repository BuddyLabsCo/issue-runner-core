/* eslint-disable @typescript-eslint/require-await -- Scripted subprocess dependencies. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  child,
  parentDependencies,
  parentDeliveryDependencies,
} from "../support/parent-run.ts";
import { OperationStopped } from "../../src/run/operations.ts";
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
} else if (process.env.RUNNER_STATUS_SCENARIO) {
  const scenario = process.env.RUNNER_STATUS_SCENARIO;
  const children =
    scenario === "success" ? [child(51), child(52)] : [child(51)];
  const { dependencies } = parentDeliveryDependencies(
    parentDependencies(process.cwd(), join(process.cwd(), "demo"), children),
    children,
  );
  if (scenario === "failed") {
    dependencies.tracker.discoverParent = async () => {
      throw new OperationStopped("scripted discovery failure");
    };
  } else if (scenario === "success") {
    const close = dependencies.tracker.closeTicket.bind(dependencies.tracker);
    dependencies.tracker.closeTicket = async (repository, number) => {
      await close(repository, number);
      if (number === 51) children.push(child(53));
    };
  }
  const send = dependencies.terminalPlugin.onInput.bind(
    dependencies.terminalPlugin,
  );
  dependencies.terminalPlugin.onInput = async (tab, message) => {
    if (message.startsWith("Implementation assignment")) {
      while (!existsSync(join(process.cwd(), "release-agent"))) await delay(20);
    }
    await send(tab, message);
  };
  const close = dependencies.terminalPlugin.closeTab.bind(
    dependencies.terminalPlugin,
  );
  dependencies.terminalPlugin.closeTab = async (tab) => {
    await close(tab);
    console.log("Session cleanup complete");
  };
  await launchCli(dependencies, dependencies);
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
