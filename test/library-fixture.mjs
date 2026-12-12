import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createLibrary } from "../src/knowledge/library.mjs";
import { createReadingFeedbackService } from "../src/knowledge/reading-exercises.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

export async function libraryFixture(t, { persistent = false } = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), "workbench-library-"));
  const dataDirectory = temp.path;
  const path = persistent ? join(dataDirectory, "library.sqlite") : ":memory:";
  const store = openStore(path);
  const wiki = createKnowledgeWiki({ store, dataDirectory });
  const library = createLibrary({ store, wiki });
  const workbench = createWorkbench({ store, dataDirectory, library, readingFeedback: createReadingFeedbackService({ store }),
    searchKnowledge: createKnowledgeSearch({ store, wiki }) });
  const servers = [];
  t.after(async () => {
    for (const server of servers) await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await temp.remove();
  });

  async function serve(options = {}) {
    const server = createWebServer({ workbench, dataDirectory, ...options });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${server.address().port}`;
  }

  let number = 0;
  function archive(title, text, note = {}) {
    const id = (++number).toString(16).padStart(64, "0");
    const task = store.registerSource("upload:" + id, { platform: "upload", id, title });
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), [{ start: 12.5, end: 18.5, text }]);
    store.saveNote(task.id, { title, source: task.source, summary: "合成示例",
      highlights: [{ start: 1, end: 5, title, summary: "开场" }], ...note });
    return task.id;
  }

  const goal = store.goals.save({ title: "采访剪辑" });
  const old = archive("录音课", "先录环境声，降噪时用作声底。", { tags: ["音频"] });
  const ref = { task_id: old, start: 12.5, end: 18.5 };
  const point = { start: 1, end: 5, goal_id: goal.id, goal_title: goal.title, title: "采访降噪", coverage: "additional",
    reason: "室内采访先录环境声，增加了录音场景。", comparison: { type: "note", title: "录音课", ...ref } };
  store.readingFeedback.setRead(old, true);
  store.readingFeedback.savePersonalText(old, { text: "甲".repeat(600) + "手写暗号 <b>试用</b>", revision: 0 });

  return { archive, path, store, workbench, library, wiki, goal, old, ref, point, serve };
}
