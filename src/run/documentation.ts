import path from "node:path";
import { rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { nonempty, object, readHandoff } from "../agent/handoff.ts";
import {
  checkpointVersion,
  executionCheckpointPath,
  sameRepositoryName,
  saveProgress,
  type MaintenanceProgress,
} from "../recovery.ts";
import { runStandalone } from "./standalone.ts";
import { issuePauseContext } from "./pause-context.ts";
import {
  OperationStopped,
  pauseForOperator,
  scopeOperator,
  TicketSkipped,
} from "./operations.ts";
import type { OperatorIO } from "./contracts.ts";
import type { RunSummary } from "./run.ts";
import {
  recoveringRead,
  restartUnrecoverable,
  restoreExecution,
} from "./execution-recovery.ts";
import { cleanupExecution } from "./cleanup.ts";
import { reportTicket } from "./report.ts";
import { reopenPrimaryTab } from "./manual-handoff.ts";
import { ensureRepositoryLabel } from "./repository-label.ts";
import { verifiedPublication } from "./publication-evidence.ts";

export async function runDocumentation(
  input: Omit<Parameters<typeof runStandalone>[0], "number"> & {
    batch?: string;
  },
): Promise<RunSummary> {
  const { loaded, tracker, summary } = input;
  let issueNumber: number | undefined;
  const pauseContext = () =>
    issuePauseContext(
      issueNumber!,
      input.context.retained?.get(
        executionCheckpointPath(
          loaded.directory,
          input.context.inputHash,
          issueNumber!,
          true,
        ),
      ),
    );
  const context = {
    ...input.context,
    operator: scopeOperator(
      input.context.operator,
      "the current Documentation Maintenance occurrence",
      undefined,
      () =>
        issueNumber === undefined
          ? { kind: "run" }
          : { kind: "issue", issue: pauseContext().issue },
      () => (issueNumber === undefined ? {} : pauseContext().references),
    ),
  };
  const read: typeof input.read = (operation, target, action, settings) =>
    input.read(operation, target, action, {
      operator: context.operator,
      ...settings,
    });
  const scope = context.scope;
  const file = path.join(
    loaded.directory,
    "recovery",
    `${context.inputHash}-document${input.batch ? `-batch-${input.batch}` : ""}.json`,
  );
  context.retained?.set(file, undefined);
  const previous = await readHandoff(file);
  let maintenance: MaintenanceProgress = {
    checkpoint_version: checkpointVersion,
    run_scope: scope,
    ownership_id: context.ownershipId,
    input_hash: context.inputHash,
    run_arguments: context.runArguments,
    repository: loaded.config.repository,
    target_branch: summary.targetBranch,
    phase: "scheduled",
    ...(input.batch ? { batch: input.batch } : {}),
  };
  const persist = () =>
    context.signal?.aborted
      ? saveProgress(file, maintenance)
      : read(
          "save_maintenance_checkpoint",
          "document",
          () => saveProgress(file, maintenance),
          { gateExemption: "persistence" },
        );
  try {
    if (previous) {
      let saved: Record<string, unknown>;
      try {
        saved = object(JSON.parse(previous.text) as unknown);
      } catch (error) {
        throw new Error(
          "unable to recover: invalid documentation maintenance checkpoint",
          { cause: error },
        );
      }
      if (
        saved.input_hash !== context.inputHash ||
        saved.checkpoint_version !== checkpointVersion ||
        JSON.stringify(saved.run_scope) !== JSON.stringify(scope) ||
        !sameRepositoryName(saved.repository, maintenance.repository) ||
        saved.target_branch !== maintenance.target_branch ||
        saved.batch !== input.batch ||
        (input.batch !== undefined &&
          saved.ownership_id !== context.ownershipId) ||
        !nonempty(saved.ownership_id) ||
        ![
          "scheduled",
          "ticket_created",
          "delivered",
          "completed",
          "skipped",
        ].includes(String(saved.phase)) ||
        (saved.ticket !== undefined &&
          (!Number.isSafeInteger(saved.ticket) ||
            (saved.ticket as number) <= 0)) ||
        (saved.phase !== "scheduled" &&
          saved.phase !== "skipped" &&
          saved.ticket === undefined) ||
        (saved.creationAttempted !== undefined &&
          saved.creationAttempted !== true)
      )
        throw new Error(
          "unable to recover: invalid documentation maintenance checkpoint",
        );
      if (
        input.batch ||
        (saved.phase !== "completed" && saved.phase !== "skipped")
      )
        maintenance = saved as unknown as MaintenanceProgress;
    }
    const completedMaintenance = maintenance.phase === "completed";
    issueNumber = maintenance.ticket;
    if (issueNumber !== undefined)
      context.progress?.discover(
        issueNumber,
        completedMaintenance,
        "maintenance",
      );
    context.ownershipId = maintenance.ownership_id;
    if (maintenance.ticket === undefined) {
      const label = loaded.config.maintenanceTicket.label;
      await ensureRepositoryLabel(
        tracker,
        read,
        maintenance.repository,
        label,
        "maintenance",
      );
      await persist();
      await read(
        "create_maintenance_ticket",
        "document",
        async () => {
          if (maintenance.creationAttempted)
            await pauseForOperator(
              context.operator,
              "Maintenance Ticket creation outcome is uncertain. Inspect remote state before authorizing another creation; unrelated old occurrences are never adopted.",
              context.signal,
              true,
              { operation: "create_maintenance_ticket" },
            );
          maintenance.creationAttempted = true;
          await persist();
          context.signal?.throwIfAborted();
          const ticket = await tracker.createMaintenanceTicket(
            maintenance.repository,
            loaded.config.maintenanceTicket.title,
            loaded.config.maintenanceTicket.body,
            label,
          );
          if (
            !Number.isSafeInteger(ticket.number) ||
            ticket.number <= 0 ||
            ticket.state !== "open" ||
            ticket.assignees?.length ||
            !ticket.labels?.includes(label) ||
            ticket.labels.includes(loaded.config.tracker.reservationLabel) ||
            (ticket.repository !== undefined &&
              ticket.repository !== maintenance.repository)
          )
            throw new Error(
              "Created Maintenance Ticket is not standalone and labelled",
            );
          issueNumber = maintenance.ticket = ticket.number;
          context.progress?.discover(issueNumber, false, "maintenance");
          maintenance.phase = "ticket_created";
          await persist();
        },
        { retry: "manual" },
      );
    }
    const recoveredDelivery =
      completedMaintenance || maintenance.phase === "delivered";
    const result = recoveredDelivery
      ? {
          ...summary,
          outcome: "succeeded" as const,
        }
      : await runStandalone({
          ...input,
          context,
          read,
          number: maintenance.ticket!,
          documentation: true,
        });
    if (result.outcome !== "succeeded")
      return {
        ...result,
        outcome: result.outcome === "no_work" ? "incomplete" : result.outcome,
      };
    if (!completedMaintenance) {
      context.progress?.maintenanceCleanup.add(maintenance.ticket!);
      maintenance.phase = "delivered";
      await persist();
    }
    const executionFile = executionCheckpointPath(
      loaded.directory,
      context.inputHash,
      maintenance.ticket!,
      true,
    );
    context.progress?.executionPaths.set(maintenance.ticket!, executionFile);
    if (!context.retained?.has(executionFile))
      context.retained?.set(executionFile, undefined);
    const progress = await restoreMaintenanceExecution(
      {
        file: executionFile,
        loaded,
        project: summary.project,
        number: maintenance.ticket!,
        repository: maintenance.repository,
        targetBranch: summary.targetBranch,
        documentation: true,
        ownershipId: maintenance.ownership_id,
        inputHash: context.inputHash,
        now: context.clock.now().getTime(),
        scope,
      },
      completedMaintenance,
      context.operator,
    );
    if (!progress) {
      if (completedMaintenance) return result;
      throw new Error("Missing owned documentation execution for cleanup");
    }
    context.retained?.set(executionFile, progress);
    if (recoveredDelivery)
      await reportTicket(
        { ...input, context, number: maintenance.ticket!, documentation: true },
        (_input, report) => {
          report.detail = `Completed Maintenance Ticket ${maintenance.ticket}`;
          return Promise.resolve(result);
        },
      );
    if (completedMaintenance) {
      context.progress?.maintenanceCleanup.delete(maintenance.ticket!);
      return result;
    }
    if (recoveredDelivery && !input.autoMerge)
      await reopenPrimaryTab(
        { ...input, context, number: maintenance.ticket!, documentation: true },
        { progress },
      );
    const persistExecution = () =>
      context.signal?.aborted
        ? saveProgress(executionFile, progress)
        : read(
            "save_implementation_checkpoint",
            `ticket:${maintenance.ticket}`,
            () => saveProgress(executionFile, progress),
            { gateExemption: "persistence" },
          );
    await cleanupExecution({
      progress,
      retainWorktree: !input.autoMerge,
      loaded,
      git: context.git,
      read: recoveringRead({
        read,
        current: () => progress,
        persist: persistExecution,
        operator: context.operator,
      }),
      persist: persistExecution,
    });
    maintenance.phase = "completed";
    await persist();
    context.progress?.maintenanceCleanup.delete(maintenance.ticket!);
    context.batchCompleted?.(
      [maintenance.ticket!],
      "Documentation Maintenance completed",
    );
    return result;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("unable to recover")
    ) {
      await restartUnrecoverable(
        context.operator,
        "Documentation Maintenance occurrence",
        error.message,
        context.signal,
      );
      const archive = `${file}.${randomUUID()}.retained`;
      await read("retain_unrecoverable_documentation", "document", () =>
        rename(file, archive),
      );
      context.retained?.set(archive, undefined);
      if (issueNumber !== undefined && maintenance.phase === "delivered")
        await settleAbandonedMaintenance(
          { ...input, context, number: issueNumber, documentation: true },
          error.message,
        );
      return runDocumentation({
        ...input,
        context: {
          ...input.context,
          ownershipId: input.batch ? input.context.ownershipId : randomUUID(),
        },
      });
    }
    if (!(error instanceof TicketSkipped || error instanceof OperationStopped))
      throw error;
    if (error instanceof TicketSkipped) {
      maintenance.phase = "skipped";
      await persist();
    }
    return summary;
  }
}

async function restoreMaintenanceExecution(
  input: Parameters<typeof restoreExecution>[0],
  completed: boolean,
  operator: OperatorIO,
) {
  try {
    const restored = await restoreExecution(input);
    if (
      completed &&
      (!restored ||
        (restored.noChangeClosure !== "completed" &&
          verifiedPublication(restored).phase !== "delivered"))
    )
      throw new Error("Missing validated completed documentation execution");
    return restored;
  } catch (error) {
    if (!completed) throw error;
    // Completion is already durable; unavailable historical context must not replay work.
    operator.write(
      `Completed Maintenance Ticket #${input.number}: execution context unavailable: ${String(error)}`,
    );
  }
}

async function settleAbandonedMaintenance(
  input: Parameters<typeof runStandalone>[0],
  detail: string,
): Promise<void> {
  const { context, number, summary } = input;
  const report = context.reports?.find((report) => report.ticket === number);
  if (report) {
    report.status = "failed";
    report.detail = detail;
    context.progress?.settled.add(report);
  } else {
    await reportTicket(input, (_input, report) => {
      report.detail = detail;
      return Promise.resolve({ ...summary, outcome: "failed" });
    });
  }
  context.progress?.maintenanceCleanup.delete(number);
}
