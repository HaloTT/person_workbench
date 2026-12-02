import assert from "node:assert/strict";
import { mkdtempDisposable, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { receiveVideo } from "../src/entries/video-upload.mjs";

function request(chunks, declaredLength) {
  const stream = Readable.from(chunks);
  stream.headers = { "content-type": "application/octet-stream" };
  if (declaredLength !== undefined) stream.headers["content-length"] = String(declaredLength);
  return stream;
}

// Only the QuickTime container signature is needed to exercise the ingest path.
const video = Buffer.from("\x00\x00\x00\x18ftypqt  000000000000");

test("concurrent uploads publish a single original without storing request chunks separately", async () => {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-upload-test-"));
  try {
    const upload = (name) => receiveVideo(request([video.subarray(0, 4), video.subarray(4)]), {
      name, directory: temporary.path
    });
    const [first, duplicate] = await Promise.all([upload("录播.mov"), upload("copy.MOV")]);
    assert.equal(first.id, duplicate.id);
    assert.equal(first.media_type, "video/quicktime");
    assert.deepEqual(await readFile(first.localPath), video);
    assert.deepEqual(await readdir(temporary.path), [first.id]);
  } finally { await temporary.remove(); }
});

test("oversize and incomplete uploads leave no temporary files", async () => {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-upload-test-"));
  try {
    const opts = { name: "录播.mov", directory: temporary.path };
    await assert.rejects(receiveVideo(request([video]), { ...opts, maxBytes: 16 }), { statusCode: 413 });
    await assert.rejects(receiveVideo(request([video], video.length + 5), opts), { statusCode: 400 });
    assert.deepEqual(await readdir(temporary.path), []);
  } finally { await temporary.remove(); }
});
