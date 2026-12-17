"use strict";

// The renderer emits a fixed set of elements. Every piece of model output
// goes into an escaped text node, including fenced code and language hints.
function chatMarkdown(text) {
  const entities = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"};
  const escape = value => value.replace(/[&<>"']/g, c => entities[c]);

  function inline(value) {
    const out = [];
    let offset = 0, open = -1;
    for (const token of value.matchAll(/\\[\\`*_]|`[^`\n]+`|\*\*|__/g)) {
      const mark = token[0];
      out.push(escape(value.slice(offset, token.index)));
      offset = token.index + mark.length;
      if (mark[0] === "\\") {
        out.push(escape(mark[1]));
      } else if (mark[0] === "`") {
        out.push("<code>" + escape(mark.slice(1, -1)) + "</code>");
      } else if (open >= 0 && out[open] === mark) {
        out[open] = "<strong>";
        out.push("</strong>");
        open = -1;
      } else {
        // Keep unpaired markers literal while a response is streaming.
        if (open < 0) open = out.length;
        out.push(mark);
      }
    }
    out.push(escape(value.slice(offset)));
    return out.join("");
  }

  function cells(line) {
    if (!line || !line.includes("|")) return [];
    return line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
  }

  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const html = [];
  let block = "", parts = [];
  function flush() {
    if (!parts.length) return;
    const list = block === "ol" || block === "ul";
    const inner = list ? parts.map(s => "<li>" + s + "</li>").join("") : parts.join("<br>");
    html.push("<" + block + ">" + inner + "</" + block + ">");
    parts = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      flush();
      continue;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      flush();
      const language = /^[\w.+#-]{1,32}(?=\s|$)/.exec(fence[2].trim())?.[0] || "代码";
      const start = ++i;
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (close && close[1][0] === fence[1][0] && close[1].length >= fence[1].length) break;
        i++;
      }
      const code = escape(lines.slice(start, i).join("\n"));
      html.push('<div class="code-block"><div class="code-head"><span>' + escape(language) +
        '</span><button type="button" data-code-copy>复制代码</button></div>' +
        '<pre><code>' + code + '</code></pre></div>');
      continue;
    }

    const heading = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length < 3 ? "h3" : "h4";
      html.push("<" + level + ">" + inline(heading[2]) + "</" + level + ">");
      continue;
    }

    const columns = cells(line);
    if (columns.length >= 2 && columns.length <= 32) {
      const rule = cells(lines[i + 1]);
      if (rule.length === columns.length && rule.every(x => /^:?-{3,}:?$/.test(x))) {
        flush();
        const header = columns.map(s => "<th>" + inline(s) + "</th>").join("");
        const rows = [];
        i++;
        while (i + 1 < lines.length) {
          const row = cells(lines[i + 1]);
          if (row.length !== columns.length) break;
          rows.push("<tr>" + row.map(s => "<td>" + inline(s) + "</td>").join("") + "</tr>");
          i++;
        }
        html.push('<div class="chat-table"><table><thead><tr>' + header + "</tr></thead><tbody>" +
          rows.join("") + "</tbody></table></div>");
        continue;
      }
    }

    const bullet = /^ {0,3}([-+*]|\d{1,9}[.)])[ \t]+(.*)$/.exec(line);
    const quote = /^ {0,3}>[ \t]?(.*)$/.exec(line);
    const next = bullet ? (bullet[1].length > 1 ? "ol" : "ul") : quote ? "blockquote" : "p";
    if (next !== block) flush();
    block = next;
    parts.push(inline(bullet ? bullet[2] : quote ? quote[1] : line));
  }
  flush();
  return html.join("");
}
