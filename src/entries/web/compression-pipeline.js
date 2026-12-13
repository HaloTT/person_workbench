export const batchSize = 10;

// Use the page's clock so a suspended worker can still be detected. Never
// let a progress event for one batch renew another batch's deadline.
export function batchWatch() {
  let running = [];
  return {
    observe(details, now) {
      running = details.map(item => {
        const previous = running.find(other => other.batch === item.batch);
        if (previous && previous.stage === item.stage && previous.piece === item.piece
          && previous.value >= item.value) return previous;
        return { ...item, since: now };
      });
    },
    resume(now) {
      for (const item of running) item.since = now;
    },
    inspect(now) {
      const stalled = running.filter(item => item.stage !== "encoding" && now - item.since >= 30_000);
      // A single worker owns both lanes. Let healthy batches commit before
      // restarting it, even if the earlier batch has already timed out.
      return { stalled, restart: stalled.length > 0 && stalled.length === running.length };
    },
  };
}

// Two concurrent conversions use independent decoder/encoder instances. Keep
// the next batch bounded while the previous batch is still being written.
export async function runBatches({ count, cache, encode, prepareAudio, merge, report, check,
  parallel = true, now = () => performance.now() }) {
  const total = Math.ceil(count / batchSize);
  const active = new Map();
  let lanes = parallel ? 2 : 1;
  let baseline, previous, failure;
  const pending = new Set();
  const merging = new Map();
  function update() {
    const saved = cache.saved.size;
    const encoded = saved + [...active].reduce((sum, [i, value]) => sum + (cache.saved.has(i) ? 0 : value), 0);
    const batches = cache.merged.size;
    const partial = [...merging].reduce((sum, [i, item]) => sum + (cache.merged.has(i) ? 0 : item.value), 0);
    const fraction = 0.65 * encoded / count + 0.25 * (batches + partial) / total;
    report({ saved, count, lanes, active: active.size, batches, total, fraction,
      details: [...merging.values()], batchNumbers: [...merging.keys()].map(i => i + 1),
      batchPercent: Math.floor((batches + partial) * 100 / total) });
  }
  async function compress(index) {
    active.set(index, 0);
    update();
    try {
      await encode(index, value => {
        active.set(index, value);
        update();
      });
    } finally {
      active.delete(index);
      update();
    }
  }

  async function fill(first, limit) {
    const missing = [];
    for (let i = first; i < limit; i++) if (!cache.saved.has(i)) missing.push(i);
    while (missing.length) {
      check();
      if (failure) throw failure;
      const group = missing.splice(0, lanes);
      const start = now();
      const results = await Promise.allSettled(group.map(compress));
      check();
      const elapsed = now() - start;
      const failed = results.find(r => r.status === "rejected");
      if (failed) {
        if (lanes === 1 || failed.reason.name === "QuotaExceededError") throw failed.reason;
        lanes = 1;
        missing.unshift(...group.filter(i => !cache.saved.has(i)));
      } else if (group.length === 2) {
        // Compare throughput for equal amounts of footage. Back off on a
        // sustained slowdown (e.g. thermal throttling).
        if (baseline && previous > baseline * 1.5 && elapsed > baseline * 1.5) lanes = 1;
        baseline = Math.min(baseline ?? elapsed, elapsed);
        previous = elapsed;
      }
    }
  }

  async function assemble(batch, first, limit, filled) {
    let ready = false, audio = 0;
    const mark = (value, stage, piece) => {
      merging.set(batch, { batch, value, stage, piece });
      update();
    };
    const preparing = () => mark(audio * 0.5, ready ? "audio" : "encoding");
    preparing();
    try {
      const [, sound] = await Promise.all([
        filled.then(() => { ready = true; if (prepareAudio) preparing(); }),
        prepareAudio?.(batch, value => { audio = value; preparing(); }),
      ]);
      check();
      if (failure) return;
      const mergingPiece = (value, piece) => mark(sound ? 0.5 + 0.5 * value : value, "mux", piece);
      mergingPiece(0, first);
      await merge(batch, first, limit, sound, mergingPiece);
    } finally {
      merging.delete(batch);
      update();
    }
  }

  update();
  for (let batch = 0; batch < total; batch++) {
    if (cache.merged.has(batch)) continue;
    while (pending.size >= lanes) await Promise.race(pending);
    check();
    if (failure) break;
    const first = batch * batchSize;
    const limit = Math.min(count, first + batchSize);
    const filled = fill(first, limit);
    const task = assemble(batch, first, limit, filled)
      .catch(error => { failure ??= error; })
      .finally(() => pending.delete(task));
    pending.add(task);
    // Share two segment encoders across batches, including when a batch
    // needs no work because its pieces came from a previous session.
    await filled;
  }
  await Promise.all(pending);
  check();
  if (failure) throw failure;
}
