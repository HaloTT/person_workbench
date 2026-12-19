import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { checkRuntime, environment } from "../src/setup/environment.mjs";

try {
  checkRuntime();
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    "no-videos": { type: "boolean" }, "no-finance": { type: "boolean" }, help: { type: "boolean" },
  } });
  const [command, path] = positionals;
  const usage = "pnpm migrate export 新目录 [--no-videos] [--no-finance]，换机时运行 pnpm run setup --restore 迁移包目录";
  if (values.help) console.log(usage);
  else {
    if (command !== "export" || positionals.length !== 2 || !path) throw new Error(usage);
    const { exportMigration } = await import("../src/storage/migration.mjs");
    const result = await exportMigration(environment(), resolve(path),
      { videos: !values["no-videos"], finance: !values["no-finance"] });
    console.log("已导出至", resolve(path), JSON.stringify(result));
    console.log("请私下复制整个目录。迁移包未加密，请勿上传 GitHub。登录、微信绑定和本机配置需重新设置。");
  }
} catch (error) {
  console.error("导出中止。", error.message);
  process.exitCode = 1;
}
