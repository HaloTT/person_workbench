import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { createWebServer, listLanInterfaces } from "../src/entries/web-server.mjs";
import { createReadingLinks, loadReadingLinkSecret } from "../src/entries/reading-links.mjs";
import { openLocalWorkbench } from "../src/local-workbench.mjs";
import { summarizeWithCodex } from "../src/video-notes/codex-summary.mjs";

const { values } = parseArgs({ options: { lan: { type: "boolean" } } });
const { workbench, dataDirectory } = openLocalWorkbench({ summarize: summarizeWithCodex });
const port = Number(process.env.WORKBENCH_WEB_PORT || 8787);
const lanInterfaces = values.lan ? listLanInterfaces() : [];
const host = values.lan ? "0.0.0.0" : "127.0.0.1";
const resultBase = process.env.WORKBENCH_WECHAT_PUBLIC_BASE_URL;
const readingLinks = resultBase && createReadingLinks({
  secret: await loadReadingLinkSecret(dataDirectory), baseUrl: resultBase
});
const localPlugins = join(dataDirectory, "plugins.json");
const pluginsFile = process.env.WORKBENCH_PLUGINS_FILE || (existsSync(localPlugins) ? localPlugins : undefined);
const pluginWorkspaces = await loadPluginWorkspaces({ file: pluginsFile, dataDirectory }).catch(error => {
  console.error(error.message);
  return [];
});
const server = createWebServer({ workbench, dataDirectory, lanInterfaces, readingLinks, pluginWorkspaces });
server.once("error", async (error) => {
  console.error(error.code === "EADDRINUSE" ? `工作台端口 ${port} 已被使用。` : error.message);
  process.exitCode = 1;
  await workbench.close();
});
server.listen(port, host, () => {
  const actualPort = server.address().port;
  console.log(`电脑  http://127.0.0.1:${actualPort}/`);
  for (const { address } of lanInterfaces) console.log(`局域网  http://${address}:${actualPort}/`);
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(() => workbench.close().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  }));
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
