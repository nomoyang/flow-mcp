#!/usr/bin/env node
// Standalone Studio: runs the panel without Claude. If Claude's MCP process already serves it, just opens that.
import { LocalCore } from "./core.js";
import { PORT, startServer, studioUrl } from "./server.js";
import { openUrl } from "./platform.js";

const role = await startServer(new LocalCore());
if (role === "none") {
  console.error(`Port ${PORT} is used by another program. Set FLOW_MCP_PORT to a free port.`);
  process.exit(1);
}
// The owner wrote its token to TOKEN_FILE; a client reads the same file, so both get the one tokenised link.
const url = studioUrl();
console.error(role === "owner" ? `Flow Studio running at ${url} (Ctrl+C to stop)` : `Flow Studio is already served by Claude's flow-mcp at ${url}`);
openUrl(url);
if (role === "client") process.exit(0);
