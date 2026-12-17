"use strict";
// Optional browser regression. Only the loopback demo and a local HTML file
// are allowed. Never run the order test against a real, metered project.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const catalog = require("../config/accounts.local.json");
const expected = catalog.models.map(m => m.model_id).filter(id => id !== "chy-mock");
const families = {"OpenAI":"gpt","Anthropic":"claude","DeepSeek":"deepseek","通义千问":"qwen","MiniMax":"minimax","xAI":"grok"};

async function check(browser, preview) {
  const page = await browser.newPage({viewport: {width: 1280, height: 850}});
  const origin = "http://127.0.0.1:8787";
  const url = preview ? pathToFileURL(path.resolve(preview)).href : origin + "/#chat";
  const errors = [], requests = [], blocked = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const r = route.request(), u = new URL(r.url());
    const ok = preview ? u.href.split("#")[0] === url : u.origin === origin;
    if (!ok) {
      blocked.push(u.protocol + "//" + u.host);
      return route.abort();
    }
    if (u.pathname === "/v1/chat/completions") requests.push(r.postDataJSON());
    return route.continue();
  });
  page.setDefaultTimeout(10000);
  const click = selector => page.locator(selector).click();
  const send = async (text, n) => {
    await page.fill("#chatPrompt", text);
    await page.press("#chatPrompt", "Enter");
    await page.waitForFunction(n => {
      const rows = document.querySelectorAll(".response-foot [data-chat=usage]");
      return rows.length === n && rows[n-1].innerText.includes("tokens");
    }, n);
  };
  await page.goto(url);
  await page.waitForSelector("#chatPrompt");
  const mode = preview ? "offline" : "mock";
  assert.equal(await page.evaluate(() => state.mode), mode);
  if (!preview) {
    assert.equal(await page.evaluate(() => state.balance.project_id),
                 "10000000-0000-4000-8000-000000000003");
  }
  const wallet = () => page.evaluate(() => state.balance.available_micro);
  const initial = await wallet();
  await click("#chooseModel");
  const ids = await page.locator(".model-menu [data-model]").evaluateAll(bs => bs.map(b=>b.dataset.model));
  assert.deepEqual([...ids].sort(), [...expected].sort());
  const shortcuts = await page.locator(".quick-options [data-model]").evaluateAll(bs => bs.map(b=>b.dataset.model));
  for (const prefix of Object.values(families)) {
    assert(shortcuts.some(id => id.startsWith(prefix)), "missing shortcut for " + prefix);
  }
  for (const [term,prefix] of Object.entries(families)) {
    await page.fill(".model-search input",term);
    const results = await page.locator(".model-options [data-model]:visible").evaluateAll(bs => bs.map(b=>b.dataset.model));
    assert.deepEqual(results.sort(),expected.filter(id => id.startsWith(prefix)).sort());
  }
  await page.fill(".model-search input","");
  await page.keyboard.press("Escape");
  for (const [i,id] of ids.entries()) {
    await click("#chooseModel");
    await click('.model-menu [data-model="' + id + '"]');
    await send(i === 0 ? "用简单的话解释大语言模型" : i%2 ? "再简短一点" : "换个说法", i+1);
    assert.match(await page.locator(".chat-turn:last-child .response-body").innerText(), /模型|接龙|上下文/);
    if (!preview) {
      assert.equal(requests[i].model, id);
      assert.equal(requests[i].stream, true);
      assert.equal(requests[i].messages.length, 2*i+1);
    }
  }
  await page.waitForFunction(({initial, count}) => state.history.length === count && state.history.every(r=>r.amount>0)
    && initial-state.balance.available_micro === state.history.reduce((s,r)=>s+r.amount,0), {initial,count:ids.length});
  const delta = initial - await wallet();
  await page.reload();
  await page.waitForSelector(".chat-turn");
  assert.equal(await page.locator(".chat-turn").count(), ids.length);
  await click("[data-chat=context]");
  await click('[data-scope="1"]');
  await send("上一个问题是什么", ids.length+1);
  if (!preview) assert.equal(requests.at(-1).messages.length, 1);
  await click("[data-chat=temporary]");
  await send("临时测试消息14", 1);
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("临时测试消息14")), false);
  const lastId = await page.evaluate(() => state.history[0].id);
  await page.reload();
  await page.waitForSelector("#chatPrompt");
  assert.equal(await page.locator(".thread-item").count(), 1);
  assert.equal(await page.locator(".chat-turn").count(), 0);
  if (!preview) {
    await click(".chat-profile");
    await page.waitForSelector(".metrics");
    assert((await page.locator("#root").innerText()).includes(lastId));
    await click('[data-page="verify"]');
    await click(".verify-picker summary");
    assert.equal(await page.locator(".verify-menu input:checked").count(), ids.length);
    await click(".back-chat");
  }
  await click(".chat-links a[href='#models']");
  for (const [name,prefix] of Object.entries(families)) {
    await click('[data-filter="' + name + '"]');
    const cards = await page.locator(".card [data-converse]").evaluateAll(bs=>bs.map(b=>b.dataset.converse));
    assert.deepEqual(cards.sort(),ids.filter(id=>id.startsWith(prefix)).sort());
    assert.equal(await page.locator(".card .logo svg title").count(),cards.length);
  }
  await click('[data-filter="全部模型"]');
  await click('[data-converse="claude-haiku-5-5"]');
  assert.match(await page.locator("#chooseModel").innerText(), /Haiku/);
  await page.setViewportSize({width:390,height:844});
  await click("#chooseModel");
  await page.fill(".model-search input","grok");
  await page.press(".model-search input","Enter");
  assert.match(await page.locator("#chooseModel").innerText(), /Grok/);
  await click("#chooseModel");
  await click('.model-menu [data-model="gpt-6.3-astra"]');
  assert.match(await page.locator("#chooseModel").innerText(), /6.3/);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (preview) {
    await click('[data-example-index="1"]');
    await click("#chatSend");
    await click("#chatSend.stop");
    await page.waitForSelector(".turn-error");
    assert.equal(await wallet(), 100000000);
    assert.equal(requests.length, 0);
  }
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({mode, models:ids.length, providers:Object.keys(families).length, all_turns_micro:delta, ok:true}));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHY_TEST_CHROME || undefined});
  try {
    // With a file argument the entire run is offline, including settlement.
    await check(browser, process.argv[2]);
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
