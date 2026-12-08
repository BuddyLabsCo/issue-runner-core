#!/usr/bin/env node
import { runCli, type CliOptions } from "issue-runner-core/cli";
import {
  adapterContractVersion,
  type PlatformAdapterModule,
} from "issue-runner-core/adapter";

import type { runMcp } from "issue-runner-core/mcp";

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
  Assert<Equal<typeof runMcp, () => Promise<void>>>,
];

// @ts-expect-error The application seam is private.
export type { CliDependencies } from "issue-runner-core/cli";
// @ts-expect-error Structured results are private to Core.
export type { CliResult } from "issue-runner-core/cli";

const adapter: PlatformAdapterModule = {
  contractVersion: adapterContractVersion,
  createPlatformAdapter() {
    console.error("Unexpected Run Adapter factory invocation");
    throw new Error(
      "informational commands and init must not call the factory",
    );
  },
};

await runCli({
  commandName: "generic-platform",
  commandVersion: "2.3.4",
  adapter,
});
