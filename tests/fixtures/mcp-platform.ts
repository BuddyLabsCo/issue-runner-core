/* eslint-disable @typescript-eslint/require-await -- Scripted subprocess dependencies. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  child,
  parentDependencies,
  parentDeliveryDependencies,
} from "../support/parent-run.ts";
import { TerminalOperator } from "../../src/adapters/terminal.ts";
import { AuditLog } from "../../src/audit.ts";
import { RunFault } from "../../src/run/operations.ts";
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
    scenario === "success"
      ? [child(51), child(52, { state: "closed", stateReason: "completed" })]
      : ["cancelled", "interrupted", "race"].includes(scenario)
        ? [child(51), child(52)]
        : [child(51)];
  const { dependencies } = parentDeliveryDependencies(
    parentDependencies(process.cwd(), join(process.cwd(), "demo"), children),
    children,
  );
  const gate = async (name: string) => {
    while (!existsSync(join(process.cwd(), name))) await delay(20);
  };
  if (["cancelled", "race"].includes(scenario)) {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original with its instance.
    const pause = TerminalOperator.prototype.pause;
    let first = true;
    TerminalOperator.prototype.pause = async function (...args) {
      const capture = first;
      first = false;
      if (!capture) console.log("Promoted CLI prompt opened");
      const answer = await pause.call(this, ...args);
      if (capture) {
        console.log("Old CLI answer captured");
        await gate("release-cli-answer");
        console.log("Old CLI answer released");
      }
      return answer;
    };
  }
  if (scenario === "final-audit") {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Invoke the original with its instance.
    const append = AuditLog.prototype.append;
    AuditLog.prototype.append = async function (event) {
      if (event.phase === "complete" && event.result === "succeeded") {
        console.log("Final audit append started");
        await gate("release-final-audit");
      }
      await append.call(this, event);
    };
  }
  const start = dependencies.tracker.readIssueStart.bind(dependencies.tracker);
  let discovered = false;
  dependencies.tracker.readIssueStart = async (...args) => {
    if (scenario === "success" && args[1] === 51 && !discovered) {
      console.log("Initial discovery waiting");
      await gate("release-discovery");
      discovered = true;
      children[1]!.state = "open";
      children[1]!.stateReason = null;
      children.push(child(53));
    }
    if (["cancelled", "race"].includes(scenario)) {
      if (args[1] === 52) await gate("release-fetch");
      console.log(`Issue ${args[1]} inspection attempt`);
      if (args[1] === 51 || scenario === "race")
        throw new Error("Issue inspection unavailable");
    }
    return start(...args);
  };
  if (scenario === "failed") {
    dependencies.gitWorkspace.push = async () => {
      throw new RunFault("scripted publication failure");
    };
  } else if (scenario === "cancelled") {
    dependencies.gitWorkspace.fetchTargetBranch = async () => {
      console.log("Fetch attempt");
      throw new Error("shared branch unavailable");
    };
  }
  const tabs = new Map<object, number>();
  const create = dependencies.terminalPlugin.createTab.bind(
    dependencies.terminalPlugin,
  );
  dependencies.terminalPlugin.createTab = async (options) => {
    const tab = await create(options);
    tabs.set(tab.handle, Number(/ticket-(\d+)$/u.exec(options.cwd)![1]));
    return tab;
  };
  const send = dependencies.terminalPlugin.onInput.bind(
    dependencies.terminalPlugin,
  );
  dependencies.terminalPlugin.onInput = async (tab, message) => {
    if (message.startsWith("Implementation assignment")) {
      if (scenario === "interrupted" && tabs.get(tab) === 52)
        return new Promise<void>(() => {
          // Simulate an unfinished Agent submission without keeping the process alive.
        });
      await gate(`release-agent-${tabs.get(tab)}`);
    }
    await send(tab, message);
  };
  const close = dependencies.terminalPlugin.closeTab.bind(
    dependencies.terminalPlugin,
  );
  dependencies.terminalPlugin.closeTab = async (tab) => {
    const number = tabs.get(tab);
    if (
      (scenario === "success" && number === 53) ||
      (scenario === "failed" && number === 51)
    ) {
      console.log("Final Session cleanup started");
      await gate(`release-close-${number}`);
    }
    await close(tab);
    console.log(`Session cleanup complete ${number}`);
  };
  const createAdapter = dependencies.adapter.createPlatformAdapter.bind(
    dependencies.adapter,
  );
  dependencies.adapter.createPlatformAdapter = async (...args) => {
    const adapter = await createAdapter(...args);
    return {
      ...adapter,
      async dispose() {
        console.log("Adapter disposal started");
        if (
          ["cancelled", "interrupted", "final-audit", "race"].includes(scenario)
        )
          await gate("release-disposal");
        await adapter.dispose();
        console.log("Adapter disposal complete");
      },
    };
  };
  await launchCli(dependencies, dependencies);
} else {
  await launchCli(fixture, {
    clock: fixture.clock,
    gitWorkspace: fixture.gitWorkspace,
    tracker: {
      ...fixture.tracker,
      getTicket: () => Promise.reject(new Error("Issue unavailable")),
      async getParent(_repository, number) {
        return { number, state: "closed", stateReason: "completed" };
      },
    },
    codeHost: {
      ...fixture.codeHost,
      async resolveTargetBranch() {
        if (!existsSync(join(process.cwd(), "release-branch")))
          throw new Error("Branch unavailable");
        return "resolved-branch";
      },
    },
  });
}
