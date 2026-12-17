"use strict";

const $ = id => document.getElementById(id);
const sources = {logs: "服务日志", metrics: "监控指标", changes: "变更记录", traces: "调用链"};
const fields = ["question", ...Object.keys(sources)];
const ratings = document.querySelectorAll("[data-rating]");
let examples = [], modelName = "", current, copyTimer;

function node(tag, text = "", cls = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = cls;
  return element;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "#i-" + name);
  svg.classList.add("icon");
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

async function request(path, body) {
  const res = await fetch("/api/" + path, body ? {
    method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify(body)
  } : {});
  if (!res.ok) {
    const failure = await res.json().catch(() => ({}));
    throw new Error(failure.error || "请求失败，请检查本地服务。");
  }
  if (path !== "feedback") return res.json();
}

function showError(error) {
  $("error").hidden = false;
  $("error").textContent = error instanceof TypeError ? "无法连接本地排障服务，请检查服务后重试。" : error.message;
}

function exampleId() {
  const sample = examples.find(item => item.id === $("scenario").value);
  return sample && fields.every(f => $(f).value === (sample[f] || "")) ? sample.id : "custom";
}

function preview() {
  current = null;
  $("consent").checked = false;
  $("result").hidden = $("error").hidden = true;
  $("preview").hidden = false;
  $("records").replaceChildren();
  let total = 0;
  for (const [key, name] of Object.entries(sources)) {
    const rows = $(key).value.split("\n").map(s => s.trim()).filter(Boolean);
    total += rows.length;
    const block = node("div", "", "record");
    const header = node("div", "", "record-title");
    const label = node("span", name, "source-label");
    label.prepend(icon(key));
    header.append(label, node("span", rows.length + " 条", "count"));
    block.append(header, node("pre", rows.join("\n") || "暂未提供"));
    $("records").append(block);
  }
  $("total").textContent = total + " 条";
  $("kind").textContent = exampleId() === "custom" ? "自定义案例" : "模拟数据";
  $("preview-hint").textContent = total ? "核对以下材料后，点击「开始排查」生成报告。" : "展开「编辑证据」，至少填入一条脱敏记录。";
}

function loadCase(id) {
  const sample = examples.find(item => item.id === id);
  $("scenario").value = sample ? id : "custom";
  fields.forEach(f => $(f).value = sample?.[f] || "");
  $("sources").open = !sample;
  preview();
  if (!sample) $("question").focus();
}

function changeMode() {
  const useModel = $("mode").value === "model";
  $("permission").hidden = !useModel;
  $("consent").required = useModel;
  $("mode-hint").textContent = useModel
    ? "模型会逐步选择证据来源，调用可能产生费用。"
    : "离线运行，仅分析已填入的内容，不调用大模型。";
  $("notice").textContent = "我确认已脱敏并获授权，同意将本次描述和所选证据发送至配置的模型 " + modelName + "。";
  preview();
}

function ms(value) {
  return value === 0 ? "<1 ms" : value + " ms";
}

function display(r) {
  current = r;
  $("preview").hidden = true;
  $("result").hidden = false;
  $("finding").textContent = r.insufficient ? "证据不足，暂不能确定" : "故障假设";
  $("finding").classList.toggle("insufficient", r.insufficient);
  $("summary").textContent = r.summary;
  $("next").textContent = r.next_check;
  const mode = r.mode === "model" ? modelName + " · " + (r.tokens ? r.tokens + " tokens" : "用量未知") : "本地规则基线";
  $("run-meta").textContent = [$("kind").textContent, mode, ms(r.elapsed_ms)].join(" · ");
  $("references").replaceChildren();
  for (const id of r.refs || []) {
    const record = r.evidence.find(e => e.id === id);
    const quote = node("div", "", "quote");
    quote.append(node("strong", id + " " + (sources[record?.source] || "")), node("span", record?.text || "未找到原始证据"));
    $("references").append(quote);
  }
  if (!r.refs?.length) $("references").append(node("p", "没有可直接支持判断的证据。", "hint"));
  $("steps").replaceChildren();
  $("step-count").textContent = r.steps.length + " 步";
  for (const step of r.steps) {
    const row = node("li");
    const finish = step.tool === "finish";
    row.append(icon(finish ? "check" : step.tool), node("strong", finish ? "生成报告" : sources[step.tool]),
      node("span", (finish ? "引用 " : "读取 ") + step.count + " 条", "hint"), node("code", ms(step.elapsed_ms)));
    $("steps").append(row);
  }
  $("history").open = false;
  $("copy-label").textContent = "复制报告";
  $("feedback-status").textContent = "";
  ratings.forEach(btn => { btn.disabled = false; btn.setAttribute("aria-pressed","false"); });
  $("output").focus({preventScroll: true});
  if (matchMedia("(max-width:740px)").matches || $("output").getBoundingClientRect().top < 0) {
    $("output").scrollIntoView({block:"start"});
  }
}

$("investigate").addEventListener("submit", async event => {
  event.preventDefault();
  if ($("inputs").disabled || ($("mode").value === "model" && !$("consent").checked)) return;
  const payload = Object.fromEntries(fields.map(f => [f,$(f).value]));
  payload.case_id = exampleId();
  payload.mode = $("mode").value;
  payload.request_id = crypto.randomUUID();
  $("inputs").disabled = $("error").hidden = $("preview").hidden = $("result").hidden = true;
  $("status").hidden = false;
  $("status").textContent = payload.mode === "model" ? "模型正在选择工具，核对证据…" : "正在匹配本地规则…";
  $("run-label").textContent = "正在排查…";
  try {
    display(await request("investigate",payload));
  } catch (error) {
    preview();
    showError(error);
  } finally {
    $("inputs").disabled = $("consent").checked = false;
    $("status").hidden = true;
    $("run-label").textContent = "开始排查";
  }
});

$("copy").addEventListener("click",async () => {
  const r = current;
  if (!r) return;
  const lines = ["循迹 TracePilot · 排查报告", $("run-meta").textContent, $("question").value,
    "", $("finding").textContent, r.summary, "", "引用证据"];
  for (const quote of $("references").children) lines.push([...quote.children].map(item => item.textContent).join(" ") || quote.textContent);
  lines.push("", "下一步核查", r.next_check, "", "工具调用轨迹", ...r.steps.map(s => s.tool + " · " + s.count + " 条 · " + ms(s.elapsed_ms)));
  try {
    await navigator.clipboard.writeText(lines.join("\n"));
    $("copy-label").textContent = "已复制";
  } catch {
    $("copy-label").textContent = "请手动复制";
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => $("copy-label").textContent = "复制报告", 2200);
});

ratings.forEach(button => button.addEventListener("click", async () => {
  const report = current;
  if (!report) return;
  const info = $("feedback-status");
  ratings.forEach(btn => btn.disabled = true);
  try {
    await request("feedback",{id:report.id, rating:button.dataset.rating});
    if (report !== current) return;
    button.setAttribute("aria-pressed", "true");
    info.dataset.error = "false";
    info.textContent = "本次反馈已记录。";
  } catch (error) {
    if (report !== current) return;
    info.dataset.error = "true";
    info.textContent = "记录失败，请重试。" + error.message;
    ratings.forEach(btn => btn.disabled = false);
  }
}));

async function init() {
  for (const [key, name] of Object.entries(sources)) {
    const label = node("label",name);
    label.htmlFor = key;
    const field = node("textarea");
    field.id = key;
    field.rows = 3;
    field.placeholder = "每行一条，最多 60 行";
    field.spellcheck = false;
    $("editors").append(label,field);
  }
  const config = await request("config");
  examples = config.cases;
  modelName = config.model || "";
  $("scenario").replaceChildren(...examples.map(item => new Option(item.name,item.id)), new Option("自定义案例","custom"));
  if (config.model_enabled) {
    $("model").disabled = false;
    $("model").textContent = "模型决策 · " + modelName;
  }
  $("mode").value = "baseline";
  $("inputs").disabled = false;
  $("mode").addEventListener("change",changeMode);
  $("scenario").addEventListener("change",event => loadCase(event.target.value));
  $("clear").addEventListener("click",() => loadCase("custom"));
  fields.forEach(f => $(f).addEventListener("input",() => {
    $("scenario").value = "custom";
    preview();
  }));
  loadCase(examples[0]?.id || "custom");
}

init().catch(showError);
