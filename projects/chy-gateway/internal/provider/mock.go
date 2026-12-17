package provider

import (
	"context"
	"encoding/json"
	"strings"
	"time"
	"unicode/utf8"
)

// Only the local mock adapter uses these deterministic responses. The legacy
// fixture stays at one input and one output token for billing regression tests.
func mock(ctx context.Context, model string, body document, r Request, emit func([]byte) error) (Usage, error) {
	text, reason, stop := "OK", "stop", "end_turn"
	u := Usage{Input: 1, Output: 1, Known: true}
	if strings.HasPrefix(model, "demo.") {
		n, prompts, err := mockInput(body)
		if err != nil {
			return Usage{}, err
		}
		u.Input = n
		if r.Protocol != "count" {
			var limit int
			if json.Unmarshal(body["max_tokens"], &limit) != nil || limit < 1 {
				return Usage{}, ErrInvalidRequest
			}
			answer := []rune(mockAnswer(r.PublicModel, prompts))
			if len(answer) > limit {
				answer = answer[:limit]
				reason, stop = "length", "max_tokens"
			}
			text, u.Output = string(answer), int64(len(answer))
		}
	}
	if r.Protocol == "count" {
		return Usage{}, emitJSON(emit, map[string]int64{"input_tokens": u.Input})
	}
	if r.Protocol == "chat" {
		if !r.Stream {
			return u, emitJSON(emit, reply(r, text, reason, u))
		}
		err := mockDeltas(ctx, text, func(s string, first bool) error {
			delta := map[string]string{"content": s}
			if first {
				delta["role"] = "assistant"
			}
			return sendEvent(emit, "", chunk(r, delta, nil))
		})
		if err != nil {
			return Usage{}, err
		}
		if err := sendEvent(emit, "", chunk(r, map[string]string{}, reason)); err != nil {
			return Usage{}, err
		}
		return u, sendEvent(emit, "", chatObject(r, []any{}, u))
	}

	msg := map[string]any{"id": "msg_" + r.RequestID, "type": "message", "role": "assistant", "model": r.PublicModel,
		"content": []any{}, "usage": map[string]int64{"input_tokens": u.Input, "output_tokens": 0}, "stop_reason": nil, "stop_sequence": nil}
	if !r.Stream {
		msg["content"] = []any{block{Type: "text", Text: text}}
		msg["stop_reason"] = stop
		msg["usage"] = map[string]int64{"input_tokens": u.Input, "output_tokens": u.Output}
		return u, emitJSON(emit, msg)
	}
	event := func(kind string, fields map[string]any) error {
		fields["type"] = kind
		return sendEvent(emit, kind, fields)
	}
	if err := event("message_start", map[string]any{"message": msg}); err != nil {
		return Usage{}, err
	}
	if err := event("content_block_start", map[string]any{"index": 0, "content_block": block{Type: "text"}}); err != nil {
		return Usage{}, err
	}
	if err := mockDeltas(ctx, text, func(s string, _ bool) error {
		return event("content_block_delta", map[string]any{"index": 0, "delta": block{Type: "text_delta", Text: s}})
	}); err != nil {
		return Usage{}, err
	}
	if err := event("content_block_stop", map[string]any{"index": 0}); err != nil {
		return Usage{}, err
	}
	return u, event("message_delta", map[string]any{"delta": map[string]any{"stop_reason": stop, "stop_sequence": nil}, "usage": map[string]int64{"output_tokens": u.Output}})
}

// One Unicode code point per simulated token. Count text as submitted, and
// structured tool fields by their canonical JSON. Never echo the user's input.
func mockInput(body document) (int64, []string, error) {
	var messages []struct {
		Role    string
		Content json.RawMessage
	}
	if json.Unmarshal(body["messages"], &messages) != nil || len(messages) == 0 {
		return 0, nil, ErrInvalidRequest
	}
	var tokens int64
	var prompts []string
	for _, msg := range messages {
		var text string
		if json.Unmarshal(msg.Content, &text) == nil {
			tokens += int64(utf8.RuneCountInString(text))
		} else {
			var blocks []json.RawMessage
			if json.Unmarshal(msg.Content, &blocks) != nil {
				return 0, nil, ErrInvalidRequest
			}
			var combined strings.Builder
			for _, b := range blocks {
				var item block
				if json.Unmarshal(b, &item) == nil && item.Type == "text" {
					combined.WriteString(item.Text)
					tokens += int64(utf8.RuneCountInString(item.Text))
				} else {
					tokens += int64(utf8.RuneCount(b))
				}
			}
			text = combined.String()
		}
		if msg.Role == "user" {
			prompts = append(prompts, normalizeDemoPrompt(text))
		}
	}
	for _, field := range []string{"system", "tools", "tool_choice"} {
		val := body[field]
		if len(val) == 0 {
			continue
		}
		var text string
		if json.Unmarshal(val, &text) == nil {
			tokens += int64(utf8.RuneCountInString(text))
		} else {
			tokens += int64(utf8.RuneCount(val))
		}
	}
	return max(1, tokens), prompts, nil
}

func normalizeDemoPrompt(text string) string {
	return strings.TrimRight(strings.ToLower(strings.TrimSpace(text)), "。？！?!")
}

type demoTopic struct {
	question, answer, more, brief, alternate string
}

// Every answer and quoted question is authored locally. No transcript, model
// session or upstream identity is retained between requests.
var demoTopics = []demoTopic{
	{
		question:  "帮我规划一个周末旅行",
		answer:    "以杭州为例，安排一个不用赶路的两天一夜。\n\n**周六 · 西湖与老街**\n上午从断桥沿白堤走到孤山，午后坐船去三潭印月，傍晚到湖滨看日落。\n\n**周日 · 茶园与山路**\n早上去龙井村喝茶，再沿九溪慢慢散步。午饭后返程，给交通留出两小时。\n\n遇到雨天，可以把徒步换成中国茶叶博物馆。",
		more:      "周六住在湖滨或龙翔桥附近，周日早上轻装去茶园。行李可以先寄存在酒店，下午回去取了再去车站。出发前记得核对船班和场馆开放时间。",
		brief:     "周六逛西湖，周日走九溪，雨天改去茶博。",
		alternate: "先用一天看湖和老街，再用半天走茶山，周日下午返程。",
	},
	{
		question: "写一个 Python 快速排序函数",
		answer: "这个版本把元素分成小于、等于和大于基准值的三组，保留重复元素。\n\n```python\n" +
			"def quicksort(items):\n    if len(items) < 2:\n        return items[:]\n    pivot = items[len(items) // 2]\n" +
			"    left = [x for x in items if x < pivot]\n    equal = [x for x in items if x == pivot]\n    right = [x for x in items if x > pivot]\n" +
			"    return quicksort(left) + equal + quicksort(right)\n\nprint(quicksort([3, 1, 3, 2]))  # [1, 2, 3, 3]\n```\n\n平均时间复杂度为 O(n log n)，最坏为 O(n²)。",
		more:      "以 [3, 1, 3, 2] 为例，中间下标是 2，基准值是 3。三组依次为 [1, 2]、[3, 3] 和 []。排好左右两组再拼接，就得到 [1, 2, 3, 3]。",
		brief:     "选基准值，按小于、等于、大于分组，再递归排序两侧。",
		alternate: "像整理扑克牌，每次挑一张作参照，把更小的放左边，相同的留在中间，更大的放右边。再分别整理左右两摞。",
	},
	{
		question:  "用简单的话解释大语言模型",
		answer:    "可以把大语言模型想成一个很会接话的助手。\n\n比如看到“下雨了，出门记得带”，它会根据上下文判断“伞”很可能接在后面。每生成一小段，它就把这段也纳入上下文，再继续预测。\n\n它能写作、总结和解释代码，但说得通顺的内容也可能有错，重要事实仍要核实。",
		more:      "比如前文提到“在游泳馆上课”，同样是“出门记得带”，接下来就可能是“泳镜”。这就是上下文怎样改变模型的预测。",
		brief:     "大语言模型根据上下文预测接下来要说什么。",
		alternate: "把它想成一个读过很多例句的文字接龙搭档。它每次接上一小段，反复接龙就写成了整篇文章。",
	},
	{
		question:  "用一句话解释什么是 API 网关。",
		answer:    "API 网关是应用访问后端服务的统一入口，负责校验身份、分配请求、限制流量并记录用量。",
		more:      "比如一次聊天请求先交给 chy 校验项目密钥，按所选模型查找可用渠道，再检查限额、调用模型并记录用量。",
		brief:     "API 网关统一管理请求的权限、去向和用量。",
		alternate: "应用只需要访问一个地址，由网关决定谁可以调用、发给哪个服务，以及如何统计用量。",
	},
	{
		question:  "帮我算一下，收入 100 元、成本 65 元，毛利率是多少？",
		answer:    "毛利是 100 − 65 = 35 元。毛利率等于毛利除以收入，即 35 ÷ 100 × 100% = 35%。",
		more:      "如果成本再增加 5 元，收入仍是 100 元，毛利会变成 30 元，毛利率降到 30%，下降 5 个百分点。",
		brief:     "毛利 35 元，毛利率 35%。",
		alternate: "每收到 100 元，减去 65 元成本，就剩下 35 元毛利。它占收入的 35%。",
	},
	{
		question:  "为什么流式响应适合长文本？",
		answer:    "流式响应会在生成过程中逐段返回文本。用户可以先读开头，无需等待整篇内容生成完毕，也可以在中途停止。",
		more:      "例如生成一篇长文需要 20 秒，首段在第 2 秒就写好了。流式传输允许用户先看到首段，其余内容会继续到达。",
		brief:     "长文本能边生成边读，还能随时停止。",
		alternate: "流式响应把整篇文章分段送到屏幕上，开头写好就能读。",
	},
}

func demoFollowup(prompt string) string {
	switch prompt {
	case "继续", "继续说", "展开说说", "详细一点":
		return "more"
	case "再简短一点", "简短一点", "简短点", "总结一下":
		return "brief"
	case "换个说法", "换一种说法":
		return "alternate"
	case "上一个问题是什么", "我上一个问题是什么", "我刚才问了什么":
		return "previous"
	default:
		return ""
	}
}

func mockAnswer(model string, prompts []string) string {
	const prefix = "【本地模拟】"
	if len(prompts) == 0 {
		return prefix + "请先发送一条问题。"
	}
	last := len(prompts) - 1
	prompt := prompts[last]
	intent := demoFollowup(prompt)
	index := last
	if intent != "" {
		index--
		// A recall request refers to the immediately preceding question.
		// Other follow-ups reuse the most recent topic, even after a model switch.
		for intent != "previous" && index >= 0 && demoFollowup(prompts[index]) != "" {
			index--
		}
		if index < 0 {
			return prefix + "当前对话还没有可接续的主题。试试“帮我规划一个周末旅行”。"
		}
	}
	for _, topic := range demoTopics {
		if normalizeDemoPrompt(topic.question) != prompts[index] {
			continue
		}
		switch intent {
		case "previous":
			return prefix + "你上一个问题是“" + topic.question + "”。"
		case "more":
			return prefix + topic.more
		case "brief":
			return prefix + topic.brief
		case "alternate":
			return prefix + topic.alternate
		default:
			return prefix + topic.answer
		}
	}
	if intent == "previous" {
		if demoFollowup(prompts[index]) != "" {
			// Only a literal from the follow-up allowlist can be quoted.
			return prefix + "你上一个问题是“" + prompts[index] + "”。"
		}
		return prefix + "上一轮是自定义问题，本地演示不会复述其中的私人内容。"
	}
	if intent != "" {
		return prefix + "这个主题暂无预设续答。试试先问“用简单的话解释大语言模型”，再发“继续”。"
	}
	switch {
	case strings.Contains(prompt, "2+2") || strings.Contains(prompt, "2 + 2"):
		return prefix + "2 + 2 = 4。"
	case strings.Contains(prompt, "计费") || strings.Contains(prompt, "成本") || strings.Contains(prompt, "价格"):
		return prefix + "本次按示例价格计费。输入和输出分别乘以单价，合计后向上取整到微元。"
	case strings.Contains(prompt, "流式") || strings.Contains(prompt, "sse"):
		return prefix + "流式响应会分段返回内容。最后一帧标志着生成结束，结算状态可用请求编号查询。"
	case strings.Contains(prompt, "你好") || strings.Contains(prompt, "hello") || strings.Contains(prompt, "介绍") || strings.Contains(prompt, "模型"):
		return prefix + "你好！你正在测试 " + model + " 的本地路由。可以切换模型查看用量和示例费用。"
	default:
		return prefix + model + " 已收到请求。这里使用预设回答。可以试试“帮我规划一个周末旅行”，再切换模型追问“继续”。"
	}
}

// Pace local SSE frames so a human can watch them arrive in the console.
func mockDeltas(ctx context.Context, text string, send func(string, bool) error) error {
	chars := []rune(text)
	for i := 0; i < len(chars); i += 6 {
		if i > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(35 * time.Millisecond):
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := send(string(chars[i:min(i+6, len(chars))]), i == 0); err != nil {
			return err
		}
	}
	return nil
}
