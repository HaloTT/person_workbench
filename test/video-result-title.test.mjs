import assert from "node:assert/strict";
import { test } from "node:test";
import { compactVideoResultTitle } from "../src/entries/wechat/video-result-title.mjs";

test("WeChat titles recognize a named interview guest and retain the topic of a broader discussion", () => {
  assert.equal(compactVideoResultTitle({
    title: "林克Clean对话孙宇晨：AI进入平台期，下一阶段的硬仗是什么",
    sourceTitle: "孙哥最新采访来了！ #AI #孙宇晨",
    platform: "douyin",
  }), "孙宇晨采访");
  assert.equal(compactVideoResultTitle({
    title: "早间专访欧阳明：学习方法",
    platform: "douyin",
  }), "欧阳明采访");
  assert.equal(compactVideoResultTitle({
    title: "圆桌对话人工智能：展望未来",
    sourceTitle: "科技大会最新采访",
  }), "圆桌对话人工智能：展望未来");
  assert.equal(compactVideoResultTitle({
    title: "对话王老师：课堂练习",
    sourceTitle: "师生课堂暖场",
  }), "对话王老师：课堂练习");
});

test("WeChat titles prefer the archived title and strip share text without removing the episode number", () => {
  assert.equal(compactVideoResultTitle({
    title: " 课堂\r\n示例｜镜头衔接 #练习#剪辑AI",
    sourceTitle: "来源标题",
  }), "课堂 示例｜镜头衔接");
  assert.equal(compactVideoResultTitle({
    title: " #话题 https://example.test/anything",
    sourceTitle: "构图\u202e练习#42 https://example.test/anything 复制链接，直接观看",
  }), "构图练习#42");
  assert.equal(compactVideoResultTitle({ sourceTitle: "剪辑练习.mp4", platform: "upload" }), "剪辑练习");
  assert.equal(compactVideoResultTitle({ title: "#录屏", platform: "upload" }), "录播");
  assert.equal(compactVideoResultTitle({ platform: "douyin" }), "抖音视频");
});

test("WeChat titles count visible clusters and truncate long generic headings", () => {
  const family = "👩‍👩‍👧‍👦";
  assert.equal(compactVideoResultTitle({ title: "剪辑", sourceTitle: family.repeat(20) }), "剪辑");
  assert.equal(compactVideoResultTitle({ title: family.repeat(16) }), family.repeat(13) + "…");
  assert.equal(compactVideoResultTitle({
    title: "课堂示例｜镜头衔接的三个方法",
  }), "课堂示例｜镜头衔接的三个方法");
});
