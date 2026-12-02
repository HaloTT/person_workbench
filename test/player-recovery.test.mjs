import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../src/player.js", import.meta.url), "utf8");

function player(transcriptRanges = []) {
  function element() {
    const target = new EventTarget();
    return Object.assign(target, { hidden: false, textContent: "", classList: { toggle() {} },
      setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k]; }, removeAttribute(k) { delete this[k]; },
      fire(name) { this.dispatchEvent(new Event(name)); } });
  }
  const nodes = Object.fromEntries(["video", "player", "playerOptions", "playerOptionsToggle", "playToggle", "highlightsMode", "fullMode",
    "modeProgress", "modeProgressBar", "status", "retry", "interactiveControls", "interactiveSegments",
    "nativeHint", "nativeSegments", "followControl", "followTranscript"]
    .map(name => [name, element()]));
  nodes.retry.hidden = true;
  nodes.playerOptions.open = true;
  nodes.interactiveControls.contains = () => false;
  nodes.followTranscript.checked = true;
  nodes.player.getBoundingClientRect = () => ({ left: 0, right: 350, height: 225 });
  const rows = transcriptRanges.map(([start, end], index) => Object.assign(element(), {
    dataset: { start, end }, getBoundingClientRect: () => ({ left: 0, right: 350, top: 360 + index * 30 })
  }));
  if (rows.length) nodes.transcript = { open: false, querySelectorAll: () => rows };
  const scrolls = [];
  const video = Object.assign(nodes.video, {
    src: "https://example.invalid/video.mp4", readyState: 4, currentTime: 0, paused: true, duration: 150,
    loads: 0, plays: 0,
    play() { this.plays++; this.paused = false; this.fire("play"); return Promise.resolve(); },
    pause() { this.paused = true; this.fire("pause"); },
    load() { this.loads++; this.readyState = 0; this.currentTime = 0; this.error = null; this.seeking = false; }
  });
  const segments = [1, 60, 120].map(start => Object.assign(element(), { dataset: { start, end: start + 5, title: "段" + start } }));
  const timers = new Map();
  let nextId = 0;
  runInNewContext(source, { document: { readyState: "complete", getElementById: key => nodes[key],
    querySelectorAll: () => segments, querySelector: () => ({ querySelector: () => element() }) },
    HTMLMediaElement: { HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3 },
    getComputedStyle: () => ({ top: "0px" }), window: { scrollBy: (_, amount) => scrolls.push(amount) },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: (fn, delay) => { timers.set(++nextId, { fn, delay }); return nextId; },
    clearTimeout: id => timers.delete(id) });
  function passWatchdog() {
    const active = [...timers];
    for (const [id, { fn, delay }] of active) {
      assert.ok(delay >= 1000 && delay <= 10000, "finite user-visible buffering timeout");
      timers.delete(id);
      fn();
    }
  }
  return { ...nodes, video, segments, rows, scrolls, passWatchdog };
}

test("a seek that never receives media shows retry, and another highlight reloads inside the user's click", () => {
  const { video, segments, retry, status, passWatchdog } = player();
  segments[1].fire("click");
  video.seeking = true; video.readyState = 1;
  video.fire("seeking"); video.fire("waiting"); video.fire("stalled");
  passWatchdog();
  assert.equal(retry.hidden, false);
  assert.match(status.textContent, /查结果/);
  assert.equal(video.loads, 0); // No automatic reload loop.
  segments[2].fire("click");
  assert.equal(video.loads, 1);
  assert.equal(video.plays, 2);
  video.readyState = 1; video.fire("loadedmetadata");
  assert.equal(video.currentTime, 120);
  video.readyState = 4; video.fire("seeked"); video.currentTime = 120.5; video.fire("timeupdate");
  assert.equal(retry.hidden, true);
  assert.match(status.textContent, /精华 3/);
});

test("transcript follows original timestamps across highlight jumps and leaves gaps unselected", () => {
  const { video, segments, rows, scrolls, transcript, playerOptions, followTranscript, fullMode } =
    player([[1, 4], [2, 3], [60, 62], [120, 124]]);
  assert.equal(transcript.open, false);
  assert.deepEqual(scrolls, []);
  segments[0].fire("click");
  assert.equal(transcript.open, true);
  assert.equal(playerOptions.open, false);
  assert.equal(rows[0]["aria-current"], "true");
  assert.equal(scrolls.length, 1);

  video.currentTime = 2.5;
  video.fire("timeupdate");
  assert.equal(rows[0]["aria-current"], undefined);
  assert.equal(rows[1]["aria-current"], "true");
  video.fire("timeupdate");
  assert.equal(scrolls.length, 2);

  video.currentTime = 6;
  video.fire("timeupdate");
  assert.equal(video.currentTime, 60);
  assert.equal(rows[1]["aria-current"], undefined);
  assert.equal(rows[2]["aria-current"], "true");
  assert.equal(scrolls.length, 3);

  followTranscript.checked = false;
  followTranscript.fire("change");
  fullMode.fire("click");
  video.currentTime = 75;
  video.fire("timeupdate");
  assert.ok(rows.every(row => row["aria-current"] === undefined));
  video.currentTime = 121;
  video.fire("seeked");
  assert.equal(rows[3]["aria-current"], "true");
  assert.equal(scrolls.length, 3);
});

test("full mode retains its position after a failed source; pausing or finishing does not trigger a retry", () => {
  const { video, fullMode, playToggle, status, retry, passWatchdog } = player();
  fullMode.fire("click"); playToggle.fire("click");
  video.currentTime = 37.75; video.fire("timeupdate");
  video.error = { code: 2 }; video.fire("error");
  video.currentTime = 0;
  retry.fire("click");
  assert.equal(video.loads, 1);
  video.readyState = 4; video.fire("loadedmetadata");
  assert.equal(video.currentTime, 37.75);
  video.currentTime += 0.25; video.fire("timeupdate");
  assert.equal(fullMode["aria-pressed"], "true");
  assert.equal(retry.hidden, true);
  playToggle.fire("click"); passWatchdog();
  assert.equal(retry.hidden, true);
  assert.doesNotMatch(status.textContent, /中断|缓冲/);
});

test("healthy progress keeps the retry hidden, and a temporary stall can clear through real playback without reloading", () => {
  const { video, segments, status, retry, passWatchdog } = player();
  segments[1].fire("click");
  video.currentTime = 61; video.fire("timeupdate"); passWatchdog();
  assert.equal(retry.hidden, true);
  video.readyState = 2; video.fire("waiting"); passWatchdog();
  assert.equal(retry.hidden, false);
  video.readyState = 4;
  video.fire("play"); video.fire("seeked");
  assert.equal(retry.hidden, false);
  video.currentTime = 62; video.fire("timeupdate");
  assert.equal(retry.hidden, true);
  assert.match(status.textContent, /精华 2/);
  assert.equal(video.loads, 0);
});
