import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
  type CallToolRequest,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import {
  listLiveRuns,
  getRunStatus,
  writeRun,
  pauseActions,
} from "./run-registry.ts";

const tools: Tool[] = [
  {
    name: "listRuns",
    description: "Discover independently running Issue Runner instances",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "getRunStatus",
    description: "Read one live Run's progress and final result",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string", minLength: 1 } },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "respondToPause",
    description: "Accept a decision for one unresolved Pause",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", minLength: 1 },
        pauseId: { type: "string", minLength: 1 },
        action: { type: "string", enum: [...pauseActions] },
      },
      required: ["runId", "pauseId", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "endRun",
    description: "Cancel an unfinished Run or exit a completed Run",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string", minLength: 1 } },
      required: ["runId"],
      additionalProperties: false,
    },
  },
];

async function callTool(
  params: CallToolRequest["params"],
): Promise<CallToolResult> {
  const args = params.arguments ?? {};
  const action = pauseActions.find((value) => value === args.action);
  if (typeof args.runId === "string" && args.runId.trim()) {
    const end = params.name === "endRun" && Object.keys(args).length === 1;
    const respond =
      params.name === "respondToPause" &&
      Object.keys(args).length === 3 &&
      typeof args.pauseId === "string" &&
      args.pauseId.trim() &&
      action;
    if (end || respond) {
      const error = await writeRun(
        args.runId,
        respond
          ? { pauseId: args.pauseId as string, action: respond }
          : undefined,
      );
      return error
        ? {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(error) }],
            structuredContent: { ...error },
          }
        : { content: [] };
    }
  }
  if (
    params.name === "getRunStatus" &&
    Object.keys(args).length === 1 &&
    typeof args.runId === "string" &&
    args.runId.trim()
  ) {
    const status = await getRunStatus(args.runId);
    if (status) {
      return {
        content: [{ type: "text", text: JSON.stringify(status) }],
        structuredContent: { ...status },
      };
    }
    const error = { code: "RUN_NOT_FOUND", message: "Unknown or exited Run" };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(error) }],
      structuredContent: error,
    };
  }
  if (params.name !== "listRuns" || Object.keys(args).length) {
    return {
      isError: true,
      content: [{ type: "text", text: "Unknown tool or invalid arguments" }],
    };
  }
  const runs = await listLiveRuns();
  const result = { runs };
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

export async function runMcp(): Promise<void> {
  const server = new Server(
    { name: "issue-runner", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
    callTool(params),
  );
  server.onerror = () => {
    console.error("Issue Runner MCP protocol error");
  };
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  server.onclose = finish;
  process.stdin.once("end", finish);
  process.stdin.once("error", finish);
  try {
    await server.connect(new StdioServerTransport());
    if (!process.stdin.readableEnded) await closed;
  } finally {
    process.stdin.off("end", finish);
    process.stdin.off("error", finish);
    await server.close();
  }
}
