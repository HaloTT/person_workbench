import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { interpretWechatMessage } from "../src/entries/wechat/conversation.mjs";
import { DoubaoFallbackError, generateTextWithFallback, runCodex, summarizeWithCodex } from "../src/video-notes/codex-summary.mjs";

const prompt = "根据合成样例返回一句普通文本。";
const schema = {
  type: "object", additionalProperties: false, required: ["action", "text"],
  properties: {
    action: { type: "string", enum: ["reply"] },
    text: { type: ["string", "null"] }
  }
};
const reply = { action: "reply", text: "这是合成答复。" };

function configure(t, model = "example-model") {
  const env = {
    WORKBENCH_CODEX: join(tmpdir(), randomUUID(), "codex"),
    ARK_API_KEY: "synthetic-api-key",
    WORKBENCH_DOUBAO_MODEL: model
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    if (value === null) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function fakeCodex(t, complete) {
  const spawn = t.mock.method(childProcess, "spawn", (_command, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    Promise.resolve().then(() => complete(args)).then(
      () => child.emit("close", 0),
      error => {
        child.emit("error", error);
        child.emit("close", 1);
      }
    );
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return spawn;
}

function arkResponse(value) {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(value) } }] });
}

test("a successful Codex response is used without contacting Doubao", async t => {
  configure(t);
  const spawn = fakeCodex(t, args => writeFile(args[args.indexOf("-o") + 1], JSON.stringify(reply), "utf8"));
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse(reply));
  const onFallback = t.mock.fn();

  assert.deepEqual(await generateTextWithFallback(prompt, schema, undefined, { onFallback }), reply);
  assert.equal(spawn.mock.callCount(), 1);
  const args = spawn.mock.calls[0].arguments[1];
  assert.equal(args[args.indexOf('service_tier="fast"') - 1], "-c");
  assert.equal(spawn.mock.calls[0].arguments[2].env.ARK_API_KEY, undefined);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(onFallback.mock.callCount(), 0);
});

test("when Codex is unavailable, the same prompt goes to Doubao once as a text request", async t => {
  configure(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse(reply));
  const onFallback = t.mock.fn();

  assert.deepEqual(await generateTextWithFallback(prompt, schema, undefined, { onFallback }), reply);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(onFallback.mock.callCount(), 1);
  const [endpoint, request] = fetch.mock.calls[0].arguments;
  const body = JSON.parse(request.body);
  assert.equal(endpoint, "https://ark.cn-beijing.volces.com/api/v3/chat/completions");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.Authorization, "Bearer synthetic-api-key");
  assert.equal(body.model, "example-model");
  assert.equal(body.service_tier, "fast");
  assert.deepEqual(body.messages.at(-1), { role: "user", content: prompt });
  assert.equal(body.tools, undefined);
});

test("the fallback rejects actions disallowed by its own schema", async t => {
  configure(t);
  const primarySchema = { ...schema, properties: { ...schema.properties, action: { enum: ["reply", "development"] } } };
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse({ ...reply, action: "development" }));

  await assert.rejects(generateTextWithFallback(prompt, primarySchema, undefined, { fallbackSchema: schema }), DoubaoFallbackError);
  assert.equal(fetch.mock.callCount(), 1);
});

test("a Codex timeout can fall back while the caller is still waiting", async t => {
  configure(t);
  fakeCodex(t, () => delay(30));
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse(reply));

  assert.deepEqual(await generateTextWithFallback(prompt, schema, undefined, { timeoutMs: 10 }), reply);
  assert.equal(fetch.mock.callCount(), 1);
});

test("caller cancellation during Codex skips Doubao", async t => {
  configure(t);
  const controller = new AbortController();
  const reason = new Error("stop synthetic request");
  fakeCodex(t, () => controller.abort(reason));
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse(reply));

  await assert.rejects(generateTextWithFallback(prompt, schema, controller.signal), error => error === reason);
  assert.equal(fetch.mock.callCount(), 0);
});

test("an unconfigured model preserves the Codex error", async t => {
  configure(t, null);
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse(reply));

  await assert.rejects(generateTextWithFallback(prompt, schema), /找不到 Codex CLI/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the Codex-only entry never calls Doubao even when it is configured", async t => {
  configure(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse(reply));

  await assert.rejects(runCodex(prompt, schema), /找不到 Codex CLI/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("WeChat uses the fallback for a reply and records the provider switch", async t => {
  configure(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse({ ...reply, ticket: 0, facts: [], continue: false }));
  const onActivity = t.mock.fn();

  assert.deepEqual(await interpretWechatMessage({ text: "你好", direct: true, onActivity }), reply);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(onActivity.mock.calls.at(-1).arguments[1], /切换到备用豆包/);
});

test("the default video summarizer keeps original timecodes when a Codex process fails", async t => {
  configure(t);
  fakeCodex(t, () => { throw new Error("synthetic CLI service failure"); });
  const fetch = t.mock.method(globalThis, "fetch", async () => arkResponse({
    title: "访谈示例", summary: "用户介绍了影片剪辑。", tags: ["剪辑"],
    highlights: [{ first_row: 1, last_row: 1, title: "剪辑", summary: "介绍影片剪辑。" }],
    transcript: [{ heading: "剪辑", text: "介绍影片剪辑。" }],
    cleaned_rows: [{ row: 1, text: "介绍影片剪辑。" }], emphasis: []
  }));
  const note = await summarizeWithCodex({ transcript: [{ start: 8, end: 15, text: "呃，介绍影片剪辑。" }] });

  assert.deepEqual(note.highlights[0], { start: 8, end: 15, title: "剪辑", summary: "介绍影片剪辑。" });
  assert.deepEqual(note.cleaned_transcript, [{ start: 8, end: 15, text: "介绍影片剪辑。" }]);
  assert.equal(fetch.mock.callCount(), 1);
});
