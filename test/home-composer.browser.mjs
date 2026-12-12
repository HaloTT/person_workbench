// node --test test/home-composer.browser.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { createLibrary } from "../src/knowledge/library.mjs";

async function demo(t) {
  const store = openStore(":memory:");
  const dataDirectory = await mkdtemp(join(tmpdir(), "composer-"));
  const wiki = createKnowledgeWiki({ store, dataDirectory });
  const library = createLibrary({ store, wiki });
  const titles = ["访谈准备与问题设计", "镜头衔接的三个技巧", "如何让采访声音更清晰", "剪辑节奏与叙事结构", "剪辑练习 · 从素材到开场"];
  for (const [i, title] of titles.entries()) {
    const source = { title, id: String(i), url: "https://example.test/post/" + i, platform: i % 2 ? "bilibili" : "douyin" };
    const {id} = store.registerSource(source.url, source);
    store.markTranscriptReady(id, store.claimTranscription(id), [{start:0, end:3, text:title}]);
    store.saveNote(id, {title, source, highlights:[], summary:"示例内容"});
  }
  const workbench = createWorkbench({ store, dataDirectory, library, extractShareUrl: text => text,
    enableDiscovery:true, resolveSource: async () => null, summarize: async () => {}, transcribe: async () => [] });
  const pluginWorkspaces = [{
    id:"finance", title:"金融", path:"/plugins/finance", pages:[{ id:"latest", title:"今日复盘", render:()=>"<h1>合成复盘</h1>" }],
    widgets:[{id:"updates", title:"金融动态", page:"latest", load:()=>({items:[
      { title:"市场复盘", detail:"今日重点与板块变化" },
      { title:"盘中提醒", detail:"查看关注的动态" },
      { title:"早报回顾", detail:"本周最新一期" },
    ]})}],
  }];
  const server = createWebServer({ workbench, dataDirectory, pluginWorkspaces });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const browser = await launchLocalChromium();
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await rm(dataDirectory, {recursive:true,force:true});
  });
  return { browser, origin:"http://127.0.0.1:" + server.address().port, store };
}

test("编辑首页、网格、插件与跨端独立排版", {timeout: 80000}, async t => {
  const { browser, origin, store } = await demo(t);
  const errors = [];
  const saved = () => store.homeLayouts.read().layout;
  async function open(width) {
    const phone = width === 360;
    const page = await browser.newPage({ viewport:{width,height:820}, reducedMotion:"reduce",
      locale:"zh-CN", hasTouch:phone, isMobile:phone });
    page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
    page.setDefaultTimeout(4500);
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const item = selector => page.locator(selector);
    const press = async control => phone ? control.tap() : control.click();
    const click = name => press(page.getByRole("button",{name,exact:true}));
    const save = async () => {
      const response = page.waitForResponse(res => res.url() === origin + "/api/home" && res.request().method() === "POST");
      await click("保存首页");
      const result = await response;
      assert.equal(result.status(),200,await result.text());
      await item(".hc-editing").waitFor({state:"detached"});
    };
    const fits = async () => {
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
      assert.deepEqual(await item(".hc-box").evaluateAll(nodes => nodes.filter(n=>n.scrollWidth > n.clientWidth + 1).map(n=>n.dataset.kind)),[]);
    };
    const capture = async tag => {
      if (process.env.WB_HOME_CAPTURE) await page.screenshot({path:join(process.env.WB_HOME_CAPTURE,tag+"-"+width+".png")});
    };
    await page.goto(origin);
    return {page,item,click,press,save,fits,capture};
  }

  for (const width of [1280,360]) {
    const {page,item,click,press,save,fits,capture} = await open(width);
    try {
      await item('[data-kind=notes] .hc-row').first().waitFor();
      await item('[data-kind=plugin] .hc-row').first().waitFor();
      await fits();
      await capture("daily");
      await page.evaluate(() => document.documentElement.dataset.wbTheme = "dark");
      await capture("dark");
      await page.evaluate(() => document.documentElement.dataset.wbTheme = "light");
      await click("上传视频");
      await item("#choose-file").waitFor();
      await click("关闭快捷操作");
      await click("编辑首页");
      await fits();
      await capture("edit");
      if (width === 1280) {
        const quick = item("[data-kind=quick]");
        const resize = await quick.locator(".hc-resize").boundingBox();
        const previous = await quick.boundingBox();
        await page.mouse.move(resize.x + 10, resize.y + 10);
        await page.mouse.down();
        await page.mouse.move(resize.x - 230, resize.y + 10, {steps:8});
        await page.mouse.up();
        assert.ok((await quick.boundingBox()).width < previous.width);
        await click("撤销");
        const grip = await quick.locator(".hc-grip").boundingBox();
        await page.mouse.move(grip.x + 10, grip.y + 10);
        await page.mouse.down();
        await page.mouse.move(grip.x + 10, grip.y + 235,{steps:8});
        await page.mouse.up();
        assert.ok((await quick.boundingBox()).y > previous.y);
        await click("撤销");
      }
      await click("添加组件");
      await page.getByPlaceholder("搜索组件或插件").fill("笔记");
      await press(item(".hc-choice:visible").first());
      const notes = item("[data-kind=notes]");
      const added = notes.last();
      await press(added.locator(".hc-config"));
      await page.getByLabel("显示标题").fill("剪辑专题");
      await page.getByLabel("标题、摘要或标签关键词").fill("剪辑");
      await page.getByLabel("最多显示条数").fill("1");
      await click("完成");
      await save();
      await page.reload();
      await item('section[aria-label="剪辑专题"] .hc-row').first().waitFor();
      assert.equal(await notes.count(), 2);
      assert.equal(await added.locator(".hc-row").count(), 1);
      assert.match(await added.textContent(),/剪辑/);
      await click("编辑首页");
      if (width === 360) {
        await click("设置剪辑专题");
        await click("仅在手机隐藏");
        await save();
        assert.equal(await notes.count(),1);
        const desktop = await open(1280);
        await desktop.item('[aria-label="剪辑专题"]').waitFor();
        await desktop.page.close();
        await click("编辑首页");
        await click("显示 · 剪辑专题");
      }
      await click("设置剪辑专题");
      await click("移除组件");
      await save();
      assert.equal(saved().pages[0].items.filter(i => i.type === "notes").length,1);
      await fits();
      await page.close();
    } catch (error) {
      await capture("failure");
      console.error(await item("#home-composer").innerText(), errors);
      throw error;
    }
  }
  const {page,click,item,save} = await open(1280);
  await click("日常");
  await click("新建首页");
  await page.getByLabel("首页名称").fill("留白");
  await page.getByLabel("设为默认首页").check();
  await click("创建");
  await save();
  await page.reload();
  await item(".hc-empty").waitFor();
  assert.equal(await item(".hc-box").count(),0);
  await click("恢复默认布局");
  await click("确认");
  await save();
  assert.equal(saved().pages.length,2);
  await click("留白");
  await click("管理当前首页");
  await click("复制首页");
  await click("创建");
  await save();
  assert.equal(saved().pages.length,3);
  assert.notEqual(saved().pages[1].items[0].id, saved().pages[2].items[0].id);
  await page.close();
  assert.deepEqual(errors, []);
});
