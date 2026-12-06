import { runCli, type CliOptions } from "issue-runner-core/cli";
import type { PlatformAdapterModule } from "issue-runner-core/adapter";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;

export type CliChecks = [
  Assert<
    Equal<
      CliOptions,
      {
        commandName: string;
        commandVersion: string;
        adapter: PlatformAdapterModule;
      }
    >
  >,
  Assert<Equal<typeof runCli, (options: CliOptions) => Promise<void>>>,
  Assert<Equal<keyof typeof import("issue-runner-core/cli"), "runCli">>,
];

// @ts-expect-error The application seam is private.
export type { CliDependencies } from "issue-runner-core/cli";
// @ts-expect-error Structured results are private to Core.
export type { CliResult } from "issue-runner-core/cli";

export async function command(adapter: PlatformAdapterModule): Promise<void> {
  await runCli({
    commandName: "generic-terminal",
    commandVersion: "2.3.4",
    adapter,
  });
}
