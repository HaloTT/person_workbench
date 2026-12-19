import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);

export function executablePath(chromium) {
  if (process.env.WORKBENCH_BROWSER_PATH) return process.env.WORKBENCH_BROWSER_PATH;
  let candidates;
  if (process.platform === "win32") {
    const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
    candidates = roots.flatMap(root => ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"]
      .map(path => join(root, path)));
  } else if (process.platform === "darwin") {
    candidates = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
  } else {
    candidates = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  }
  return candidates.find(existsSync) ?? chromium.executablePath();
}

export function launchLocalChromium({ headless = true, browserPath, args } = {}) {
  const { chromium } = require(process.env.WORKBENCH_PLAYWRIGHT_PATH || "playwright-core");
  return chromium.launch({ executablePath: browserPath || executablePath(chromium), headless, args, timeout: 10_000 });
}
