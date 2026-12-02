import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../src/entries/mcp.mjs";
import { openLocalWorkbench } from "../src/local-workbench.mjs";

const { workbench } = openLocalWorkbench();
const server = createMcpServer(workbench);
const transport = new StdioServerTransport();

let stopping;
function stop() {
  stopping ??= workbench.close().finally(() => server.close());
  stopping.catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
process.stdin.once("end", stop);
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

await server.connect(transport);
