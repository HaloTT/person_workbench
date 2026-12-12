import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openTopicBrief } from "../plugins/topic-brief/brief.mjs";
import { createWebWorkspace } from "../plugins/topic-brief/index.mjs";

const original = "synthetic-original-binding";
const changed = "synthetic-second-binding";
const day = n => `2026-12-0${n}`;
const at = n => Date.parse(day(n) + "T08:00:00+08:00");
const signal = new AbortController().signal;
const event = n => "topic-brief:" + day(n);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "brief-scope-"));
  const config = { stateFile: join(directory, "brief.sqlite"), topic: "剪辑", keywords: ["剪辑"],
    sources: [{ name: "合成周刊", url: "https://news.example.org/feed" }] };
  let worker;
  t.after(async () => { worker?.close(); await rm(directory, { recursive: true, force: true }); });
  const notices = [];
  const lookups = [];
  function restart(notificationScope, n, acknowledge = "queued") {
    worker?.close();
    worker = openTopicBrief(config, { notificationScope,
      fetchFeed() {
        const url = "https://news.example.org/" + n;
        return [{ title: "剪辑技巧" + n, summary: "", source: "合成周刊", time: at(n), url, key: url }];
      },
      notify(notice) {
        notices.push(notice);
        if (acknowledge === "lost") throw new Error("lost acknowledgement");
        return { id: notice.id, status: acknowledge };
      },
    });
    return worker;
  }
  let current;
  const [history] = createWebWorkspace({ config, get notificationScope() { return current; }, notificationStatus(id) {
    lookups.push(id);
    return { status: "sent", queuedAt: at(1), sentAt: at(1) + 60_000 };
  } }).pages;
  async function view(notificationScope, n) {
    current = notificationScope;
    const html = await history.render({ workspacePath: "/plugins/brief",
      searchParams: new URLSearchParams(n ? { day: day(n) } : {}),
      formAction: { path: "/api/plugins/brief/pages/history", token: "synthetic-token" } });
    assert.doesNotMatch(html, /synthetic-(original|second)-binding|notificationScope/u);
    return html;
  }
  return { config, restart, view, notices, lookups };
}

test("a lost queue receipt can only be retried under the original binding, without blocking a new issue", async t => {
  const { restart, view, notices, lookups } = await fixture(t);
  const first = restart(original, 1, "lost");
  await assert.rejects(first.run(at(1), signal), /lost acknowledgement/u);
  assert.equal(first.edition(day(1)).status, "pending");
  const second = restart(changed, 2);
  await second.run(at(2), signal);
  await second.run(at(2), signal);
  assert.deepEqual(notices.map(item => item.id), [event(1), event(2)]);
  assert.equal(second.edition(day(1)).bindingIssue, "changed");
  assert.equal(second.edition(day(2)).status, "queued");
  const held = await view(changed, 1);
  assert.match(held, /暂停补发[\s\S]*当前微信绑定与出刊时不同/u);
  assert.doesNotMatch(held, /微信已确认发送/u);
  assert.deepEqual(lookups, []);
  assert.match(await view(changed), /暂停补发 · 1 期/u);
  assert.deepEqual(lookups, [event(2)]);
  const missing = restart(undefined, 2);
  await missing.run(at(2), signal);
  assert.match(await view(undefined, 1), /无法核对当前微信绑定/u);
  assert.equal(notices.length, 2);
  const resumed = restart(original, 2, "duplicate");
  await resumed.run(at(2), signal);
  await resumed.run(at(2), signal);
  assert.equal(notices.length, 3);
  assert.deepEqual(notices.at(-1), notices[0]);
  assert.equal(resumed.edition(day(1)).status, "queued");
  assert.match(await view(original, 1), /微信已确认发送/u);
  assert.match(await view(original, 2), /已入队 · 发送确认未知/u);
  assert.deepEqual(lookups, [event(2), event(1)]);
  assert.doesNotMatch(JSON.stringify(notices), /synthetic-(original|second)-binding/u);
});

test("a scoped upgrade quarantines unverifiable pending legacy copies, preserving accepted and empty editions", async t => {
  const { config, restart, view, notices } = await fixture(t);
  const old = new DatabaseSync(config.stateFile);
  old.exec(`CREATE TABLE editions(day TEXT PRIMARY KEY, body TEXT NOT NULL, queued INTEGER NOT NULL);
    INSERT INTO editions VALUES('2026-12-01','旧稿待确认',0),('2026-12-02','旧稿已入队',1),('2026-12-03','',1);`);
  old.close();
  const worker = restart(original, 4);
  await worker.run(at(4), signal);
  assert.deepEqual(notices.map(item => item.id), [event(4)]);
  assert.deepEqual(worker.heldEditions(), [{ day: day(1), issue: "legacy" }]);
  assert.match(await view(original, 1), /旧刊未记录原微信绑定[\s\S]*旧稿待确认/u);
  assert.match(await view(original, 2), /微信已确认发送/u);
  assert.match(await view(original, 3), /空刊 · 未发通知/u);
  const missing = restart(undefined, 4);
  await missing.run(at(4), signal);
  assert.equal(notices.length, 1);
  assert.match(await view(undefined, 1), /旧刊未记录原微信绑定/u);
});

test("a host without binding support continues retrying its own unscoped pending editions", async t => {
  const { restart, notices } = await fixture(t);
  await assert.rejects(restart(undefined, 1, "lost").run(at(1), signal), /lost acknowledgement/u);
  const same = restart(undefined, 1, "duplicate");
  await same.run(at(1), signal);
  await same.run(at(1), signal);
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[0], notices[1]);
  assert.equal(same.edition(day(1)).status, "queued");
});
