import type { RunOptions, RunSummary } from "./run.ts";
import { selectIssueBatch, type BatchTicket } from "./discovery.ts";
import { integrateBatch } from "./integration.ts";
import { runStandalone } from "./standalone.ts";
import { OperatorCancelled, RunFault, TicketSkipped } from "./operations.ts";

export async function runBatch(
  input: Omit<Parameters<typeof runStandalone>[0], "number"> & {
    options: RunOptions;
    tickets: BatchTicket[];
    selection?: Awaited<ReturnType<typeof selectIssueBatch>>;
    controller: AbortController;
    document: (batch: string, ownershipId: string) => Promise<RunSummary>;
  },
): Promise<RunSummary> {
  const {
    tickets,
    loaded,
    tracker,
    context,
    read,
    summary,
    codeHost,
    fetchBase,
    options,
    controller,
    document,
  } = input;
  let { selection } = input;
  const trigger = loaded.config.workflow.docMaintainTriggerLabel;
  selection ??= await selectIssueBatch({
    ...input,
    project: summary.project,
    targetBranch: summary.targetBranch,
    ...(options.issueTicket !== undefined
      ? {
          issueTicket: options.issueTicket,
          eligible: [options.issueTicket],
        }
      : {}),
  });
  if (selection.documentation) {
    const result = await document(
      selection.documentation,
      selection.ownershipId,
    );
    if (result.outcome === "succeeded") await selection.complete(true);
    return result;
  }
  let needsDocumentation = false;
  const integrations: Parameters<typeof integrateBatch>[0]["ready"] = new Map();
  let delivered: number[] = [];
  const attempt = async (
    number: number,
    action: () => Promise<RunSummary>,
  ): Promise<RunSummary> => {
    try {
      context.signal?.throwIfAborted();
      return await action();
    } catch (error) {
      if (error instanceof OperatorCancelled || error instanceof RunFault)
        controller.abort(error);
      context.signal?.throwIfAborted();
      if (error instanceof TicketSkipped) return summary;
      return {
        ...summary,
        outcome: "failed",
        failure: `Issue #${number}: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      context.confirmations?.invalidateIssue(number);
    }
  };
  const attempts = selection.batch.map((number) =>
    attempt(number, () =>
      runStandalone({
        number,
        ...(options.selector === "parent"
          ? { parentTicket: summary.parentTicket }
          : {}),
        loaded,
        tracker,
        context: { ...context, ownershipId: selection.ownershipId },
        summary,
        read,
        fetchBase,
        codeHost,
        autoMerge: options.autoMerge,
        onDelivery: (labels) => {
          needsDocumentation ||= Boolean(trigger && labels.includes(trigger));
        },
        deferIntegration: (pullRequest, complete) => {
          integrations.set(number, {
            pullRequest,
            complete: () => attempt(number, complete),
          });
        },
      }),
    ),
  );
  try {
    const settled = await Promise.all(attempts);
    context.signal?.throwIfAborted();
    const results = await integrateBatch({
      batch: selection.batch,
      ready: integrations,
      results: settled,
    });
    context.signal?.throwIfAborted();
    const failures = results.filter((result) => result.outcome === "failed");
    if (failures.length)
      throw new Error(failures.map((result) => result.failure).join("\n"));
    const resolved = results.every(
      (result) =>
        result.outcome === "succeeded" || result.outcome === "no_work",
    );
    if (!resolved) return summary;
    delivered = selection.batch.filter(
      (_number, index) => results[index]!.outcome === "succeeded",
    );
    if (delivered.length)
      context.batchCompleted?.(delivered, "Batch completed");
    if (needsDocumentation) {
      const maintenance = await document(
        await selection.scheduleDocumentation(),
        selection.ownershipId,
      );
      if (maintenance.outcome !== "succeeded") return summary;
    }
    if (selection.batch.length > 0)
      await selection.complete(delivered.length > 0);
  } catch (error) {
    await Promise.allSettled(attempts);
    throw error;
  }
  if (selection.batch.length > 0 && options.issueTicket === undefined)
    return { ...summary, outcome: "succeeded" };
  return {
    ...summary,
    outcome:
      (selection.batch.length === 0 && tickets.length === 0) ||
      (options.selector === "issue" &&
        delivered.length === 0 &&
        tickets.every((ticket) => ticket.state === "closed"))
        ? "no_work"
        : options.selector === "issue" &&
            tickets.every(
              (ticket) =>
                ticket.state === "closed" || delivered.includes(ticket.number),
            )
          ? "succeeded"
          : "incomplete",
  };
}
