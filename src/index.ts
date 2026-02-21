import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { LspClient } from "./lsp-client.js";
import { toolDefinitions, handleToolCall } from "./tools.js";

function log(message: string): void {
  process.stderr.write(`[brs-claude] ${message}\n`);
}

async function main(): Promise<void> {
  log("Starting BrighterScript MCP server...");

  const lspClient = new LspClient();

  const server = new Server(
    { name: "brighterscript", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  // List tools handler
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: toolDefinitions };
  });

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const result = await handleToolCall(
      lspClient,
      name,
      (args as Record<string, unknown>) || {}
    );
    return { content: [{ type: "text" as const, text: result }] };
  });

  // LSP client starts lazily on first tool call via ensureRunning()

  // Connect MCP server to stdio transport
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("MCP server connected via stdio");

  // Handle shutdown
  process.on("SIGINT", async () => {
    log("Shutting down...");
    await lspClient.stop();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    log("Shutting down...");
    await lspClient.stop();
    process.exit(0);
  });
}

main().catch((err) => {
  process.stderr.write(`[brs-claude] Fatal error: ${err}\n`);
  process.exit(1);
});
