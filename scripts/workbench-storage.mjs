import { resolve } from "node:path";
import { createBackup, restoreBackup, verifyBackup } from "../src/storage/backup.mjs";

const [command, source, target, ...selected] = process.argv.slice(2);
try {
  let result;
  if (command === "create" && source && target) {
    result = await createBackup({ dataDirectory: resolve(source), destination: resolve(target),
      selected, pluginsFile: process.env.WORKBENCH_PLUGINS_FILE });
  } else if (command === "verify" && source && !target) {
    result = await verifyBackup(resolve(source));
  } else if (command === "restore" && source && target && !selected.length) {
    result = await restoreBackup({ source: resolve(source), destination: resolve(target) });
  } else {
    throw new Error("用法：node scripts/workbench-storage.mjs create 数据目录 空备份目录 [成片标识…] | verify 备份目录 | restore 备份目录 空目标目录");
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
