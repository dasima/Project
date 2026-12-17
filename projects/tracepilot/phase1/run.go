package phase1

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

//go:embed prompt.txt
var systemPrompt string

const (
	maxRounds = 5
	maxCalls  = 6
	maxBatch  = 2
)

// Run 是第一阶段的阅读起点。每次提问有独立历史，不跨用户保存状态。
// 无论使用模拟回复还是真实模型，都经过相同的工具分派与报告检查。
func Run(ctx context.Context, model Model, f Fixture) (Lesson, error) {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	// ① 首轮只发角色指令、问题、工具定义。快照由本地 Go 函数持有。
	lesson := Lesson{Question: f.Question}
	messages := []Message{{Role: "system", Content: systemPrompt}, {Role: "user", Content: f.Question}}
	allowed := map[string]bool{}
	if f.Selected != "" {
		allowed[f.Selected] = true
	}
	observed := map[string]Item{}
	seenCalls := map[string]bool{}

	for round := 1; round <= maxRounds; round++ {
		if err := ctx.Err(); err != nil {
			return lesson, err
		}
		req := Request{Model: model.ModelName(), Messages: slices.Clone(messages), Tools: json.RawMessage(toolSchemas), ToolChoice: "auto"}
		reply, err := model.Complete(ctx, req)
		if err != nil {
			return lesson, fmt.Errorf("第 %d 轮模型调用失败: %w", round, err)
		}
		if err := ctx.Err(); err != nil {
			return lesson, err
		}
		lesson.Rounds = append(lesson.Rounds, Round{Request: req, Reply: reply})
		turn := &lesson.Rounds[len(lesson.Rounds)-1]
		msg := reply.Message
		if msg.Role != "assistant" || msg.ToolCallID != "" {
			return lesson, errors.New("预期收到 assistant 消息")
		}

		// ② 模型结束本轮有两种正常路径。stop 表示它要交报告，程序仍须验证。
		if reply.FinishReason == "stop" && len(msg.ToolCalls) == 0 {
			report, err := checkReport(msg.Content, observed, f.Selected)
			if err != nil {
				return lesson, fmt.Errorf("第 %d 轮报告不合格: %w", round, err)
			}
			lesson.Report = report
			return lesson, nil
		}
		if reply.FinishReason != "tool_calls" || len(msg.ToolCalls) == 0 {
			return lesson, errors.New("本轮没有完整的工具调用或最终报告")
		}
		if round == maxRounds {
			return lesson, errors.New("已达到 5 轮模型请求上限，停止执行新工具")
		}
		if err := checkBatch(msg.ToolCalls, seenCalls); err != nil {
			return lesson, err
		}

		// ③ 保存原始 assistant 消息。同批调用只看本轮开始前的授权范围。
		// 本地操作是内存读取，按顺序执行即可。新获得的请求号在下一轮才可用。
		messages = append(messages, msg)
		for _, call := range msg.ToolCalls {
			result := runTool(f, call, allowed)
			data, err := json.Marshal(result)
			if err != nil {
				return lesson, err
			}
			// ④ 每个调用（包括失败）恰好回填一次。关联键是 ID，不能靠函数名匹配。
			back := Message{Role: "tool", ToolCallID: call.ID, Content: string(data)}
			messages = append(messages, back)
			turn.Results = append(turn.Results, back)
			for _, item := range result.Items {
				if prior, ok := observed[item.ID]; ok && prior != item {
					return lesson, errors.New("同一证据编号对应了不同内容")
				}
				observed[item.ID] = item
			}
		}
		for _, item := range observed {
			if strings.HasPrefix(item.ID, "L") && item.TraceID != "" {
				allowed[item.TraceID] = true
			}
		}
		// 下一轮会发回新增的 assistant + tool 消息，模型据此继续查证或作答。
	}
	return lesson, errors.New("模型请求预算耗尽")
}

// 先核对整批编号与预算，避免执行了一半才发现第二个 ID 无效。
func checkBatch(calls []ToolCall, seen map[string]bool) error {
	if len(calls) > maxBatch || len(seen)+len(calls) > maxCalls {
		return errors.New("单轮上限为 2 个工具，每个任务最多 6 次工具调用")
	}
	for _, call := range calls {
		if strings.TrimSpace(call.ID) == "" || len(call.ID) > 256 || seen[call.ID] {
			return errors.New("工具调用 ID 缺失、过长或重复")
		}
		if len(call.Function.Arguments) > 4096 {
			return errors.New("工具参数超过 4 KiB")
		}
		seen[call.ID] = true
	}
	return nil
}
