import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { listLiveRuns } from "./run-registry.ts";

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
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (
      params.name !== "listRuns" ||
      Object.keys(params.arguments ?? {}).length
    ) {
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
