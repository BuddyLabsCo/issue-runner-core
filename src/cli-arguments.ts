import { cac } from "cac";
import type { RunOptions } from "./run/run.ts";

export const usage = (
  commandName: string,
) => `usage: ${commandName} <command> [options]

Commands:
  mcp                           Discover live Runs through stdio MCP
  init --project <project-key>  Create config.yaml and three Project prompts
  run --project <project-key> (--parent <number> | --issue [<number>] | --document)

Project configuration: <launch directory>/<project-key>/config.yaml
Edit <project-key>/config.yaml and prompts/ before the first Run.
Run ${commandName} run --help for scope constraints.`;

export const runHelp = (
  commandName: string,
) => `usage: ${commandName} run --project <project-key> (--parent <number> | --issue [<number>] | --document)

Exactly one of --parent, --issue, or --document is required.
--issue without a number uses the configured issueList.
--no-auto-merge applies only to --issue <number> or --document, and accepts no value.
--issue runs selected Issues through verified implementation, independent Review,
and required fixes in their original native conversations.
Runner owns publication and integration after verification.
--no-auto-merge retains CI-ready unmerged work and exits nonzero.

Example: ${commandName} run --project my-project --parent 42`;

export const initHelp = (
  commandName: string,
) => `usage: ${commandName} init --project <project-key>

Creates <launch directory>/<project-key>/config.yaml and:
  prompts/implement.md
  prompts/review.md
  prompts/documentation.md

Project keys name one child using letters, digits, dot, underscore, or hyphen.
Existing destinations are refused. No credentials or initialized Run Adapter are needed.
Replace repository, checkout, targetBranch, and every
Agent start/resume command. Edit the three repository-specific prompts.
Configure the Git identity and access plus gh authentication as a normal user for Runner and Agents.
Then run ${commandName} run --project <project-key> --parent <number>.`;

export function parseRunArguments(
  argv: string[],
  commandName: string,
): RunOptions {
  const cli = cac(commandName);
  cli
    .command("run")
    .option("--project <project>", "Project key")
    .option("--parent <ticket>", "Parent Ticket number")
    .option("--issue [ticket]", "Standalone Issue number")
    .option("--document", "Documentation Maintenance")
    .option("--auto-merge", "Merge after CI readiness")
    .option("--no-auto-merge", "Retain CI-ready work")
    .action(() => undefined);
  cli.parse(["node", commandName, ...argv]);
  const options = cli.options as Record<string, unknown>;
  if (cli.args.length || typeof options.project !== "string")
    throw new Error(
      `usage: ${commandName} run --project <project-key> (--parent <number> | --issue [<number>] | --document)`,
    );
  const selectors = [
    options.parent !== undefined,
    options.issue !== undefined,
    options.document === true,
  ];
  if (selectors.filter(Boolean).length !== 1)
    throw new Error(runHelp(commandName));
  if (argv.includes("--auto-merge") && argv.includes("--no-auto-merge"))
    throw new Error("auto-merge flags are mutually exclusive");
  if (typeof options.autoMerge !== "boolean")
    throw new Error("auto-merge flags do not accept a value");
  const ticket = (value: unknown): number | undefined => {
    if (value === undefined || value === true) return undefined;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new Error("a positive Parent Ticket or issue number is required");
    return number;
  };
  const parentTicket = ticket(options.parent);
  const issueTicket = ticket(options.issue);
  if (selectors[0] && parentTicket === undefined)
    throw new Error("a Parent Ticket number is required");
  if (
    (argv.includes("--auto-merge") || argv.includes("--no-auto-merge")) &&
    issueTicket === undefined &&
    !selectors[2]
  )
    throw new Error(
      "auto-merge flags require a value-bearing --issue or --document",
    );
  return {
    project: options.project,
    selector: selectors[0] ? "parent" : selectors[1] ? "issue" : "document",
    ...(parentTicket === undefined ? {} : { parentTicket }),
    ...(issueTicket === undefined ? {} : { issueTicket }),
    autoMerge: options.autoMerge,
  };
}
