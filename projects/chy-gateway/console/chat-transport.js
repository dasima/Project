"use strict";

// Classic script shared by the local web client and the self-contained preview.
// Only the public model ID and text turns cross the project API boundary.
const chatTransport = (() => {
  const utf8 = new TextEncoder();
  const tooLong = "当前对话超过所选模型的上下文限制。请缩短消息或新建对话，原会话仍可查看。";

  function plan(model, messages) {
    const offer = state.models.find(item => item.id === model);
    if (!offer) throw new Error("当前项目暂时无法使用这个模型，请重新选择。");
    if (!Array.isArray(messages) || !messages.length || messages.at(-1)?.role !== "user") {
      throw new Error("请输入一条消息。");
    }
    if (messages.length > 128) throw new Error(tooLong);
    const turns = messages.map(message => {
      const {role, content} = message || {};
      if (!["user", "assistant", "system"].includes(role) ||
          typeof content !== "string" || !content.trim()) {
        throw new Error("当前对话包含空消息或不支持的内容，请检查后重试。");
      }
      return {role, content};
    });
    // Match the Go gateway's conservative UTF-8 estimate, including the
    // two Unicode line separators escaped by encoding/json. Never drop turns.
    const encoded = JSON.stringify(turns).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const inputBudget = utf8.encode(encoded).length + 32 + 16 * turns.length;
    const limit = Math.min(2048, offer.max_output_tokens, offer.context_limit - inputBudget);
    if (!Number.isInteger(limit) || limit < 1) throw new Error(tooLong);
    const body = JSON.stringify({model, messages: turns, max_tokens: limit, stream: true});
    if (utf8.encode(body).length > 1048576) throw new Error(tooLong);
    return {offer, turns, limit, body};
  }

  // Mirror the mock adapter's public examples. Only allowlisted questions
  // can be quoted when the user asks to recall the preceding turn.
  const topics = [
    {
      "question": "帮我规划一个周末旅行",
      "answer": "以杭州为例，安排一个不用赶路的两天一夜。\n\n**周六 · 西湖与老街**\n上午从断桥沿白堤走到孤山，午后坐船去三潭印月，傍晚到湖滨看日落。\n\n**周日 · 茶园与山路**\n早上去龙井村喝茶，再沿九溪慢慢散步。午饭后返程，给交通留出两小时。\n\n遇到雨天，可以把徒步换成中国茶叶博物馆。",
      "more": "周六住在湖滨或龙翔桥附近，周日早上轻装去茶园。行李可以先寄存在酒店，下午回去取了再去车站。出发前记得核对船班和场馆开放时间。",
      "brief": "周六逛西湖，周日走九溪，雨天改去茶博。",
      "alternate": "先用一天看湖和老街，再用半天走茶山，周日下午返程。"
    },
    {
      "question": "写一个 Python 快速排序函数",
      "answer": "这个版本把元素分成小于、等于和大于基准值的三组，保留重复元素。\n\n```python\ndef quicksort(items):\n    if len(items) < 2:\n        return items[:]\n    pivot = items[len(items) // 2]\n    left = [x for x in items if x < pivot]\n    equal = [x for x in items if x == pivot]\n    right = [x for x in items if x > pivot]\n    return quicksort(left) + equal + quicksort(right)\n\nprint(quicksort([3, 1, 3, 2]))  # [1, 2, 3, 3]\n```\n\n平均时间复杂度为 O(n log n)，最坏为 O(n²)。",
      "more": "以 [3, 1, 3, 2] 为例，中间下标是 2，基准值是 3。三组依次为 [1, 2]、[3, 3] 和 []。排好左右两组再拼接，就得到 [1, 2, 3, 3]。",
      "brief": "选基准值，按小于、等于、大于分组，再递归排序两侧。",
      "alternate": "像整理扑克牌，每次挑一张作参照，把更小的放左边，相同的留在中间，更大的放右边。再分别整理左右两摞。"
    },
    {
      "question": "用简单的话解释大语言模型",
      "answer": "可以把大语言模型想成一个很会接话的助手。\n\n比如看到“下雨了，出门记得带”，它会根据上下文判断“伞”很可能接在后面。每生成一小段，它就把这段也纳入上下文，再继续预测。\n\n它能写作、总结和解释代码，但说得通顺的内容也可能有错，重要事实仍要核实。",
      "more": "比如前文提到“在游泳馆上课”，同样是“出门记得带”，接下来就可能是“泳镜”。这就是上下文怎样改变模型的预测。",
      "brief": "大语言模型根据上下文预测接下来要说什么。",
      "alternate": "把它想成一个读过很多例句的文字接龙搭档。它每次接上一小段，反复接龙就写成了整篇文章。"
    },
    {
      "question": "用一句话解释什么是 API 网关。",
      "answer": "API 网关是应用访问后端服务的统一入口，负责校验身份、分配请求、限制流量并记录用量。",
      "more": "比如一次聊天请求先交给 chy 校验项目密钥，按所选模型查找可用渠道，再检查限额、调用模型并记录用量。",
      "brief": "API 网关统一管理请求的权限、去向和用量。",
      "alternate": "应用只需要访问一个地址，由网关决定谁可以调用、发给哪个服务，以及如何统计用量。"
    },
    {
      "question": "帮我算一下，收入 100 元、成本 65 元，毛利率是多少？",
      "answer": "毛利是 100 − 65 = 35 元。毛利率等于毛利除以收入，即 35 ÷ 100 × 100% = 35%。",
      "more": "如果成本再增加 5 元，收入仍是 100 元，毛利会变成 30 元，毛利率降到 30%，下降 5 个百分点。",
      "brief": "毛利 35 元，毛利率 35%。",
      "alternate": "每收到 100 元，减去 65 元成本，就剩下 35 元毛利。它占收入的 35%。"
    },
    {
      "question": "为什么流式响应适合长文本？",
      "answer": "流式响应会在生成过程中逐段返回文本。用户可以先读开头，无需等待整篇内容生成完毕，也可以在中途停止。",
      "more": "例如生成一篇长文需要 20 秒，首段在第 2 秒就写好了。流式传输允许用户先看到首段，其余内容会继续到达。",
      "brief": "长文本能边生成边读，还能随时停止。",
      "alternate": "流式响应把整篇文章分段送到屏幕上，开头写好就能读。"
    }
  ];
  const followUps = new Map([
    ...["继续", "继续说", "展开说说", "详细一点"].map(s => [s, "more"]),
    ...["再简短一点", "简短一点", "简短点", "总结一下"].map(s => [s, "brief"]),
    ...["换个说法", "换一种说法"].map(s => [s, "alternate"]),
    ...["上一个问题是什么", "我上一个问题是什么", "我刚才问了什么"].map(s => [s, "previous"])
  ]);
  const normalize = s => s.trim().toLowerCase().replace(/[。？！?!]+$/, "");
  function offlineAnswer(model, turns) {
    const questions = turns.filter(t => t.role === "user").map(t => normalize(t.content));
    const prompt = questions.at(-1);
    const intent = followUps.get(prompt);
    if (intent) {
      questions.pop();
      while (intent !== "previous" && followUps.has(questions.at(-1))) questions.pop();
      if (!questions.length) return "当前对话还没有可接续的主题。试试“帮我规划一个周末旅行”。";
    }
    const previous = questions.at(-1);
    const topic = topics.find(t => normalize(t.question) === previous);
    if (intent === "previous") {
      if (topic || followUps.has(previous)) return "你上一个问题是“" + (topic?.question || previous) + "”。";
      return "上一轮是自定义问题，本地演示不会复述其中的私人内容。";
    }
    if (topic) return topic[intent || "answer"];
    if (intent) return "这个主题暂无预设续答。试试先问“用简单的话解释大语言模型”，再发“继续”。";
    if (/2\s*\+\s*2/.test(prompt)) return "2 + 2 = 4。";
    if (/计费|成本|价格/.test(prompt)) return "本次按示例价格计费。输入和输出分别乘以单价，合计后向上取整到微元。";
    if (/流式|sse/.test(prompt)) return "流式响应会分段返回内容。最后一帧标志着生成结束，结算状态可用请求编号查询。";
    if (/你好|hello|介绍|模型/.test(prompt)) return "你好！你正在测试 " + model + " 的本地路由。可以切换模型查看用量和示例费用。";
    return model + " 已收到请求。这里使用预设回答。可以试试“帮我规划一个周末旅行”，再切换模型追问“继续”。";
  }

  async function preview(plan, row, append, signal) {
    const {offer, turns, limit} = plan;
    const chars = Array.from("【离线预览】" + offlineAnswer(row.model, turns)).slice(0, limit);
    const input = turns.reduce((total, t) => total + Array.from(t.content).length, 0);
    const rates = [offer.input_per_million_micro, offer.output_per_million_micro];
    if (!rates.every(v => Number.isSafeInteger(v) && v >= 0)) throw new Error("模型缺少有效示例价格。");
    // Combine the two terms before rounding, exactly as the ledger does.
    const fee = (BigInt(input)*BigInt(rates[0]) + BigInt(chars.length)*BigInt(rates[1]) + 999999n) / 1000000n;
    const covers = () => [state.balance?.available_micro, state.balance?.balance_micro].every(
      v => Number.isSafeInteger(v) && BigInt(v) >= fee
    );
    if (!covers()) throw new Error("预览余额不足，请刷新页面重置模拟余额。");
    for (let pos = 0; pos < chars.length; pos += 6) {
      if (pos) await wait(35);
      signal?.throwIfAborted();
      append(chars.slice(pos, pos + 6).join(""));
    }
    signal?.throwIfAborted();
    if (!covers()) throw new Error("预览余额不足，请刷新页面重置模拟余额。");
    Object.assign(row, {
      id: "preview-" + crypto.randomUUID(), input, output: chars.length,
      amount: Number(fee), status: "offline"
    });
    state.balance.available_micro -= row.amount;
    state.balance.balance_micro -= row.amount;
  }

  // A terminal stream marker releases the composer. Settlement continues
  // independently, even when the user has stopped receiving a response.
  async function reconcile(row, onBilling, accepted) {
    for (const delay of [400, 650, 1000, 1600, 2400]) {
      await wait(delay);
      let bill;
      try {
        bill = await api("/v1/requests/" + row.id);
      } catch (error) {
        if (error.status && error.status < 500) break;
        continue;
      }
      if (bill.request_id !== row.id || bill.model !== row.model) break;
      if (!accepted) {
        // A 400/5xx before stream headers may have no order at all.
        state.history.unshift(row);
        accepted = true;
      }
      Object.assign(row, {
        status: bill.settlement_status, amount: bill.charged_micro,
        input: bill.usage?.prompt_tokens, output: bill.usage?.completion_tokens
      });
      if (!["held", "pending"].includes(row.status)) break;
    }
    if (accepted) onBilling?.(row);
    await balance();
  }

  async function complete({model, messages, signal, onText, onRequest, onBilling}) {
    signal?.throwIfAborted();
    const planned = plan(model, messages);
    const offline = state.mode === "offline";
    const row = {id: "", when: new Date(), model, status: "pending", amount: null,
                 input: null, output: null, ms: 0};
    const started = performance.now();
    let text = "", accepted = false;
    const append = delta => {
      signal?.throwIfAborted();
      if (!delta) return;
      text += delta;
      onText?.(delta);
    };
    try {
      if (offline) {
        await preview(planned, row, append, signal);
        onRequest?.(row.id);
      } else {
        const response = await request("/v1/chat/completions", {
          method: "POST", signal, body: planned.body
        });
        row.id = response.headers.get("X-Request-Id");
        if (!row.id) throw new Error("网关未返回请求编号，请先核对账单。");
        accepted = true;
        onRequest?.(row.id);
        await readStream(response, append);
        signal?.throwIfAborted();
        if (!text.trim()) throw new Error("模型没有返回文本，请先核对本次用量。");
      }
      return {text, row};
    } catch (error) {
      if (!offline && !row.id && error.requestId && (error.status === 400 || error.status >= 500)) {
        row.id = error.requestId;
        onRequest?.(row.id);
      }
      if (signal?.aborted || error.name === "AbortError") {
        throw new DOMException(offline ? "已停止离线预览。" : "已停止接收回复，请在账单中确认用量。", "AbortError");
      }
      if (offline) throw error;
      const reason = error instanceof TypeError ? "与网关的连接中断。" : error.message;
      const suffix = accepted || error.status >= 500 || !error.status ?
        " 请先核对账单，系统不会自动重发。" : "";
      throw Object.assign(new Error(reason + suffix), {requestId: row.id || error.requestId, status: error.status});
    } finally {
      row.ms = Math.round(performance.now() - started);
      if (row.id && (offline || accepted)) state.history.unshift(row);
      if (offline && row.id) {
        refreshBalance();
        onBilling?.(row);
      } else if (row.id) {
        void reconcile(row, onBilling, accepted).catch(() => toast("请稍后在用量与账单中确认结算结果。"));
      } else if (!offline && signal?.aborted) {
        // The browser may cancel before a request ID is available.
        void wait(900).then(balance).catch(() => {});
      }
    }
  }

  return complete;
})();

async function chatCompletion(options) {
  return chatTransport(options);
}
