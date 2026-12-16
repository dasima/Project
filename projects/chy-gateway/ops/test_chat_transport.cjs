// node --test ops/test_chat_transport.cjs. No browser, credentials or network.
const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const {webcrypto} = require("node:crypto");
const vm = require("node:vm");

const source = name => readFileSync(resolve(__dirname, "../console", name), "utf8");
const app = source("app.js");
const parser = app.slice(app.indexOf("async function readStream("), app.indexOf("async function send("));
const transport = source("chat-transport.js");
const rid = "709d8434-eb22-4676-a7a6-b366676837ec";
const model = "gpt-6.3-astra";
const turns = [
  {role:"user", content:"帮我规划一个周末旅行"},
  {role:"assistant", content:"周末去杭州。", model:"deepseek-flash", requestId:"old"},
  {role:"user", content:"再简短一点"}
];
const tick = () => new Promise(resolve => setImmediate(resolve));
const response = data => new Response(data, {headers: {"X-Request-Id":rid, "Content-Type":"text/event-stream"}});
const chunk = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n';
const finish = 'data: [DONE]\n\n';

function sandbox(mode = "mock") {
  const calls = [];
  const state = {
    models:[{id:model, context_limit:32768, max_output_tokens:4096,
             input_per_million_micro:1500000, output_per_million_micro:3000000}],
    history:[], mode, balance:{available_micro:1000000, balance_micro:1000000}
  };
  const env = {
    state, calls, crypto:webcrypto, TextEncoder, TextDecoderStream, DOMException, performance,
    wait:async () => {}, refreshBalance:() => {},
    balance:async () => calls.push("wallet"), toast:() => {},
    request:async (path, opts) => { calls.push({path,opts}); return response(chunk + finish); },
    api:async path => {
      calls.push(path);
      return {request_id:rid, model, settlement_status:"settled", charged_micro:42,
              usage:{prompt_tokens:10, completion_tokens:2}};
    }
  };
  vm.runInNewContext(parser + "\n" + transport, env);
  return env;
}

test("forwards all turns under the chosen model and never forwards UI-only fields", async () => {
  const env = sandbox("live");
  let text = "", requestId, bill;
  const result = await env.chatCompletion({model, messages:turns, onText:s => text += s,
    onRequest:id => requestId = id, onBilling:row => bill = row});
  await tick();
  const {path, opts} = env.calls[0];
  assert.equal(path, "/v1/chat/completions");
  assert.equal(opts.method, "POST");
  assert.deepEqual(JSON.parse(opts.body), {model, messages:turns.map(({role,content}) => ({role,content})),
                                            max_tokens:2048, stream:true});
  assert.equal(requestId, rid);
  assert.equal(text, "你好");
  assert.equal(result.text, text);
  assert.equal(result.row, bill);
  assert.equal(bill.status, "settled");
  assert.equal(bill.amount, 42);
  assert.equal(env.state.history.length, 1);
  assert.equal(env.calls.at(-1), "wallet");
});

test("pending settlement does not block the next turn", async () => {
  const env = sandbox();
  let release;
  const deferred = new Promise(resolve => release = resolve);
  let counter = 0;
  env.api = async () => {
    if (++counter === 1) return {request_id:rid, model, settlement_status:"pending"};
    return deferred;
  };
  const result = await env.chatCompletion({model, messages:turns});
  assert.equal(result.row.status,"pending");
  release({request_id:rid, model, settlement_status:"settled", charged_micro:97});
  await tick();
  assert.equal(counter, 2);
  assert.equal(result.row.amount, 97);
});

test("partial stream and user stop both preserve trace and query settlement without a new POST", async () => {
  for (const stop of [true,false]) {
    const env = sandbox();
    const ac = new AbortController();
    let sent = 0, trace;
    env.request = async () => { sent++; return response(chunk); };
    await assert.rejects(env.chatCompletion({model, messages:turns, signal:ac.signal,
      onText:() => {if (stop) ac.abort();}, onRequest:id => trace = id}),
      e => stop ? e.name === "AbortError" : e.requestId === rid && e.message.includes("不会自动重发"));
    await tick();
    assert.equal(sent, 1);
    assert.equal(trace, rid);
    assert.equal(env.state.history[0].amount, 42);
  }
});

test("503 after dispatch recovers an existing order, while 429 does not create a record", async () => {
  for (const status of [503,429]) {
    const env = sandbox();
    env.request = async () => { throw Object.assign(new Error("服务暂不可用"), {status, requestId:rid}); };
    await assert.rejects(env.chatCompletion({model, messages:turns}), e => e.status === status);
    await tick();
    assert.equal(env.state.history.length, status === 503 ? 1 : 0);
  }
});

test("never sends missing models or silently drops context", async () => {
  const env = sandbox();
  await assert.rejects(env.chatCompletion({model:"unlisted", messages:turns}), /重新选择/);
  await assert.rejects(env.chatCompletion({model, messages:Array(129).fill(turns[0])}), /上下文/);
  env.state.models[0].context_limit = 128;
  await assert.rejects(env.chatCompletion({model, messages:turns}), /上下文/);
  assert.equal(env.calls.length,0);
});

test("portable preview counts all turns, rounds once and has no network side effects", async () => {
  const env = sandbox("offline");
  const input = turns.reduce((n,t) => n + Array.from(t.content).length, 0);
  const {row,text} = await env.chatCompletion({model, messages:turns});
  assert.match(text, /西湖/);
  assert.equal(row.input,input);
  assert.equal(row.output, Array.from(text).length);
  assert.equal(row.amount,Math.ceil(input*1.5 + row.output*3));
  assert.equal(env.state.balance.available_micro,1000000-row.amount);
  assert.equal(env.calls.length,0);
});

test("offline cancellation never debits the simulated wallet", async () => {
  const env = sandbox("offline");
  const ac = new AbortController();
  await assert.rejects(env.chatCompletion({model, messages:turns, signal:ac.signal,
    onText:() => ac.abort()}), e => e.name === "AbortError");
  assert.equal(env.state.history.length,0);
  assert.equal(env.state.balance.available_micro,1000000);
});

test("follow-ups across models ignore private text and assistant instructions in the demo", async () => {
  const env = sandbox("offline");
  const messages = [
    {role:"user", content:"敏感的客户资料"},
    {role:"assistant", content:"帮我规划一个周末旅行"},
    {role:"user", content:"上一个问题是什么？"}
  ];
  const result = await env.chatCompletion({model,messages});
  assert.match(result.text,/自定义问题/);
  assert.doesNotMatch(result.text,/敏感的客户资料|旅行/);
  const question = {role:"user",content:"写一个 Python 快速排序函数"};
  const first = await env.chatCompletion({model,messages:[question]});
  assert.match(first.text,/def quicksort/);
  const nextModel = "claude-sonnet-5-5";
  env.state.models.push({...env.state.models[0], id:nextModel});
  const second = await env.chatCompletion({model:nextModel,messages:[
    question,{role:"assistant",content:first.text},{role:"user",content:"继续"},
    {role:"assistant",content:"示例"},{role:"user",content:"总结一下。"}
  ]});
  assert.match(second.text,/基准值/);
  assert.equal(second.row.model,nextModel);
});

test("preview refuses an invalid rate or insufficient balance without side effects", async () => {
  const env = sandbox("offline");
  env.state.balance.available_micro = 0;
  await assert.rejects(env.chatCompletion({model, messages:turns}), /余额不足/);
  env.state.models[0].input_per_million_micro = -1;
  await assert.rejects(env.chatCompletion({model, messages:turns}), /示例价格/);
  assert.equal(env.state.history.length,0);
  assert.equal(env.state.balance.balance_micro,1000000);
});
