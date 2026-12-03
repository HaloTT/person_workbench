import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadReadingLinkSecret } from "./reading-links.mjs";
import { validateAccount } from "./wechat/ilink.mjs";

const codeLifetime = 10 * 60_000;
const linkLifetime = 24 * 60 * 60_000;
const sessionLifetime = 30 * 24 * 60 * 60_000;
const compactTicketPattern = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const reusableTicketPattern = /^([1-9]\d{0,14})\.([a-f0-9]{32})\.([a-f0-9]{64})$/;
const permanentTicketPattern = /^[A-Za-z0-9_-]{43}$/;
const permanentCodePattern = /^\d{6}$/;
const cookieName = "__Host-workbench-session";
const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function cookie(value, maxAge) {
  return `${cookieName}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

function sessionToken(req) {
  const match = new RegExp(`(?:^|;\\s*)${cookieName}=([a-f0-9]{64})(?:;|$)`).exec(req.headers.cookie ?? "");
  return match?.[1];
}

export function openRemoteWorkspace({ file, account, origin, signInKey, now = Date.now }) {
  const scope = digest(account.bot, account.owner, origin);
  const signLegacyTicket = ({ salt, digest: codeDigest, expires }) => createHmac("sha256", signInKey)
    .update(JSON.stringify(["workspace-sign-in-v1", scope, salt, codeDigest, expires])).digest("hex");
  const signReusableTicket = (expires, nonce) => createHmac("sha256", signInKey)
    .update(JSON.stringify(["workspace-sign-in-v2", scope, expires, nonce])).digest("hex");
  const compactTicketDigest = ticket => createHmac("sha256", signInKey)
    .update(JSON.stringify(["workspace-sign-in-v3", scope, ticket])).digest("hex");
  const permanentDigest = (ticket, code) => createHmac("sha256", signInKey)
    .update(JSON.stringify(["workspace-permanent-sign-in", scope, ticket, code])).digest("hex");
  const sameSignature = (actual, expected) => timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS sign_in_codes (
      scope TEXT PRIMARY KEY, salt TEXT NOT NULL, digest TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sign_in_links (
      digest TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sign_in_links_expiry ON sign_in_links(expires);
    CREATE TABLE IF NOT EXISTS permanent_sign_in (
      scope TEXT PRIMARY KEY, ticket_digest TEXT NOT NULL, code_digest TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS browser_sessions (
      digest TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, frame_digest TEXT NOT NULL UNIQUE
    );`);
  const pending = db.prepare("SELECT salt,digest,expires,attempts FROM sign_in_codes WHERE scope=?");
  const saveCode = db.prepare("INSERT OR REPLACE INTO sign_in_codes(scope,salt,digest,expires,attempts) VALUES(?,?,?,?,0)");
  const saveLink = db.prepare("INSERT INTO sign_in_links(digest,scope,expires) VALUES(?,?,?)");
  const checkLink = db.prepare("SELECT 1 FROM sign_in_links WHERE digest=? AND scope=? AND expires>?");
  const pruneLinks = db.prepare("DELETE FROM sign_in_links WHERE expires<=?");
  const savePermanent = db.prepare("INSERT OR REPLACE INTO permanent_sign_in(scope,ticket_digest,code_digest) VALUES(?,?,?)");
  const checkPermanent = db.prepare("SELECT code_digest,attempts,locked_until FROM permanent_sign_in WHERE scope=? AND ticket_digest=?");
  const updatePermanent = db.prepare("UPDATE permanent_sign_in SET attempts=?,locked_until=? WHERE scope=? AND ticket_digest=?");
  const discardPermanent = db.prepare("DELETE FROM permanent_sign_in WHERE scope=?");
  const discard = db.prepare("DELETE FROM sign_in_codes WHERE scope=?");
  const failedAttempt = db.prepare("UPDATE sign_in_codes SET attempts=attempts+1 WHERE scope=?");
  const grant = db.prepare("INSERT INTO browser_sessions(digest,scope,expires,frame_digest) VALUES(?,?,?,?)");
  const check = db.prepare("SELECT expires FROM browser_sessions WHERE digest=? AND scope=? AND expires>?");
  const checkFrame = db.prepare("SELECT 1 FROM browser_sessions WHERE frame_digest=? AND scope=? AND expires>?");
  const revoke = db.prepare("DELETE FROM browser_sessions WHERE digest=? AND scope=?");
  const prune = db.prepare("DELETE FROM browser_sessions WHERE expires<=?");

  function issueSignIn() {
    const time = now();
    const code = String(randomInt(100_000_000)).padStart(8, "0");
    const salt = randomBytes(16).toString("hex");
    const ticket = randomBytes(16).toString("base64url");
    const url = new URL("/session/open", origin);
    url.hash = "login=" + ticket;
    db.exec("BEGIN IMMEDIATE");
    try {
      pruneLinks.run(time);
      saveLink.run(compactTicketDigest(ticket), scope, time + linkLifetime);
      saveCode.run(scope, salt, digest(scope, salt, code), time + codeLifetime);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { code, url: url.href };
  }

  function createSession(time) {
    prune.run(time);
    const token = randomBytes(32).toString("hex");
    grant.run(digest(token), scope, time + sessionLifetime, digest(digest("plugin-frame", token)));
    return cookie(token, sessionLifetime / 1000);
  }

  function reuseOrCreateSession(req, time) {
    const token = req && sessionToken(req);
    const active = token && check.get(digest(token), scope, time);
    return active ? cookie(token, Math.ceil((active.expires - time) / 1000)) : createSession(time);
  }

  function issuePermanentSignIn(code) {
    if (typeof code !== "string" || !permanentCodePattern.test(code)) throw new Error("固定登录码需要六位数字。");
    const ticket = randomBytes(32).toString("base64url");
    savePermanent.run(scope, permanentDigest(ticket), permanentDigest(ticket, code));
    const url = new URL("/session/open", origin);
    url.hash = "permanent=" + ticket;
    return url.href;
  }

  function revokePermanentSignIn() { return Boolean(discardPermanent.run(scope).changes); }

  function redeemPermanentSignIn({ code, ticket }, req) {
    if (!permanentCodePattern.test(code ?? "") || !permanentTicketPattern.test(ticket ?? "")) return;
    const ticketDigest = permanentDigest(ticket);
    if (!checkPermanent.get(scope, ticketDigest)) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      const time = now();
      const record = checkPermanent.get(scope, ticketDigest);
      let session;
      if (record && record.locked_until <= time) {
        if (sameSignature(record.code_digest, permanentDigest(ticket, code))) {
          updatePermanent.run(0, 0, scope, ticketDigest);
          session = reuseOrCreateSession(req, time);
        } else {
          const attempts = (record.locked_until ? 0 : record.attempts) + 1;
          updatePermanent.run(attempts, attempts >= 7 ? time + codeLifetime : 0, scope, ticketDigest);
        }
      }
      db.exec("COMMIT");
      return session;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function redeemSignIn({ code, ticket }, req) {
    const withCode = /^\d{8}$/.test(code ?? "");
    const compact = compactTicketPattern.test(ticket ?? "");
    const reusable = reusableTicketPattern.exec(ticket ?? "");
    const legacy = /^[a-f0-9]{64}$/.test(ticket ?? "");
    if (withCode === Boolean(compact || reusable || legacy)) return;
    if (compact || reusable) {
      const time = now();
      if (compact) {
        if (!checkLink.get(compactTicketDigest(ticket), scope, time)) return;
      } else {
        const [, expires, nonce, signature] = reusable;
        if (Number(expires) <= time || !sameSignature(signature, signReusableTicket(expires, nonce))) return;
      }
      return reuseOrCreateSession(req, time);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const time = now();
      const record = pending.get(scope);
      let session;
      if (record) {
        if (record.expires <= time) {
          discard.run(scope);
        } else if (legacy ? sameSignature(ticket, signLegacyTicket(record)) :
          record.attempts < 7 && record.digest === digest(scope, record.salt, code)) {
          discard.run(scope);
          session = createSession(time);
        } else if (withCode && record.attempts < 7) {
          failedAttempt.run(scope);
        }
      }
      db.exec("COMMIT");
      return session;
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

  return {
    origin, issueSignIn, redeemSignIn, issuePermanentSignIn, redeemPermanentSignIn, revokePermanentSignIn,
    hasSession, logout, frameKey, canReadFrame, close: () => db.close(),
  };
}

export async function configureRemoteWorkspace(dataDirectory, account) {
  if (process.env.WORKBENCH_WECHAT_REMOTE_WORKSPACE !== "1") return;
  const base = new URL(process.env.WORKBENCH_WECHAT_PUBLIC_BASE_URL);
  if (base.protocol !== "https:" || !process.env.WORKBENCH_WECHAT_PUBLIC_PORT) {
    throw new Error("外网工作台登录需要 HTTPS 地址和独立公网端口。");
  }
  const directory = join(dataDirectory, "wechat");
  const bound = account ?? validateAccount(JSON.parse(await readFile(join(directory, "account.json"), "utf8")));
  const signInKey = Buffer.from(await loadReadingLinkSecret(dataDirectory), "hex");
  return openRemoteWorkspace({ file: join(directory, "remote-workspace.sqlite"), account: bound, origin: base.origin, signInKey });
}
