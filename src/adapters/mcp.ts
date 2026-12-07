import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { listLiveRuns, getRunStatus } from "./run-registry.ts";

export async function runMcp(): Promise<void> {
  const server = new Server(
    { name: "issue-runner", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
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
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const args = params.arguments ?? {};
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
  });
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
