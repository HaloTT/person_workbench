import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateAccount } from "./wechat/ilink.mjs";

const codeLifetime = 10 * 60_000;
const sessionLifetime = 30 * 24 * 60 * 60_000;
const cookieName = "__Host-workbench-session";
const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function cookie(value, maxAge) {
  return `${cookieName}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

function sessionToken(req) {
  const match = new RegExp(`(?:^|;\\s*)${cookieName}=([a-f0-9]{64})(?:;|$)`).exec(req.headers.cookie ?? "");
  return match?.[1];
}

export function openRemoteWorkspace({ file, account, origin, now = Date.now }) {
  const scope = digest(account.bot, account.owner, origin);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS sign_in_codes (
      scope TEXT PRIMARY KEY, salt TEXT NOT NULL, digest TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS browser_sessions (
      digest TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, frame_digest TEXT NOT NULL UNIQUE
    );`);
  const pending = db.prepare("SELECT salt,digest,expires,attempts FROM sign_in_codes WHERE scope=?");
  const discard = db.prepare("DELETE FROM sign_in_codes WHERE scope=?");
  const failedAttempt = db.prepare("UPDATE sign_in_codes SET attempts=attempts+1 WHERE scope=?");
  const grant = db.prepare("INSERT INTO browser_sessions(digest,scope,expires,frame_digest) VALUES(?,?,?,?)");
  const check = db.prepare("SELECT 1 FROM browser_sessions WHERE digest=? AND scope=? AND expires>?");
  const checkFrame = db.prepare("SELECT 1 FROM browser_sessions WHERE frame_digest=? AND scope=? AND expires>?");
  const revoke = db.prepare("DELETE FROM browser_sessions WHERE digest=? AND scope=?");
  const prune = db.prepare("DELETE FROM browser_sessions WHERE expires<=?");

  function issueCode() {
    const code = String(randomInt(100_000_000)).padStart(8, "0");
    const salt = randomBytes(16).toString("hex");
    db.prepare("INSERT OR REPLACE INTO sign_in_codes VALUES(?,?,?,?,0)")
      .run(scope, salt, digest(scope, salt, code), now() + codeLifetime);
    return code;
  }

  function redeemCode(code) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const time = now();
      const record = pending.get(scope);
      let token;
      if (record) {
        if (record.expires <= time || record.attempts >= 7) {
          discard.run(scope);
        } else if (/^\d{8}$/.test(code) && record.digest === digest(scope, record.salt, code)) {
          discard.run(scope);
          prune.run(time);
          token = randomBytes(32).toString("hex");
          grant.run(digest(token), scope, time + sessionLifetime, digest(digest("plugin-frame", token)));
        } else {
          failedAttempt.run(scope);
        }
      }
      db.exec("COMMIT");
      return token && cookie(token, sessionLifetime / 1000);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function hasSession(req) {
    const token = sessionToken(req);
    return Boolean(token && check.get(digest(token), scope, now()));
  }

  function logout(req) {
    const token = sessionToken(req);
    if (token) revoke.run(digest(token), scope);
    return cookie("", 0);
  }

  // Sandboxed plugin forms use an opaque origin and cannot send the main session cookie.
  function frameKey(req) { return digest("plugin-frame", sessionToken(req)); }
  function canReadFrame(key) { return Boolean(checkFrame.get(digest(key), scope, now())); }

  return { origin, issueCode, redeemCode, hasSession, logout, frameKey, canReadFrame, close: () => db.close() };
}

export async function configureRemoteWorkspace(dataDirectory, account) {
  if (process.env.WORKBENCH_WECHAT_REMOTE_WORKSPACE !== "1") return;
  const base = new URL(process.env.WORKBENCH_WECHAT_PUBLIC_BASE_URL);
  if (base.protocol !== "https:" || !process.env.WORKBENCH_WECHAT_PUBLIC_PORT) {
    throw new Error("外网工作台登录需要 HTTPS 地址和独立公网端口。");
  }
  const directory = join(dataDirectory, "wechat");
  const bound = account ?? validateAccount(JSON.parse(await readFile(join(directory, "account.json"), "utf8")));
  return openRemoteWorkspace({ file: join(directory, "remote-workspace.sqlite"), account: bound, origin: base.origin });
}
