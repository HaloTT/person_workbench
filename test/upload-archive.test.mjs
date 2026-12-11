import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUploadArchive } from "../src/submissions/upload-archive.mjs";
import { dayMs } from "../src/submissions/upload-media-store.mjs";
import { identifySplitLayout } from "../src/submissions/upload-rendition.mjs";
import { openStore } from "../src/submissions/store.mjs";

test("expiry only deletes the upload after a verified archive has reached the configured age", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "workbench-video-archive-"));
  const store = openStore(join(folder, "workbench.sqlite"));
  const index = store.uploadMedia;
  const id = "a".repeat(64);
  const bad = "b".repeat(64);
  const input = { id, media_type: "video/quicktime" };
  const contents = Buffer.from("validated long-term rendition");
  let now = 1_000_000;
  const archive = createUploadArchive({
    index, dataDirectory: folder, now: () => now,
    async makeRendition(path, output) {
      if (path.endsWith(bad)) throw new Error("fixture failure");
      await writeFile(output, contents);
      return { size: contents.length, mode: "full" };
    },
  });
  t.after(async () => {
    await archive.close();
    store.close();
    await rm(folder, { recursive: true, force: true });
  });

  await mkdir(join(folder, "uploads"));
  const remoteSource = join(folder, "uploads", id);
  const failedSource = join(folder, "uploads", bad);
  await writeFile(remoteSource, "uploaded ordinary version");
  await writeFile(failedSource, "uploaded fail version");
  archive.register(id, true);
  archive.register(bad, true);
  assert.equal((await archive.getPlayback(input)).path, remoteSource);
  assert.deepEqual(index.settings(), { retention_days: 7 });
  assert.throws(() => index.saveSettings(0), /正整数/u);
  await archive.processNext();
  await archive.processNext();
  const playback = await archive.getPlayback(input);
  assert.equal(playback.type, "video/mp4");
  assert.deepEqual(await readFile(playback.path), contents);
  assert.equal(archive.view(bad).state, "failed");
  index.saveSettings(8);
  now += 7 * dayMs;
  await archive.prune();
  assert.ok(await readFile(remoteSource));
  now += dayMs;
  await archive.prune();
  await assert.rejects(readFile(remoteSource), { code: "ENOENT" });
  assert.ok(await readFile(failedSource));
  assert.equal(archive.view(id).original_deleted, true);
  assert.deepEqual(await archive.getPlayback(input), playback);
  await writeFile(remoteSource, "same upload submitted again");
  archive.register(id, true);
  await archive.prune();
  await assert.rejects(readFile(remoteSource), { code: "ENOENT" });
});

test("split detection requires a stable seam, motion below it, and an available corner", () => {
  const width = 96, height = 144;
  function splitFrames(busyCorner, boundaries = Array(14).fill(64)) {
    return Buffer.concat(boundaries.map((boundary, frame) => {
      const data = Buffer.alloc(width * height, 33);
      data.fill(frame % 2 === 0 ? 110 : 160, boundary * width);
      if (busyCorner) {
        for (let y = 3; y < 12; y++) for (let x = 81; x < 95; x++) data[y * width + x] = x % 2 ? 255 : 0;
      }
      return data;
    }));
  }
  assert.ok(Math.abs(identifySplitLayout(splitFrames(false)) - 64 / height) <= 0.02);
  assert.equal(identifySplitLayout(splitFrames(true)), null);
  const jittered = [64, 64, 64, 61, 64, 64, 61, 64, 61, 64, 64, 61, 64, 72];
  assert.equal(identifySplitLayout(splitFrames(false, jittered)), 64 / height);
  const unstable = [61, 72, 61, 72, 61, 72, 61, 72, 61, 72, 61, 72, 61, 72];
  assert.equal(identifySplitLayout(splitFrames(false, unstable)), null);
  assert.equal(identifySplitLayout(Buffer.alloc(width * height * 14, 80)), null);
});
