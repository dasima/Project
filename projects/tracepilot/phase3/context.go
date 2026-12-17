package phase3

import (
	"encoding/json"
	"errors"
	"strings"

	"tracepilot/phase1"
)

type ContextStats struct {
	Before  int  `json:"before_bytes"`
	After   int  `json:"after_bytes"`
	Limit   int  `json:"limit_bytes"`
	Reduced int  `json:"reduced_items"`
	Memory  bool `json:"memory_included"`
}

func size(v phase1.Request) (int, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return 0, errors.New("上下文无法编码，请检查工具声明")
	}
	return len(b), nil
}

// Pack 按 JSON 字节计量。先压缩低优先级文本，再去掉旧摘要，保留本轮全部调用配对。
// 超长且无法安全缩小时让任务显式失败，防止破坏协议或截掉问题。
func Pack(req phase1.Request, memory string, limit int) (phase1.Request, ContextStats, error) {
	req.Messages = append([]phase1.Message{}, req.Messages...)
	stats := ContextStats{Limit: limit, Memory: memory != ""}
	if len(req.Messages) < 2 {
		return req, stats, errors.New("缺少问题")
	}
	question := req.Messages[1].Content
	if memory != "" {
		req.Messages[1].Content = question + "\n[上一次已核验的会话摘要，仅供参考，必须重新查证] " + memory
	}
	before, err := size(req)
	if err != nil {
		return req, stats, err
	}
	stats.Before, stats.After = before, before
	// 一条回填可能经过多轮裁剪，按消息和证据在其中的位置只计一次。
	reduced := map[[2]int]bool{}
	for _, capChars := range []int{300, 140, 64} {
		if stats.After <= limit {
			break
		}
		for i, msg := range req.Messages {
			if msg.Role != "tool" {
				continue
			}
			var data phase1.ToolResult
			if json.Unmarshal([]byte(msg.Content), &data) != nil {
				return req, stats, errors.New("工具回填格式错误")
			}
			for k, item := range data.Items {
				chars := []rune(item.Text)
				if len(chars) <= capChars {
					continue
				}
				// 日志和跨度保留影响判断的结构化字段。K 保留开头的来源、版本和章节。
				text := string(chars[:capChars]) + "…"
				if !strings.HasPrefix(item.ID, "K") {
					var fields []string
					for _, word := range strings.Fields(item.Text) {
						key, _, _ := strings.Cut(word, "=")
						switch key {
						case "span", "status", "elapsed_ms", "duration_ms", "first_byte", "provider", "phase", "upstream_timeout", "pool_wait_timeout":
							if len(word) <= 80 {
								fields = append(fields, word)
							}
						}
					}
					if len(fields) > 0 {
						text = strings.Join(fields, " ") + " …"
					}
				}
				data.Items[k].Text = text
				data.Truncated = true
				reduced[[2]int{i, k}] = true
			}
			b, _ := json.Marshal(data)
			req.Messages[i].Content = string(b)
		}
		stats.After, err = size(req)
		if err != nil {
			return req, stats, err
		}
	}
	stats.Reduced = len(reduced)
	if stats.After > limit && memory != "" {
		req.Messages[1].Content = question
		stats.Memory = false
		stats.After, err = size(req)
		if err != nil {
			return req, stats, err
		}
	}
	if stats.After > limit {
		return req, stats, errors.New("上下文超出预算，保留调用配对后仍无法容纳")
	}
	return req, stats, nil
}
