import { randomUUID } from "node:crypto";
import { object } from "./handoff.ts";
import { renderPrompt } from "../prompts/load.ts";
import {
  probeInstructions,
  probeCorrectionInstructions,
} from "../prompts/session.ts";
import type { NativeConversation } from "./conversation.ts";

export function probeReference(text: string): unknown {
  const probe = object(JSON.parse(text) as unknown);
  if (Object.keys(probe).join(",") !== "sessionid")
    throw new Error("Probe requires actual native identity only");
  return probe.sessionid;
}

export async function probeSession(input: {
  conversation: NativeConversation;
  issue: number;
  nextPath: (id: string) => Promise<string>;
  restored?: { path: string; id: string; resolve: () => Promise<void> };
  reconciled?: () => string | undefined;
  submit: (text: string, id: string, path: string) => Promise<void>;
  waitForHandoffPoll: () => Promise<void>;
  rejected: (path: string, reason: string) => void;
}): Promise<unknown> {
  const id = input.restored?.id ?? randomUUID();
  let restored = input.restored;
  let reason: string | undefined;
  for (;;) {
    input.conversation.check();
    const path = restored?.path ?? (await input.nextPath(id));
    const text = renderPrompt(probeInstructions, {
      correction: reason
        ? renderPrompt(probeCorrectionInstructions, { reason })
        : "",
      issue: String(input.issue),
      temporary: JSON.stringify(`${path}.tmp`),
      path: JSON.stringify(path),
    });
    if (restored) {
      await restored.resolve();
      restored = undefined;
    } else await input.submit(text, id, path);
    const verified = input.reconciled?.();
    if (verified !== undefined) {
      input.conversation.settleAssignment();
      return verified;
    }
    for (;;) {
      input.conversation.check();
      const observed = await input.conversation.readAssignmentHandoff(path);
      input.conversation.check();
      if (observed !== undefined) {
        try {
          const reference = probeReference(observed.text);
          input.conversation.settleAssignment();
          return reference;
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error);
          input.conversation.settleAssignment();
          input.rejected(path, reason);
          break;
        }
      }
      await input.waitForHandoffPoll();
    }
  }
}
