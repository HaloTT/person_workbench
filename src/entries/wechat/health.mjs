// One database belongs to a single binding. A new process must not inherit "running".
export function createReceiverHealth(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS receiver_health (
    id INTEGER PRIMARY KEY CHECK(id=1), status TEXT NOT NULL, updated INTEGER NOT NULL, success INTEGER, reason TEXT
  );
  CREATE TABLE IF NOT EXISTS plugin_health (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, updated INTEGER NOT NULL, success INTEGER, reason TEXT
  );
  UPDATE plugin_health SET status='inactive';`);
  const poll = db.prepare(`INSERT INTO receiver_health(id,status,updated,success,reason) VALUES(1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated=excluded.updated,
    success=coalesce(excluded.success,receiver_health.success), reason=excluded.reason`);
  const plugin = db.prepare(`INSERT INTO plugin_health(id,status,updated,success,reason) VALUES(?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated=excluded.updated,
    success=coalesce(excluded.success,plugin_health.success), reason=excluded.reason`);
  function update(status, reason = null) {
    const now = Date.now();
    poll.run(status, now, status === "connected" ? now : null, reason);
  }
  update("starting");
  return {
    update,
    plugin(id, status, reason = null) {
      const now = Date.now();
      plugin.run(id, status, now, status === "running" ? now : null, reason);
    },
    stop() {
      db.exec("UPDATE plugin_health SET status='stopped' WHERE status IN ('running','starting')");
      if (db.prepare("SELECT status FROM receiver_health WHERE id=1").get()?.status !== "rebind") update("stopped");
    }
  };
}

export function readReceiverHealth(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='receiver_health'").get()) return null;
  const poll = db.prepare("SELECT status, updated, success, reason FROM receiver_health WHERE id=1").get();
  if (!poll) return null;
  // A request can last 40s and exponential backoff another 60s.
  if (["starting", "connected", "retrying"].includes(poll.status) && Date.now() - poll.updated > 120_000) {
    poll.status = "stale";
    poll.reason = "超过 2 分钟未更新，请检查收件进程。";
  }
  const plugins = db.prepare(`SELECT id,status,updated,success,reason FROM plugin_health
    WHERE status<>'inactive' ORDER BY id`).all();
  return { ...poll, plugins };
}
