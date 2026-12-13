const retention = 7 * 86_400_000;

// Hash the whole input in bounded chunks. A name or a few matching frames cannot
// safely identify the footage that will be spliced into a new file.
export async function compressionKey(file, settings, check) {
  const chunkSize = 8 * 1024 ** 2;
  const hashes = [];
  for (let start = 0; start < file.size; start += chunkSize) {
    check();
    const bytes = await file.slice(start, start + chunkSize).arrayBuffer();
    hashes.push(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  }
  const data = new Blob([...hashes, JSON.stringify(settings)]);
  const digest = await crypto.subtle.digest("SHA-256", await data.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function transaction(mode, operation) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("workbench-compression", 1);
    open.onupgradeneeded = () => {
      const pieces = open.result.createObjectStore("pieces");
      pieces.createIndex("saved", "saved");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("pieces", mode);
      const request = operation(tx.objectStore("pieces"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

const range = key => IDBKeyRange.bound([key, 0], [key, Infinity]);
const batches = key => IDBKeyRange.bound([key, "mux-v1", 0], [key, "mux-v1", Infinity]);

export async function latestCompression() {
  const cutoff = Date.now() - retention;
  const cursor = await transaction("readwrite", store => {
    const index = store.index("saved");
    const expired = index.getAllKeys(IDBKeyRange.upperBound(cutoff));
    expired.onsuccess = () => {
      for (const key of expired.result) store.delete(key);
    };
    return index.openCursor(IDBKeyRange.lowerBound(cutoff, true), "prev");
  });
  return cursor?.value.info;
}

export function clearCompression(key, keepPieces = false) {
  return transaction("readwrite", store => {
    store.delete(batches(key));
    // An already complete set can be reused after upgrading or recovering.
    // Hide its resume prompt while leaving the original blobs untouched.
    if (keepPieces) return store.put({ saved: Date.now() }, [key, "finished"]);
    return store.delete(range(key));
  });
}

export async function compressionCache(key) {
  const [keys, grouped] = await Promise.all([range(key), batches(key)].map(bounds =>
    transaction("readonly", store => store.getAllKeys(bounds))));
  const saved = new Set(keys.map(([, index]) => index));
  const merged = new Set(grouped.map(([, , index]) => index));
  async function read(id) {
    const record = await transaction("readonly", store => store.get(id));
    if (!record?.blob?.size) throw new Error("找不到已保存的片段，请重新点击压缩。");
    return record.blob;
  }
  return {
    key, saved, merged,
    async save(index, bytes, info) {
      const value = { blob: new Blob([bytes]), info, saved: Date.now() };
      await transaction("readwrite", store => store.put(value, [key, index]));
      saved.add(index);
    },
    load: index => read([key, index]),
    async saveBatch(index, blob, info) {
      await transaction("readwrite", store => store.put({ blob, info, saved: Date.now() }, [key, "mux-v1", index]));
      merged.add(index);
    },
    loadBatch: index => read([key, "mux-v1", index]),
  };
}
