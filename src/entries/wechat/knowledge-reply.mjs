import { answerKnowledge } from "../../knowledge/cited-answer.mjs";
import { noteReference } from "../../video-notes/note-reference.js";

function excerpt(text, limit = 120) {
  return String(text ?? "").replace(/\s+/gu, " ").trim().slice(0, limit);
}

function time(seconds) {
  const whole = Math.floor(seconds);
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
}

function observationLines(records, references) {
  const labels = { self_report: "自述", explanation: "解释", application: "实际应用" };
  return records.map(item => {
    const refs = item.refs.length ? references(item.refs) : "";
    if (item.practice) {
      const date = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short" });
      const origin = item.practice.channel === "wechat" ? "微信" : "网页";
      const quote = item.text.length <= 240 ? item.text : item.text.slice(0, 240) + "…（全文见我的目标）";
      return [date.format(new Date(item.observed_at)), origin, "实际应用", excerpt(item.practice.stage_title, 60),
        excerpt(item.topic, 60)].join(" · ") + "\n" + quote + (refs ? "（" + refs + "）" : "");
    }
    const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date(item.observed_at));
    return `${date} · ${labels[item.kind]} · ${excerpt(item.topic, 60)}\n${excerpt(item.text)}${refs ? "（" + refs + "）" : ""}`;
  });
}

export async function knowledgeReply({ searchKnowledge, query, question, urlFor, sourceFor, answerRequested, rememberAnswer, signal, generate }) {
  const draft = answerRequested && await answerKnowledge({ searchKnowledge, query, question, signal, generate });
  const result = draft ? Object.fromEntries(Object.entries(draft.matches).map(([key, rows]) => [key, rows.slice(0, 2)]))
    : await searchKnowledge(query, { limit: 2 });
  const { clips, points, questions, feedback, observations = [] } = result;
  const sources = new Map();
  function cite({ task_id, start, end }) {
    const ref = { task_id, start, end };
    const external = task_id.startsWith("ext-");
    const key = external ? task_id : noteReference(ref);
    if (!sources.has(key)) sources.set(key, { ref, number: sources.size + 1 });
    if (external) return `[${sources.get(key).number}] 字符 ${start}–${end}`;
    return `[${sources.get(key).number}] ${time(start)}–${time(end)}`;
  }
  function references(refs) {
    if (!refs.length) return "出处待核实";
    const links = refs.slice(0, 2).map(cite).join("、");
    return refs.length > 2 ? `${links}（共 ${refs.length} 处，展示前两处）` : links;
  }
  let sections;
  if (draft && draft.refs.length) {
    const single = draft.claims.length === 1;
    const saved = { answer: single ? draft.claims[0].text : draft.answer, refs: draft.refs, related: draft.related };
    let answer = saved;
    let warning;
    if (rememberAnswer) {
      try { answer = await rememberAnswer(saved) ?? saved; }
      catch { warning = "这次问答未能存入知识库。"; }
    }
    sections = [draft.mode === "synthesis" ? "根据本地资料归纳" : "本地资料摘录"];
    if (answer.answer === saved.answer && JSON.stringify(answer.refs) === JSON.stringify(saved.refs)) {
      for (const claim of draft.claims) sections.push(claim.text, references(claim.refs));
    } else if (/\[\d+\]/u.test(answer.answer)) {
      sections.push(answer.answer.replace(/\[(\d+)\]/gu, (label, i) => answer.refs[i - 1] ? "（" + cite(answer.refs[i - 1]) + "）" : label));
    } else sections.push(answer.answer, references(answer.refs));
    if (draft.warning) sections.push(draft.warning);
    if (warning) sections.push(warning);
  } else {
    sections = [
      ["原作片段", clips.map(clip => `${cite(clip)} 《${excerpt(clip.title, 60)}》 ${excerpt(clip.text)}`)],
      ["知识点", points.map(point => `${excerpt(point.text)}（${references(point.refs)}）`)],
      ["之前的问答", questions.map(item => `${excerpt(item.question, 80)}\n${excerpt(item.answer)}（${references(item.refs)}）`)],
      ["首次作答", feedback.map(item => `${excerpt(item.topic, 60)} · ${item.correct ? "答对" : "答错"}\n${cite({ task_id: item.task_id, ...item.evidence })} ${excerpt(item.evidence.quote)}`)],
      ["掌握记录", observationLines(observations, references)],
    ].filter(([, lines]) => lines.length).map(([heading, lines]) => [heading, ...lines].join("\n"));
    if (answerRequested && sections.length) sections.unshift("目前找到以下相关记录，尚无足够的原始出处直接回答。");
  }
  if (!sections.length) return `知识库中还没有找到与「${query}」匹配的资料。`;
  const links = await Promise.all([...sources.values()].map(async ({ ref, number }) => {
    const id = ref.task_id;
    if (id.startsWith("ext-")) {
      let title = clips.find(item => item.task_id === id)?.title;
      try { title ??= sourceFor?.(id)?.title; } catch { /* The source may have been removed since lookup. */ }
      return "[" + number + "] 本地资料 " + (title ? "《" + excerpt(title, 80) + "》" : id);
    }
    let link;
    try { link = await urlFor?.(id); } catch { /* Keep the task reference if the reading link is unavailable. */ }
    return `[${number}] ${link ? noteReference(ref, link) : "笔记 " + id}`;
  }));
  if (links.length) sections.push(links.join("\n"));
  return sections.join("\n\n");
}
