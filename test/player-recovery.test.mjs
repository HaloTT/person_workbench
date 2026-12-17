import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../src/player.js", import.meta.url), "utf8");

function player(transcriptRanges = [], { uploadPlayback = false, hash = "" } = {}) {
  function element() {
    const target = new EventTarget();
    return Object.assign(target, { hidden: false, textContent: "", classList: { toggle() {} },
      setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k]; }, removeAttribute(k) { delete this[k]; },
      fire(name) { this.dispatchEvent(new Event(name)); } });
  }
  const nodes = Object.fromEntries(["video", "videoGestures", "gestureProgress", "gestureProgressBar", "gestureProgressTime",
    "player", "playerOptions", "playerOptionsToggle", "playToggle", "highlightsMode", "fullMode",
    "modeProgress", "modeProgressBar", "status", "retry", "interactiveControls", "interactiveSegments",
    "nativeHint", "nativeSegments", "followControl", "followTranscript"]
    .map(name => [name, element()]));
  nodes.retry.hidden = true;
  nodes.gestureProgress.hidden = true;
  Object.assign(nodes.videoGestures, { clientWidth: 300, setPointerCapture() {} });
  nodes.playerOptions.open = true;
  nodes.interactiveControls.contains = () => false;
  nodes.followTranscript.checked = true;
  nodes.player.getBoundingClientRect = () => ({ left: 0, right: 350, height: 225 });
  const rows = transcriptRanges.map(([start, end], index) => Object.assign(element(), {
    play: element(), querySelector() { return this.play; }, focus() { this.focused = true; }, scrollIntoView() {},
    dataset: { start, end }, getBoundingClientRect: () => ({ left: 0, right: 350, top: 360 + index * 30, height: 30 })
  }));
  if (rows.length) nodes.transcript = { open: false, querySelectorAll: () => rows };
  const scrolls = [];
  const videos = [];
  function media(node, properties) {
    return Object.assign(node, {
      readyState: 0, currentTime: 0, paused: true, duration: 150, loads: 0, plays: 0,
      play() {
        this.plays++;
        if (this.playError) return Promise.reject(this.playError);
        this.paused = false;
        this.fire("play");
        return Promise.resolve();
      },
      pause() { this.paused = true; this.fire("pause"); },
      load() { this.loads++; this.readyState = 0; this.currentTime = 0; this.error = null; this.seeking = false; },
      setBuffered(start, end) { this.buffered = { length: 1, start: () => start, end: () => end }; },
      buffered: { length: 0 }
    }, properties);
  }
  const video = media(nodes.video, {
    id: "video", src: "https://example.invalid/video.mp4", readyState: 4, playbackRate: 1.25, muted: false,
    parentElement: { append: (standby) => videos.push(standby) }
  });
  if (uploadPlayback) video.setAttribute("data-upload-playback", "");
  video.setBuffered(0, 150);
  videos.push(video);
  const segments = [1, 60, 120].map(start => Object.assign(element(), { dataset: { start, end: start + 5, title: "段" + start } }));
  const timers = new Map();
  let nextId = 0;
  const window = Object.assign(element(), { innerHeight: 700, location: { hash }, scrollBy: (_, amount) => scrolls.push(amount) });
  runInNewContext(source, { document: { readyState: "complete", getElementById: key => nodes[key],
    createElement: () => media(element()),
    documentElement: { classList: { add() {} } },
    querySelectorAll: selector => selector === "button.segment" ? segments : [],
    querySelector: () => ({ querySelector: () => element() }) },
    HTMLMediaElement: { HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3 },
    getComputedStyle: () => ({ top: "0px" }), window,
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
  function passHold() {
    for (const [id, { fn, delay }] of timers) {
      if (delay >= 1000) continue;
      timers.delete(id);
      fn();
    }
  }
  function pointer(type, clientX, clientY = 100) {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      pointerId: 1, isPrimary: true, pointerType: "touch", button: 0, clientX, clientY
    });
    nodes.videoGestures.dispatchEvent(event);
  }
  return { ...nodes, video, videos, segments, rows, scrolls, passWatchdog, passHold, pointer, window };
}

test("a reference opens the exact overlapping row, cues without autoplay and tracks the next fragment", () => {
  const { rows, transcript, window, video, fullMode } = player([[1, 6], [2.25, 4.75], [60, 65]], { hash: "#t=2.25,4.75" });
  assert.equal(transcript.open, true);
  assert.equal(rows[0]["data-referenced"], undefined);
  assert.equal(rows[1]["data-referenced"], "");
  assert.equal(rows[1].focused, true);
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 2.25);
  assert.equal(fullMode["aria-pressed"], "true");
  rows[1].play.fire("click");
  assert.equal(video.paused, false);
  window.location.hash = "#t=60,65";
  window.fire("hashchange");
  assert.equal(rows[1]["data-referenced"], undefined);
  assert.equal(rows[2]["data-referenced"], "");
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 60);
  window.location.hash = "#t=65,5";
  window.fire("hashchange");
  assert.equal(rows[2]["data-referenced"], undefined);
  assert.equal(video.currentTime, 60);
});

test("single Wiki timestamps and ranged references can replace each other, including gaps and zero", () => {
  const { rows, transcript, window, video, fullMode } = player([[1, 6], [2, 3], [60, 65]], { hash: "#t=2.25" });
  assert.equal(transcript.open, true);
  assert.equal(rows[1]["data-referenced"], "");
  assert.equal(rows[1]["aria-current"], "true");
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 2.25);
  assert.equal(fullMode["aria-pressed"], "true");
  function visit(hash) {
    window.location.hash = hash;
    window.fire("hashchange");
  }
  visit("#t=60,65");
  assert.equal(video.currentTime, 60);
  assert.equal(rows[1]["data-referenced"], undefined);
  assert.equal(rows[2]["data-referenced"], "");
  visit("#t=3");
  assert.equal(rows[0]["data-referenced"], "");
  assert.equal(video.currentTime, 3);
  visit("#t=34.125");
  assert.equal(video.currentTime, 34.125);
  assert.ok(rows.every(row => row["data-referenced"] === undefined));
  for (const invalid of ["#t=864000", "#t=-1", "#t=23,", "#t=3.5,2", "#other"]) visit(invalid);
  assert.equal(video.currentTime, 34.125);
  visit("#t=0");
  assert.equal(video.currentTime, 0);
  assert.equal(video.plays, 0);
});

test("single Wiki timestamps seek old highlight-only notes without a transcript", () => {
  const { video, fullMode } = player([], { hash: "#t=42.5" });
  assert.equal(fullMode["aria-pressed"], "true");
  assert.equal(video.currentTime, 42.5);
  assert.equal(video.paused, true);
});

test("text-only legacy rows can be cited without any video or interactive controls", () => {
  const window = Object.assign(new EventTarget(), { location: { hash: "#t=11.2" } });
  const rows = [2, 10].map(start => ({
    dataset: { start, end: start + 2 }, focus() {}, scrollIntoView() { this.scrolled = true; },
    setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; },
  }));
  const transcript = { open: false, querySelectorAll: () => rows };
  const document = { readyState: "complete", getElementById: id => id === "transcript" ? transcript : null,
    querySelectorAll: () => [] };
  runInNewContext(source, { document, window });
  assert.equal(transcript.open, true);
  assert.equal(rows[1]["data-referenced"], "");
  assert.equal(rows[1].scrolled, true);
  window.location.hash = "#t=2,4";
  window.dispatchEvent(new Event("hashchange"));
  assert.equal(rows[1]["data-referenced"], undefined);
  assert.equal(rows[0]["data-referenced"], "");
});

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
  assert.deepEqual(scrolls, [-87.5], "center the first line between the sticky player and viewport bottom");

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

test("an uploaded recording stays visible after a mid-playback error and retries at the last position", () => {
  const { video, player: panel, segments, status, retry, interactiveSegments } = player([], { uploadPlayback: true });
  segments[1].fire("click");
  video.currentTime = 62.25;
  video.fire("timeupdate");
  video.paused = true;
  video.readyState = 0;
  video.currentTime = 0;
  video.fire("timeupdate");
  video.error = { code: 2 };
  video.fire("error");

  assert.equal(panel.hidden, false);
  assert.equal(interactiveSegments.hidden, false);
  assert.equal(retry.hidden, false);
  assert.match(status.textContent, /录播暂时无法继续播放/);

  video.currentTime = 0;
  retry.fire("click");
  assert.equal(video.loads, 1);
  video.readyState = 4;
  video.fire("loadedmetadata");
  assert.equal(video.currentTime, 62.25);
  video.currentTime = 62.5;
  video.fire("timeupdate");
  assert.equal(retry.hidden, true);
  assert.match(status.textContent, /精华 2/);
});

test("a mobile stream stuck at the beginning stops seeking and offers cache playback", () => {
  const { video, segments, status, retry } = player([], { uploadPlayback: true });
  segments[0].fire("click");
  for (let i = 0; i < 3; i++) {
    video.currentTime = 0;
    video.fire("seeked");
  }
  assert.ok(video.paused);
  assert.equal(retry.hidden, false);
  assert.match(status.textContent, /下载缓存/);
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

test("precision seeking uses highlight elapsed time and full mode uses original time", () => {
  const { video, modeProgressBar, fullMode, highlightsMode, segments } = player();
  modeProgressBar.value = 5;
  modeProgressBar.fire("input");
  assert.equal(video.currentTime, 1, "preview does not initiate a media seek");
  modeProgressBar.fire("change");
  assert.equal(video.currentTime, 60);
  assert.equal(segments[1]["aria-current"], "true");
  modeProgressBar.value = 2.5;
  modeProgressBar.fire("change");
  assert.equal(video.currentTime, 3.5);
  fullMode.fire("click");
  modeProgressBar.value = 123;
  modeProgressBar.fire("change");
  assert.equal(video.currentTime, 123);
  assert.equal(video.paused, true);
  highlightsMode.fire("click");
  assert.equal(modeProgressBar.value, 13);
});

test("holding previews the mode timeline and release uses the final drag position", () => {
  const { video, gestureProgress, gestureProgressBar, gestureProgressTime, passHold, pointer } = player();
  video.currentTime = 3;
  video.fire("seeked");
  pointer("pointerdown", 100);
  passHold();
  assert.equal(gestureProgress.hidden, false);
  assert.equal(gestureProgressTime.textContent, "0:02 / 0:15");
  pointer("pointerup", 100);
  assert.equal(gestureProgress.hidden, true);
  assert.equal(video.currentTime, 3);

  pointer("pointerdown", 100);
  passHold();
  pointer("pointermove", 200);
  assert.equal(gestureProgressBar.value, 7);
  assert.equal(gestureProgressTime.textContent, "0:07 / 0:15");
  assert.equal(video.currentTime, 3);
  pointer("pointerup", 220);
  assert.equal(gestureProgress.hidden, true);
  assert.equal(video.currentTime, 63);
  assert.equal(video.paused, true);
});

test("cancelled gestures and mode changes discard the preview", () => {
  const { video, gestureProgress, fullMode, passHold, pointer } = player();
  pointer("pointerdown", 100);
  pointer("pointermove", 101, 140);
  passHold();
  assert.equal(gestureProgress.hidden, true);

  pointer("pointerdown", 100);
  passHold();
  pointer("pointermove", 200);
  pointer("pointercancel", 200);
  pointer("pointerup", 200);
  assert.equal(gestureProgress.hidden, true);
  assert.equal(video.currentTime, 1);

  pointer("pointerdown", 100);
  passHold();
  pointer("pointermove", 200);
  fullMode.fire("click");
  pointer("pointerup", 200);
  assert.equal(gestureProgress.hidden, true);
  assert.equal(video.currentTime, 1);
});

test("the next distant highlight can continue in the preloaded player and reuse the first player for the following one", async () => {
  const { video, videos, segments, fullMode } = player();
  video.setBuffered(0, 20);
  segments[0].fire("click");
  video.fire("playing");
  const standby = videos[1];
  assert.equal(standby.hidden, true);
  assert.equal(standby.currentTime, 60);
  assert.equal(standby.src, video.src);
  standby.readyState = 4;
  standby.setBuffered(58, 78);
  video.currentTime = 6;
  video.fire("timeupdate");
  await new Promise(setImmediate);
  assert.equal(standby.id, "video");
  assert.equal(standby.playbackRate, 1.25);
  assert.equal(standby.paused, false);
  assert.equal(video.hidden, true);
  assert.equal(video.paused, true);
  assert.equal(videos.length, 2);
  assert.equal(video.currentTime, 120);
  fullMode.fire("click");
  assert.equal(video.src, undefined);
  assert.equal(standby.currentTime, 60);
});

test("when browser policy blocks a preloaded player, playback continues with a seek on the original one", async () => {
  const { video, videos, segments, retry } = player();
  video.setBuffered(0, 20);
  segments[0].fire("click");
  video.fire("playing");
  const standby = videos[1];
  standby.readyState = 4;
  standby.playError = { name: "NotAllowedError" };
  video.currentTime = 6;
  video.fire("timeupdate");
  await new Promise(setImmediate);
  assert.equal(video.id, "video");
  assert.equal(video.currentTime, 60);
  assert.equal(video.paused, false);
  assert.equal(standby.hidden, true);
  assert.equal(standby.src, undefined);
  assert.equal(retry.hidden, true);
});
