const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
const titleLimit = 14;
const commonSurnames = "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦许何吕张孔曹严华金魏陶姜谢邹苏潘葛范彭鲁韦马" +
  "苗方任袁柳史唐薛雷贺倪汤罗毕郝安傅齐康伍余顾孟黄叶夏钟汪姚高林郭程陆萧卢胡邓徐刘梁宋";
const surname = "(?:欧阳|司马|上官|诸葛|司徒|尉迟|[" + commonSurnames + "])";
const interviewGuest = new RegExp(
  String.raw`(?:专访|采访|对话)\s*(${surname}[\p{Script=Han}]{1,2})(?=\s*(?:[:：｜|]|$))`, "u",
);

function cleanTitle(value, platform) {
  if (typeof value !== "string") return "";
  const title = value
    .replace(/[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .replace(/https?:\/\/[^\s<>"'，。！？；：、（）【】《》“”‘’]+/giu, " ")
    .replace(/(?:复制(?:此|这|该)?链接|打开抖音(?:搜索|查看|看看)).*$/u, "")
    .replace(/[#＃][\p{L}\p{Extended_Pictographic}_][\p{L}\p{N}\p{M}\p{Extended_Pictographic}_\u200d-]*/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[\s:：,，!！。|｜-]+|[\s:：,，。|｜-]+$/gu, "");
  return platform === "upload" ? title.replace(/\.(?:mp4|m4v|mov|mkv|webm|avi|3gp)$/iu, "") : title;
}

export function compactVideoResultTitle({ title, sourceTitle, platform }) {
  const source = cleanTitle(sourceTitle, platform);
  const heading = cleanTitle(title, platform) || source;
  if (!heading) return platform === "upload" ? "录播" : "抖音视频";

  const guest = /采访|专访/u.test(heading + " " + source) && interviewGuest.exec(heading)?.[1];
  if (guest) return guest + "采访";

  const units = Array.from(graphemes.segment(heading), ({ segment }) => segment);
  if (units.length <= titleLimit) return heading;
  return units.slice(0, titleLimit - 1).join("").trimEnd().replace(/[，。；：、,:;｜|]+$/u, "") + "…";
}
