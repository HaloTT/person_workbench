// The temporary draft follows the existing conversation window. A saved receipt
// only needs the original message key and Markdown revision for a later undo.
export function createAnswerReceipts(db, account, workbench) {
  db.exec(`CREATE TABLE IF NOT EXISTS answer_receipts (
    ticket INTEGER PRIMARY KEY, draft TEXT, revision TEXT
  );
  CREATE TRIGGER IF NOT EXISTS prune_answer_drafts AFTER DELETE ON conversation_activity
    WHEN OLD.type='incoming' BEGIN
    DELETE FROM answer_receipts WHERE ticket=OLD.ticket AND revision IS NULL;
  END;`);
  const lookup = db.prepare(`SELECT r.draft,r.revision,i.message_key,a.detail AS question
    FROM answer_receipts r JOIN inbox i ON i.ticket=r.ticket
    LEFT JOIN conversation_activity a ON a.ticket=r.ticket AND a.type='incoming'
    WHERE r.ticket=?`);
  const messageId = row => JSON.stringify([account.bot, account.owner, row.message_key]);
  const unavailable = "未找到这条可保存的问答。请核对编号，或重新询问有原片出处的问题。";

  function save(ticket) {
    const row = lookup.get(ticket);
    if (!row) return unavailable;
    if (row.revision) return `问答 #${ticket} 已有保存记录，未重复写入。回复「撤销保存 #${ticket}」可撤销。`;
    if (!row.draft || !row.question) return unavailable;
    try {
      const result = workbench.rememberKnowledgeAnswer({ ...JSON.parse(row.draft), question: row.question, messageId: messageId(row) });
      db.prepare("UPDATE answer_receipts SET revision=?, draft=NULL WHERE ticket=?").run(result.revision, ticket);
      return `问答 #${ticket} 已保存到 Wiki。回复「撤销保存 #${ticket}」可撤销。`;
    } catch {
      return `问答 #${ticket} 未能保存，请核对出处和 Wiki 后回复「保存问答 #${ticket}」重试。`;
    }
  }

  function undo(ticket) {
    const row = lookup.get(ticket);
    if (!row?.revision) return `问答 #${ticket} 暂无可撤销的保存记录。`;
    try {
      workbench.forgetKnowledgeAnswer({ messageId: messageId(row), revision: row.revision });
      db.prepare("DELETE FROM answer_receipts WHERE ticket=?").run(ticket);
      return `已撤销问答 #${ticket} 的 Wiki 保存，原笔记和会话记录保持不变。`;
    } catch {
      return `问答 #${ticket} 未能撤销。请核对 Wiki 文件是否已修改或正在使用。`;
    }
  }

  function offer(ticket, draft, autoSave) {
    db.prepare(`INSERT OR IGNORE INTO answer_receipts(ticket,draft)
      SELECT ticket,? FROM conversation_activity WHERE ticket=? AND type='incoming'`).run(JSON.stringify(draft), ticket);
    if (!lookup.get(ticket)) return unavailable;
    return autoSave ? save(ticket) : `未自动存入 Wiki。回复「保存问答 #${ticket}」可单次保存。`;
  }
  return { offer, save, undo };
}
