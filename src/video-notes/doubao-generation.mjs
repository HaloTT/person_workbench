import { z } from "zod";

const chatEndpoint = "https://ark.cn-beijing.volces.com/api/v3/chat/completions";

export function doubaoSettings() {
  const apiKey = process.env.ARK_API_KEY?.trim();
  const model = process.env.WORKBENCH_DOUBAO_MODEL?.trim();
  return apiKey && model ? { apiKey, model } : null;
}

export async function generateWithDoubao(prompt, schema, { apiKey, model }, signal) {
  const output = z.fromJSONSchema(schema);
  const response = await fetch(chatEndpoint, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      service_tier: "fast",
      messages: [
        { role: "system", content: "仅根据用户消息提供的材料完成任务。严格按以下结构返回一个 JSON 对象。" + JSON.stringify(schema) },
        { role: "user", content: prompt }
      ],
      response_format: { type: "json_object" },
      thinking: { type: "disabled" }
    }),
    signal
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`豆包请求失败（HTTP ${response.status}）。`);
  }
  const choice = (await response.json())?.choices?.[0];
  if (choice?.finish_reason !== "stop" || typeof choice.message?.content !== "string") {
    throw new Error("豆包未返回完整答复。");
  }
  const result = output.safeParse(JSON.parse(choice.message.content));
  if (!result.success) throw new Error("豆包答复的结构不符合任务要求。");
  return result.data;
}
