import { test } from "node:test";
import assert from "node:assert/strict";
import { batchWatch, runBatches } from "../src/entries/web/compression-pipeline.js";

function pipeline(count) {
  const cache = { saved: new Set(), merged: new Set() };
  const states = [];
  return {
    count, cache, states, report: state => states.push(state), check() {},
    async encode(index) { cache.saved.add(index); },
    async merge(batch) { cache.merged.add(batch); },
  };
}

test("two encoders run with audio and the next batch starts while the first is being merged", async () => {
  const job = pipeline(21);
  const { promise, resolve } = Promise.withResolvers();
  let audioStarted = false;
  const ranges = [];
  await runBatches({
    ...job,
    async prepareAudio(batch) { audioStarted = true; return batch + 1; },
    async encode(index) {
      await Promise.resolve();
      assert.ok(audioStarted);
      if (index === 10) resolve();
      job.cache.saved.add(index);
    },
    async merge(batch, first, limit, audio) {
      assert.equal(audio, batch + 1);
      for (let i = first; i < limit; i++) assert.ok(job.cache.saved.has(i));
      ranges.push([first, limit]);
      if (batch === 0) await promise;
      job.cache.merged.add(batch);
    },
  });
  assert.deepEqual(ranges, [[0, 10], [10, 20], [20, 21]]);
  assert.equal(Math.max(...job.states.map(s => s.active)), 2);
  assert.equal(job.states.at(-1).fraction, 0.9);
});

test("resume 124 saved pieces from two complete batches even when batches finish out of order", async () => {
  const job = pipeline(124);
  for (let i = 0; i < 124; i++) job.cache.saved.add(i);
  job.cache.merged = new Set([0, 1]);
  const { promise, resolve } = Promise.withResolvers();
  const order = [];
  await runBatches({
    ...job,
    async encode() { assert.fail("already compressed"); },
    async merge(batch, first, limit) {
      if (batch === 2) await promise;
      if (batch === 3) resolve();
      assert.ok(batch >= 2);
      if (batch === 12) assert.deepEqual([first, limit], [120, 124]);
      order.push(batch);
      job.cache.merged.add(batch);
    },
  });
  assert.equal(order[0], 3);
  assert.equal(job.cache.merged.size, 13);
  assert.equal(job.cache.saved.size, 124);
});

test("back off to one encoder on resource failure, without redoing the other saved piece", async () => {
  const job = pipeline(6);
  const calls = [];
  await runBatches({
    ...job,
    async encode(index) {
      calls.push(index);
      if (index === 0 && calls.length === 1) throw new Error("codec busy");
      job.cache.saved.add(index);
    },
  });
  assert.deepEqual(calls, [0, 1, 0, 2, 3, 4, 5]);
  assert.ok(job.states.filter(s => s.lanes === 1).every(s => s.active <= 1));
  assert.equal(job.states.at(-1).lanes, 1);
});

test("sustained slower pairs reduce concurrency, isolated fluctuations do not", async () => {
  const job = pipeline(10);
  const times = [0, 10, 10, 30, 30, 40, 40, 60, 60, 80];
  await runBatches({ ...job, now: () => times.shift() });
  assert.ok(job.states.filter(s => s.saved < 10).every(s => s.lanes === 2));
  assert.equal(job.states.at(-1).lanes, 1);
});

test("a failed batch is not committed and completed batches remain usable", async () => {
  const job = pipeline(20);
  await assert.rejects(runBatches({
    ...job, parallel: false,
    async merge(batch) {
      if (batch === 1) throw new Error("disk full");
      job.cache.merged.add(batch);
    },
  }), /disk full/);
  assert.deepEqual([...job.cache.merged], [0]);
  assert.equal(job.cache.saved.size, 20);
  await runBatches(job);
  assert.deepEqual([...job.cache.merged], [0, 1]);
});

test("batch 8 progress cannot mask a stuck piece in batch 3 and healthy batches drain first", () => {
  const watch = batchWatch();
  const third = { batch: 2, stage: "mux", piece: 24, value: 0.41 };
  watch.observe([third, { batch: 3, stage: "audio", value: 0 }], 0);
  watch.observe([third, { batch: 7, stage: "audio", value: 0.1 }], 30_000);
  assert.deepEqual(watch.inspect(30_000), { stalled: [{ ...third, since: 0 }], restart: false });
  watch.observe([third], 40_000);
  assert.equal(watch.inspect(40_000).restart, true);
  watch.resume(41_000);
  assert.equal(watch.inspect(70_999).restart, false);
  watch.observe([{ ...third, piece: 25 }], 71_000);
  assert.equal(watch.inspect(71_001).restart, false);
  watch.observe([], 72_000);
  assert.equal(watch.inspect(120_000).restart, false);
});

test("audio and mux have independent progress and waiting for encoders is not a merge stall", () => {
  const watch = batchWatch();
  watch.observe([{ batch: 2, stage: "encoding", value: 0.5 }], 0);
  assert.equal(watch.inspect(90_000).restart, false);
  watch.observe([{ batch: 2, stage: "audio", value: 0.1 }], 90_000);
  watch.observe([{ batch: 2, stage: "audio", value: 0.2 }], 119_000);
  assert.equal(watch.inspect(120_000).restart, false);
  assert.equal(watch.inspect(149_000).restart, true);
  watch.observe([{ batch: 2, stage: "mux", value: 0.5, piece: 20 }], 150_000);
  assert.equal(watch.inspect(150_000).restart, false);
});
