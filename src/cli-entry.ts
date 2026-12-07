import { launchCli } from "./cli.ts";
import type { PlatformAdapterModule } from "./adapter.ts";

export interface CliOptions {
  commandName: string;
  commandVersion: string;
  adapter: PlatformAdapterModule;
}

export async function runCli(options: CliOptions): Promise<void> {
  await launchCli(options);
}
