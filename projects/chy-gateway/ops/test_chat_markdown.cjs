"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const context = vm.createContext({});
vm.runInContext(readFileSync(path.join(__dirname, "../console/chat-markdown.js"), "utf8"), context);
const render = context.chatMarkdown;

test("paragraphs, emphasis, code and heading levels", () => {
  assert.equal(render("# 标题\r\n### 子标题\r\n\r\n正文 **加粗**\n第二行 `**literal**`。"),
    "<h3>标题</h3><h4>子标题</h4><p>正文 <strong>加粗</strong><br>第二行 <code>**literal**</code>。</p>");
  assert.equal(render("**加 `code`** __bold__ \\*"), "<p><strong>加 <code>code</code></strong> <strong>bold</strong> *</p>");
  assert.equal(render(""), "");
  assert.equal(render(null), "");
});

test("ordered and unordered lists, quote boundaries", () => {
  assert.equal(render("1. 一\n2) 二\n- 三\n* 四\n\n> 引用\n> **强调**\n正文"),
    "<ol><li>一</li><li>二</li></ol><ul><li>三</li><li>四</li></ul>" +
    "<blockquote>引用<br><strong>强调</strong></blockquote><p>正文</p>");
});

test("copy target preserves code and indentation, no highlighting markup", () => {
  const output = render("```python\ndef test(x):\n    return x < 5 and x > 0\n```\n下一段");
  assert.match(output, /^<div class="code-block"><div class="code-head"><span>python<\/span><button type="button" data-code-copy>/);
  assert.ok(output.endsWith("<pre><code>def test(x):\n    return x &lt; 5 and x &gt; 0</code></pre></div><p>下一段</p>"));
  assert.match(render("~~~~js\n~~~\n~~~~"), /<pre><code>~~~<\/code><\/pre>/);
});

test("unclosed streaming sequences remain readable and balanced", () => {
  assert.equal(render("开始 **未完 `a"), "<p>开始 **未完 `a</p>");
  assert.ok(render("```python\nprint(1)").endsWith("<pre><code>print(1)</code></pre></div>"));
  assert.equal(render("a\n\n\nb"), "<p>a</p><p>b</p>");
});

test("model text, links, code language, and tables cannot add elements or handlers", () => {
  const attack = '</code></pre><img src=x onerror="alert(1)"><script>alert(1)</script>';
  for (const raw of [attack, "**" + attack + "**", "`" + attack + "`", "# " + attack, "> " + attack, "- " + attack,
    "```" + attack + "\n" + attack + "\n```", "```js onclick=x\n" + attack + "\n```",
    "[click](javascript:alert(1)) ![](https://x)", "| H | H |\n| --- | --- |\n|" + attack + "|y|"]) {
    const out = render(raw);
    assert.doesNotMatch(out, /<(?:img|script|a|svg|iframe)\b|<[^>]+\son\w+=/i);
  }
  assert.equal(render("&lt;svg&gt;"), "<p>&amp;lt;svg&amp;gt;</p>");
});

test("table detection checks widths, separator and following text", () => {
  assert.equal(render("|列 A|列 B|\n|:---|---:|\n|**甲**|2|\n后续"),
    '<div class="chat-table"><table><thead><tr><th>列 A</th><th>列 B</th></tr></thead>' +
    "<tbody><tr><td><strong>甲</strong></td><td>2</td></tr></tbody></table></div><p>后续</p>");
  assert.equal(render("a|b\n---|---|---"), "<p>a|b<br>---|---|---</p>");
});

test("large unmatched delimiters finish within a bounded execution window", () => {
  const result = vm.runInContext('chatMarkdown("a" + "*".repeat(90000) + "\\n" + "`".repeat(80000) + "x")', context, {timeout: 2500});
  assert.ok(result.length > 90000);
});
