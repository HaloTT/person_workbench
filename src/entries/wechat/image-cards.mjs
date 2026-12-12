import { createHash } from "node:crypto";
import { launchLocalChromium } from "../../submissions/local-chromium.mjs";

// Keep the longest image legible in the mobile image viewer.
const maxCards = 16;
const triggerTime = new Intl.DateTimeFormat("sv-SE", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Shanghai",
});
const htmlText = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export async function renderWechatImageCards(cards, signal) {
  signal.throwIfAborted();
  const browser = await launchLocalChromium();
  const close = () => browser.close().catch(() => {});
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const page = await browser.newPage({ javaScriptEnabled: false, deviceScaleFactor: 2, viewport: { width: 640, height: 800 } });
    await page.route("**/*", route => route.abort());
    const sections = cards.map(({ title, detail, triggeredAt, image }) => `
      <section>
        <header>
          <time>触发时间 ${triggerTime.format(triggeredAt)}（北京时间）</time>
          <h1>${htmlText(title)}</h1>
          <p>${htmlText(detail)}</p>
        </header>
        <img alt="" src="data:image/png;base64,${Buffer.from(image).toString("base64")}">
      </section>`).join("");
    await page.setContent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
      * { box-sizing: border-box }
      body { margin: 0; background: #fff; color: #202c35; font: 20px/1.4 "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif }
      section + section { border-top: 12px solid #e8eeef }
      header { padding: 24px 32px 14px; background: #f2f6f6; overflow-wrap: anywhere }
      time { display: block; color: #46565e; font-size: 17px; font-variant-numeric: tabular-nums }
      h1 { margin: 6px 0; font-size: 29px }
      p { margin: 0 }
      img { display: block; width: 100%; height: auto }
    </style><main>${sections}</main>`, { timeout: 10_000 });
    await page.locator("img").evaluateAll(images => Promise.all(images.map(image => image.decode())));
    return await page.locator("main").screenshot({ timeout: 10_000 });
  } finally {
    signal.removeEventListener("abort", close);
    await close();
  }
}

export function createWechatImageCardDelivery({ db, account, transport, transaction, getMeta, setMeta, delivery, render }) {
  const selectCards = db.prepare(`SELECT id, image, image_card, expires_at, attempts FROM outbox
    WHERE image_card_group=? AND image_card_batch IS ? AND state='pending_image' AND next_try<=? AND expires_at>?
    ORDER BY rowid LIMIT ?`);
  const assignBatch = db.prepare("UPDATE outbox SET image_card_batch=? WHERE id=?");
  const markSent = db.prepare("UPDATE outbox SET state='sent',image=NULL,image_card=NULL,image_card_batch=NULL WHERE id=?");
  const retry = db.prepare("UPDATE outbox SET attempts=?,next_try=? WHERE id=?");
  const resume = db.prepare(`UPDATE outbox SET attempts=0,next_try=0 WHERE image_card_group=? AND state='pending_image'`);

  return async function deliverImageCards(row, signal) {
    const now = Date.now();
    const group = row.image_card_group;
    const cards = selectCards.all(group, row.image_card_batch, now, now, maxCards);
    if (!cards.length) return true;
    const expiresAt = Math.min(...cards.map(card => card.expires_at));
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return true;
    const deadline = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
    const deliverySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const clientId = row.image_card_batch ?? createHash("sha256")
      .update(JSON.stringify([account.bot, account.owner, "image-cards", cards.map(card => card.id)]))
      .digest("hex").slice(0, 32);
    let attempted = false;
    let contextTicket;
    try {
      const image = await render(cards.map(card => ({ ...JSON.parse(card.image_card), image: card.image }))
        .sort((first, second) => first.triggeredAt - second.triggeredAt), deliverySignal);
      deliverySignal.throwIfAborted();
      if (Date.now() >= expiresAt) return true;
      if (!row.image_card_batch) transaction(() => {
        for (const card of cards) assignBatch.run(clientId, card.id);
      });
      attempted = true;
      contextTicket = getMeta("context_ticket");
      await transport.sendImage({ bytes: image, context: getMeta("context"), clientId, signal: deliverySignal });
      transaction(() => {
        for (const card of cards) {
          markSent.run(card.id);
          delivery(card.id, "confirmed", "card");
        }
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (deadline.aborted) return true;
      const attempts = Math.max(...cards.map(card => card.attempts)) + 1;
      const rejected = attempted && error.apiCode !== undefined;
      transaction(() => {
        // An explicit first rejection leaves the cards free to join the next group.
        // An unconfirmed batch keeps its client ID even if individual cards expire.
        if (rejected && !row.image_card_batch) {
          for (const card of cards) assignBatch.run(null, card.id);
        }
        if (rejected || (attempted && attempts >= 3)) {
          for (const card of cards) delivery(card.id, "paused", "card", error);
          if (getMeta("context_ticket") === contextTicket) setMeta("image-cards:" + group, contextTicket);
          else {
            resume.run(group);
            for (const card of cards) delivery(card.id, "resumed");
          }
          return;
        }
        const next = Date.now() + 5000 * 2 ** Math.min(attempts, 3);
        for (const card of cards) {
          retry.run(attempts, next, card.id);
          delivery(card.id, "retry", attempted ? "card" : "render", error);
        }
      });
      const code = Number.isSafeInteger(error.apiCode) ? `，微信返回码 ${error.apiCode}` : "";
      console.warn(rejected || (attempted && attempts >= 3)
        ? `插件合发图片未获微信确认${code}，等待本人新会话。`
        : "插件合发图片未获确认，稍后重试。");
    }
    return true;
  };
}
