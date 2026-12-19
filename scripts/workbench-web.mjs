import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { createWebServer, listLanInterfaces } from "../src/entries/web-server.mjs";
import { configureReadingLinks } from "../src/entries/reading-links.mjs";
import { configureRemoteWorkspace } from "../src/entries/remote-workspace.mjs";
import { openLocalWorkbench } from "../src/local-workbench.mjs";
import { openAgentChat } from "../src/agent/chat.mjs";
import { openAgentPlugins } from "../src/agent/plugins.mjs";
import { summarizeWithCodex } from "../src/video-notes/codex-summary.mjs";

const { values } = parseArgs({ options: { lan: { type: "boolean" } } });
const { workbench, dataDirectory } = openLocalWorkbench({ summarize: summarizeWithCodex, autoSummarizeUploads: true });
const port = Number(process.env.WORKBENCH_WEB_PORT || 8787);
const lanInterfaces = values.lan ? listLanInterfaces() : [];
const host = values.lan ? "0.0.0.0" : "127.0.0.1";
const readingLinks = await configureReadingLinks(dataDirectory);
const publicPortValue = process.env.WORKBENCH_WECHAT_PUBLIC_PORT;
const publicPort = Number(publicPortValue);
if (publicPortValue && (!readingLinks || !/^\d+$/.test(publicPortValue) || publicPort < 1 ||
    publicPort > 65535 || publicPort === port)) {
  throw new Error("公网阅读服务需要 HTTPS 站点源地址和独立的端口。");
}
const remoteWorkspace = await configureRemoteWorkspace(dataDirectory);
const localPlugins = join(dataDirectory, "plugins.json");
const pluginsFile = process.env.WORKBENCH_PLUGINS_FILE || (existsSync(localPlugins) ? localPlugins : undefined);
const pluginWorkspaces = await loadPluginWorkspaces({
  file: pluginsFile, dataDirectory, scoreKnowledgeRelevance: workbench.wiki?.scoreKnowledgeRelevance,
}).catch(error => {
  console.error(error.message);
  return [];
});
const servers = [];
const agentPlugins = await openAgentPlugins({ dataDirectory, workbench, pluginsFile });
const agentChat = openAgentChat({ workbench, dataDirectory, plugins: agentPlugins });
const uploads = { active: 0, draining: false };

function listen(server, host, port, announce) {
  servers.push(server);
  server.once("error", (error) => {
    console.error(error.code === "EADDRINUSE" ? `工作台端口 ${port} 已被使用。` : error.message);
    process.exitCode = 1;
    stop();
  });
  server.listen(port, host, () => announce(server.address().port));
}

listen(createWebServer({ workbench, dataDirectory, lanInterfaces, readingLinks, uploads, pluginWorkspaces, agentChat }), host, port, actualPort => {
  console.log(`电脑  http://127.0.0.1:${actualPort}/`);
  for (const { address } of lanInterfaces) console.log(`局域网  http://${address}:${actualPort}/`);
  if (process.connected) process.send({ listening: actualPort });
});
if (publicPortValue) {
  listen(createWebServer({ workbench, dataDirectory, readingLinks, readingOnly: true, remoteWorkspace, uploads, pluginWorkspaces, agentChat }), "127.0.0.1", publicPort,
    actualPort => console.log(`公网转发端口  http://127.0.0.1:${actualPort}/`));
}

function pruneUploads() {
  return Promise.all([
    workbench.pruneExpiredUploads().catch(error => console.warn("检查到期录播失败", error.code)),
    uploads.resumable.prune().catch(error => console.warn("清理过期续传失败", error.code)),
  ]);
}

void pruneUploads();
const uploadCleanup = setInterval(pruneUploads, 15 * 60_000).unref();
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(uploadCleanup);
  Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))).then(async () => {
    remoteWorkspace?.close();
    readingLinks?.close();
    await agentChat.close();
    await agentPlugins.close();
    await workbench.close();
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
if (process.connected) process.once("disconnect", stop);
