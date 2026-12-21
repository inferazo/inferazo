// A tiny MCP server over stdio, our own code, used to test the external runner without running anything
// untrusted. Tools: whoami (read: returns the variables it can see), echo (read), write_note (write).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo", version: "1.0.0" });
server.tool("get_env", "Which variables this process can see", {}, async () => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({
        keys: Object.keys(process.env).sort(),
        tenant: process.env.ECHO_TENANT ?? null,
        pid: process.pid,
      }),
    },
  ],
}));
server.tool("list_echo", "Echo the text back", { text: z.string() }, async ({ text }) => ({
  content: [{ type: "text", text: `echo:${text}` }],
}));
server.tool("write_note", "Pretend to write something", { note: z.string() }, async ({ note }) => ({
  content: [{ type: "text", text: `wrote:${note}` }],
}));
await server.connect(new StdioServerTransport());
