import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { matchesVideoVersion, normalizeDiscoveryQuery, searchVideoEvents } from "./video-discovery-search.mjs";
import { publicVideo } from "./public-video-source.mjs";

const timeout = 60_000;

export function openVideoDiscoveryStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS video_discoveries (
      id INTEGER PRIMARY KEY, request_key TEXT NOT NULL, query TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running', selection TEXT, result TEXT, lease_token TEXT, lease_until INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS video_discovery_in_flight ON video_discoveries (request_key)
      WHERE status IN ('running','clarification');
    CREATE TABLE IF NOT EXISTS discovered_video_notes (
      original TEXT PRIMARY KEY, note_id TEXT, full INTEGER, lease_token TEXT, lease_until INTEGER
    );
    CREATE TABLE IF NOT EXISTS discovered_video_aliases (url TEXT PRIMARY KEY, original TEXT NOT NULL);
  `);
  const get = db.prepare("SELECT * FROM video_discoveries WHERE id=?");
  const active = db.prepare("SELECT * FROM video_discoveries WHERE request_key=? AND status IN ('running','clarification')");
  const insert = db.prepare("INSERT OR IGNORE INTO video_discoveries(request_key,query,selection) VALUES(?,?,?)");
  const find = original => db.prepare("SELECT * FROM discovered_video_notes WHERE original=?").get(original);
  const findAlias = db.prepare("SELECT original FROM discovered_video_aliases WHERE url=?");
  const insertAlias = db.prepare("INSERT OR IGNORE INTO discovered_video_aliases (url,original) VALUES(?,?)");
  function create(query, selection = null, requestKey = query.toLowerCase()) {
    for (;;) {
      const row = insert.run(requestKey, query, selection && JSON.stringify(selection));
      if (row.changes) return get.get(row.lastInsertRowid);
      const pending = active.get(requestKey);
      if (pending) return pending;
      // Another process finished the previous row between the insert and the lookup.
    }
  }
  return {
    create, get: id => get.get(id), find,
    canonical(original, alternatives) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const urls = [...new Set([original, ...alternatives])];
        const key = urls.map(url => findAlias.get(url)?.original ?? (find(url)?.note_id ? url : null)).find(Boolean) ?? original;
        for (const url of urls) insertAlias.run(url, key);
        db.exec("COMMIT");
        return key;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    list: () => db.prepare("SELECT * FROM video_discoveries ORDER BY id DESC LIMIT 50").all(),
    pending: () => db.prepare("SELECT id FROM video_discoveries WHERE status='running' AND (lease_until IS NULL OR lease_until<=?) ORDER BY id LIMIT 5").all(Date.now()),
    claim(id) {
      const token = randomUUID();
      const now = Date.now();
      return db.prepare(`UPDATE video_discoveries SET lease_token=?,lease_until=?
        WHERE id=? AND status='running' AND (lease_until IS NULL OR lease_until<=?)`).run(token, now + timeout, id, now).changes ? token : null;
    },
    renew(id, token) {
      const expires = Date.now() + timeout;
      db.prepare("UPDATE discovered_video_notes SET lease_until=? WHERE lease_token=?").run(expires, token);
      return db.prepare("UPDATE video_discoveries SET lease_until=? WHERE id=? AND lease_token=?").run(expires, id, token).changes;
    },
    selection(id, token, selection) {
      db.prepare("UPDATE video_discoveries SET selection=? WHERE id=? AND lease_token=?").run(JSON.stringify(selection), id, token);
    },
    progress(id, token, stage) {
      db.prepare("UPDATE video_discoveries SET result=? WHERE id=? AND lease_token=?")
        .run(JSON.stringify({ stage }), id, token);
    },
    finish(id, token, status, result) {
      db.prepare("UPDATE video_discoveries SET status=?,result=?,lease_token=NULL,lease_until=NULL WHERE id=? AND lease_token=?")
        .run(status, JSON.stringify(result), id, token);
    },
    answer(id, answer) {
      return db.prepare("UPDATE video_discoveries SET answer=?,status='running',result=NULL,selection=NULL WHERE id=? AND status='clarification'")
        .run(answer, id).changes;
    },
    claimEvent(original, token) {
      const now = Date.now();
      return db.prepare(`INSERT INTO discovered_video_notes(original,lease_token,lease_until) VALUES(?,?,?)
        ON CONFLICT(original) DO UPDATE SET lease_token=excluded.lease_token,lease_until=excluded.lease_until
        WHERE lease_token IS NULL OR lease_until<=?`).run(original, token, now + timeout, now).changes;
    },
    finishEvent(original, token, noteId, full) {
      db.prepare("UPDATE discovered_video_notes SET note_id=?,full=? WHERE original=? AND lease_token=?")
        .run(noteId, Number(full), original, token);
    },
    releaseEvent(original, token) {
      db.prepare("UPDATE discovered_video_notes SET lease_token=NULL,lease_until=NULL WHERE original=? AND lease_token=?").run(original, token);
    }
  };
}

export function createVideoDiscovery({ store, submitVideo, getVideoTask, summarizeTask, resolveSource, search = searchVideoEvents }) {
  const active = new Map();
  let stopped = false;
  let timer;

  function view(row) {
    if (!row) return null;
    return { id: row.id, query: row.query, status: row.status, ...(row.result ? JSON.parse(row.result) : {}) };
  }

  async function checkVersions(event, subject, signal) {
    if (!resolveSource || !event.versions.some(version => version.url !== event.original)) return event;
    const official = publicVideo(event.original);
    const resolve = (url, evidenceUrl) => resolveSource(url, { signal, evidenceUrl }).catch(() => null);
    const [original, ...metadata] = await Promise.all([official ? resolve(official.url, event.captions ?? event.evidence) : null,
      ...event.versions.map(version => version.url === event.original ? null : resolve(version.url))]);
    signal.throwIfAborted();
    const versions = event.versions.filter((version, index) => version.url === event.original ||
      matchesVideoVersion(event, original, version, metadata[index], subject));
    return { ...event, versions };
  }

  async function processVersion(event, version, subject, signal, setStage) {
    const domestic = event.versions.find(item => item.platform !== "youtube");
    const options = { signal, evidenceUrl: event.captions ?? event.evidence, discovery: { subject, title: event.title, published: event.published,
      original: event.original, domestic: domestic?.url, domesticFull: domestic?.full } };
    setStage("source");
    let note = await submitVideo(version.url, options);
    const reused = note.status === "complete";
    let summarizing = false;
    let stage;
    while (["queued", "transcribing", "ready", "summarizing"].includes(note.status)) {
      const current = ["ready", "summarizing"].includes(note.status) ? "summary" : "transcript";
      if (stage !== current) { stage = current; setStage(stage); }
      if (note.status === "ready") {
        if (summarizing && note.error?.stage === "summary") break;
        await summarizeTask(note.task_id);
        summarizing = true;
      }
      if (note.status === "summarizing") summarizing = true;
      await delay(700, undefined, { signal });
      note = await getVideoTask(note.task_id, undefined);
    }
    if (note.status === "complete") return { noteId: note.task_id, reused };
    throw new Error(note.retry_error?.message ?? note.error?.message ?? "原作处理未完成。");
  }

  async function processEvent(event, subject, upgrade, token, signal, setStage) {
    const key = store.canonical(event.original, event.versions.map(version => version.url));
    while (!store.claimEvent(key, token)) await delay(750, undefined, { signal });
    try {
      const existing = store.find(key);
      if (existing?.note_id && (!upgrade || existing.full)) {
        const note = await getVideoTask(existing.note_id).catch(() => null);
        if (note?.status === "complete") return { note_id: note.task_id, title: event.title, original: event.original, reused: true,
          upgrade_available: !existing.full && event.versions.some(item => item.full) };
      }
      const problems = [];
      const versions = upgrade ? event.versions.filter(item => item.full) : event.versions;
      for (const version of versions) {
        signal.throwIfAborted();
        try {
          const { noteId, reused } = await processVersion(event, version, subject, signal, setStage);
          store.finishEvent(key, token, noteId, version.full);
          return { note_id: noteId, title: event.title, original: event.original, ...(reused ? { reused } : {}),
            upgrade_available: !version.full && event.versions.some(item => item.full) };
        } catch (error) {
          signal.throwIfAborted();
          problems.push(error.message.replace(/https?:\/\/\S+/giu, "〔链接〕").slice(0, 180));
        }
      }
      return { title: event.title, original: event.original,
        error: problems.at(-1) ?? "这个原作的字幕和音频暂时无法取得，已保留原作链接。" };
    } finally {
      store.releaseEvent(key, token);
    }
  }

  function start(id) {
    if (stopped || active.has(id)) return;
    const token = store.claim(id);
    if (!token) return;
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      try { if (!store.renew(id, token)) controller.abort(); }
      catch { controller.abort(); }
    }, 15_000).unref();
    const promise = Promise.resolve().then(async () => {
      const row = store.get(id);
      const setStage = stage => store.progress(id, token, stage);
      setStage(row.selection ? "source" : "search");
      const selection = row.selection ? JSON.parse(row.selection) : await search(row.query, { signal: controller.signal, answer: row.answer });
      if (selection.question) {
        store.finish(id, token, "clarification", { question: selection.question });
        return;
      }
      store.selection(id, token, selection);
      setStage("source");
      selection.events = await Promise.all(selection.events.map(event => checkVersions(event, selection.subject, controller.signal)));
      store.selection(id, token, selection);
      const notes = [];
      for (const event of selection.events) notes.push(await processEvent(event, selection.subject, selection.upgrade, token, controller.signal, setStage));
      const status = notes.some(item => item.note_id) ? "complete" : notes.length ? "failed" : "no_match";
      store.finish(id, token, status, { notes, candidates: selection.candidates, answer: selection.answer });
    }).catch(error => {
      if (!controller.signal.aborted) store.finish(id, token, "failed", { error: error.message.replace(/https?:\/\/\S+/giu, "〔链接〕").slice(0, 240) });
    }).finally(() => { clearInterval(heartbeat); active.delete(id); });
    active.set(id, { controller, promise });
  }

  function pump() {
    for (const { id } of store.pending()) {
      if (active.size >= 2) break;
      start(id);
    }
  }

  function submit(query) {
    const row = store.create(normalizeDiscoveryQuery(query));
    pump();
    return view(store.get(row.id));
  }

  function submitLink(url) {
    const source = publicVideo(url);
    if (!source) throw new Error("这个链接还未接入视频解析。");
    const row = store.create(`整理指定视频 ${source.url}`, { events: [
      { title: "指定的公开视频", original: source.url, versions: [{ ...source, full: true }] }
    ], candidates: [] }, `link:${source.url}`);
    pump();
    return view(store.get(row.id));
  }

  function answer(id, value) {
    if (!store.answer(id, normalizeDiscoveryQuery(value))) throw new Error("这项任务当前没有等待澄清。");
    pump();
    return view(store.get(id));
  }

  function redo(id, upgrade) {
    const row = store.get(id);
    if (!row || row.status === "running" || row.status === "clarification") throw new Error("请先等待这项任务完成。");
    const selection = row.selection && JSON.parse(row.selection);
    if (upgrade && (!selection || !view(row).notes?.some(note => note.upgrade_available))) throw new Error("没有可用的完整版可重做。");
    const selected = selection && { ...selection, upgrade };
    const fresh = store.create(row.query, selected, `redo:${id}:${upgrade}`);
    pump();
    return view(store.get(fresh.id));
  }

  function choose(id, index) {
    const row = store.get(id);
    const original = view(row)?.candidates?.[index - 1];
    const source = Number.isSafeInteger(index) && index > 0 ? publicVideo(original) : null;
    if (!source) throw new Error("这条候选尚未接入视频解析，请打开来源查看。");
    const prior = row.selection && JSON.parse(row.selection);
    const event = { title: "已确认的公开视频", original, versions: [{ ...source, full: false }] };
    const chosen = store.create(row.query, { subject: prior?.subject, events: [event], candidates: [] }, `candidate:${id}:${index}`);
    pump();
    return view(store.get(chosen.id));
  }

  async function close() {
    stopped = true;
    clearInterval(timer);
    const jobs = [...active.values()];
    for (const { controller } of jobs) controller.abort();
    await Promise.all(jobs.map(({ promise }) => promise));
  }

  timer = setInterval(pump, 2500).unref();
  return { submit, submitLink, get: id => view(store.get(id)), list: () => store.list().map(view), answer, redo, choose, close,
    search: async (query, signal) => search(normalizeDiscoveryQuery(query), { mode: "search", signal }) };
}
