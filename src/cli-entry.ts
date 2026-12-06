import { executeCli } from "./cli.ts";
import { runMcp } from "./adapters/mcp.ts";
import { registerLiveRun } from "./adapters/run-registry.ts";
import { TerminalOperator } from "./adapters/terminal.ts";
import type { PlatformAdapterModule } from "./adapter.ts";

export interface CliOptions {
  commandName: string;
  commandVersion: string;
  adapter: PlatformAdapterModule;
}

export async function runCli(options: CliOptions): Promise<void> {
  if (process.argv[2] === "mcp") {
    await runMcp();
    return;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const result = await executeCli(process.argv.slice(2), {
      ...options,
      launchDirectory: process.cwd(),
      operator: new TerminalOperator(controller.signal),
      signal: controller.signal,
      registerRun: registerLiveRun,
    });
    process.exitCode = result.exitCode;
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}
