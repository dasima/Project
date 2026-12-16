package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	wxPageSize    = 100
	wxDramaLimit  = 10000
	wxMediaLimit  = 1000
	wxReasonLimit = 3000
)

type wxAudit struct {
	Status int    `json:"status"`
	Time   int64  `json:"audit_time"`
	Reason string `json:"reason"`
}

type wxDrama struct {
	ID          int64   `json:"drama_id"`
	Name        string  `json:"name"`
	Description string  `json:"description"`
	Producer    string  `json:"producer"`
	Status      int     `json:"status"`
	Audit       wxAudit `json:"audit_detail"`
}

type wxPage struct {
	Code   *int      `json:"errcode"`
	Dramas []wxDrama `json:"drama_info_list"`
	Media  []struct {
		DramaID int64   `json:"drama_id"`
		Audit   wxAudit `json:"audit_detail"`
	} `json:"media_info_list"`
}

type wxReader struct {
	client *http.Client
	token  string
}

// Use a fixed origin and two read-only operations. Never propagate http errors
// or WeChat's errmsg: both may include the access token from the request URL.
func (w wxReader) page(ctx context.Context, dramaID int64, offset int) (wxPage, error) {
	op := "listdramas"
	body := map[string]int64{"limit": wxPageSize, "offset": int64(offset)}
	if dramaID != 0 {
		op = "listmedia"
		body["drama_id"] = dramaID
	}
	data, _ := json.Marshal(body)
	endpoint := "https://api.weixin.qq.com/wxa/sec/vod/" + op + "?access_token=" + url.QueryEscape(w.token)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(data))
	if err != nil {
		return wxPage{}, errors.New("无法创建微信查询请求")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := w.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return wxPage{}, errors.New("微信同步已超时或取消，未导入本次记录")
		}
		return wxPage{}, errors.New("微信接口连接失败或超时，请检查网络后重试")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return wxPage{}, fmt.Errorf("微信接口返回 HTTP %d，请稍后重试", resp.StatusCode)
	}
	const maxBytes = 8 << 20
	payload, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil || len(payload) > maxBytes {
		return wxPage{}, errors.New("微信响应过大或读取不完整")
	}
	var result wxPage
	if json.Unmarshal(payload, &result) != nil || result.Code == nil {
		return wxPage{}, errors.New("微信接口返回的数据格式异常")
	}
	switch *result.Code {
	case 0:
	case 40001, 40014, 42001:
		return wxPage{}, errors.New("微信调用凭证无效或已过期，请使用新的 access_token")
	case 48001, 61003:
		return wxPage{}, errors.New("当前账号缺少微信短剧媒资查询权限，请核对小程序类目及授权范围")
	case 45009, 45011, 10093023:
		return wxPage{}, errors.New("微信接口调用已达限制，请稍后重试")
	default:
		return wxPage{}, fmt.Errorf("微信 %s 查询失败，错误码 %d", op, *result.Code)
	}
	if len(result.Dramas) > wxPageSize || len(result.Media) > wxPageSize {
		return wxPage{}, errors.New("微信返回的记录数超过分页上限")
	}
	return result, nil
}

func (w wxReader) reasons(ctx context.Context, id int64) (string, error) {
	seen := make(map[string]bool)
	var priority, other []string
	for offset := 0; ; offset += wxPageSize {
		page, err := w.page(ctx, id, offset)
		if err != nil {
			return "", fmt.Errorf("获取剧目 %d 的审核备注失败，%w", id, err)
		}
		if offset+len(page.Media) > wxMediaLimit {
			return "", fmt.Errorf("剧目 %d 超过单次 %d 集的查询上限，请分批导入", id, wxMediaLimit)
		}
		for _, media := range page.Media {
			if media.DramaID != 0 && media.DramaID != id {
				return "", fmt.Errorf("剧目 %d 的媒资归属不一致，已停止同步", id)
			}
			reason := strings.TrimSpace(strings.ReplaceAll(media.Audit.Reason, "\r\n", "\n"))
			if reason == "" || seen[reason] {
				continue
			}
			seen[reason] = true
			if strings.Contains(reason, "版权") || strings.Contains(reason, "著作权") {
				priority = append(priority, reason)
			} else {
				other = append(other, reason)
			}
		}
		if len(page.Media) < wxPageSize {
			break
		}
	}
	// Preserve complete original remarks where possible, including their order
	// within each priority group. A keyword never changes a protection status.
	const marker = "…（审核备注已截断）"
	var joined strings.Builder
	for _, reason := range append(priority, other...) {
		if joined.Len() > 0 {
			joined.WriteByte('\n')
		}
		joined.WriteString(reason)
		if utf8.RuneCountInString(joined.String()) > wxReasonLimit {
			return string([]rune(joined.String())[:wxReasonLimit-utf8.RuneCountInString(marker)]) + marker, nil
		}
	}
	return joined.String(), nil
}

func fetchWeChat(ctx context.Context, token string) ([]map[string]any, error) {
	return fetchWeChatWithTransport(ctx, token, http.DefaultTransport)
}

func fetchWeChatWithTransport(ctx context.Context, token string, transport http.RoundTripper) ([]map[string]any, error) {
	token = strings.TrimSpace(token)
	if token == "" || len(token) > 2048 || strings.ContainsAny(token, " \r\n\t") {
		return nil, errors.New("请提供有效的微信 access_token")
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	w := wxReader{token: token, client: &http.Client{
		Transport: transport, Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	records := make([]map[string]any, 0)
	seen := make(map[int64]bool)
	for offset := 0; ; offset += wxPageSize {
		page, err := w.page(ctx, 0, offset)
		if err != nil {
			return nil, err
		}
		if offset+len(page.Dramas) > wxDramaLimit {
			return nil, fmt.Errorf("已提交剧目超过单次 %d 部的查询上限，请分批导入", wxDramaLimit)
		}
		for _, drama := range page.Dramas {
			title := strings.TrimSpace(drama.Name)
			if drama.ID <= 0 || title == "" {
				return nil, errors.New("微信返回了缺少剧目编号或名称的记录，已停止同步")
			}
			if seen[drama.ID] {
				return nil, errors.New("微信分页返回了重复的剧目编号，请稍后重试")
			}
			seen[drama.ID] = true
			source := fmt.Sprintf("微信小程序提审记录（drama_id=%d）", drama.ID)
			// Top-level status and audit_detail.status have different enums.
			if drama.Status == 2 || drama.Audit.Status == 2 || drama.Audit.Status == 4 {
				reasons, err := w.reasons(ctx, drama.ID)
				if err != nil {
					return nil, err
				}
				if reasons != "" {
					source += "\n剧集审核备注\n" + reasons
				}
			}
			note := "版权保护状态需另行核实"
			if drama.Audit.Time > 0 {
				date := time.Unix(drama.Audit.Time, 0).In(time.FixedZone("CST", 8*3600)).Format("2006-01-02")
				note = "剧目审核日期 " + date + "，" + note
			}
			records = append(records, map[string]any{
				"title": title, "aliases": []string{}, "synopsis": strings.TrimSpace(drama.Description),
				"owner": strings.TrimSpace(drama.Producer), "source": source, "note": note,
				"status": "unknown", "checkedAt": "",
			})
		}
		if len(page.Dramas) < wxPageSize {
			return records, nil
		}
	}
}
