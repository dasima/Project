package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"unicode/utf8"
)

type wxMock func(*http.Request) (*http.Response, error)

func (m wxMock) RoundTrip(r *http.Request) (*http.Response, error) {
	return m(r)
}

func wxReply(body string) (*http.Response, error) {
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestWeChatReadOnlySync(t *testing.T) {
	const token = "fake+token=/&"
	var calls []string
	mock := wxMock(func(r *http.Request) (*http.Response, error) {
		if r.Method != "POST" || r.URL.Scheme != "https" || r.URL.Host != "api.weixin.qq.com" ||
			r.URL.Query().Get("access_token") != token || len(r.URL.Query()) != 1 ||
			r.Header.Get("Content-Type") != "application/json" {
			t.Fatal("unexpected WeChat request")
		}
		var req map[string]int
		if json.NewDecoder(r.Body).Decode(&req) != nil || req["limit"] != 100 {
			t.Fatal("bad page body")
		}
		key := fmt.Sprintf("%s/%d/%d", r.URL.Path, req["drama_id"], req["offset"])
		calls = append(calls, key)
		switch key {
		case "/wxa/sec/vod/listdramas/0/0":
			dramas := []string{
				`{"drama_id":1,"name":" 春日 ","description":"简介","producer":"制作方","audit_detail":{"status":4,"audit_time":1704038400}}`,
				`{"drama_id":2,"name":"春日","status":2}`,
				`{"drama_id":3,"name":"另一部","status":0,"audit_detail":{"status":2}}`,
			}
			for i := 4; i <= 100; i++ {
				dramas = append(dramas, fmt.Sprintf(`{"drama_id":%d,"name":"已审核","audit_detail":{"status":3}}`, i))
			}
			return wxReply(`{"errcode":0,"drama_info_list":[` + strings.Join(dramas, ",") + `]}`)
		case "/wxa/sec/vod/listmedia/1/0":
			const reason = `{"drama_id":1,"audit_detail":{"reason":" 封面问题 "}}`
			return wxReply(`{"errcode":0,"media_info_list":[` + strings.Repeat(reason+",", 99) + `{}]}`)
		case "/wxa/sec/vod/listmedia/1/100":
			return wxReply(`{"errcode":0,"media_info_list":[{"drama_id":1,"audit_detail":{"reason":"对方已开启版权保护"}}]}`)
		case "/wxa/sec/vod/listmedia/2/0", "/wxa/sec/vod/listmedia/3/0":
			return wxReply(`{"errcode":0,"media_info_list":[]}`)
		case "/wxa/sec/vod/listdramas/0/100":
			return wxReply(`{"errcode":0,"drama_info_list":[{"drama_id":101,"name":"末页","status":1}]}`)
		default:
			t.Fatalf("unexpected operation %s", key)
			return nil, nil
		}
	})
	records, err := fetchWeChatWithTransport(context.Background(), token, mock)
	if err != nil || len(records) != 101 || len(calls) != 6 {
		t.Fatalf("err=%v n=%d calls=%v", err, len(records), calls)
	}
	for _, record := range records {
		if record["status"] != "unknown" || record["checkedAt"] != "" {
			t.Fatal("audit status must never imply a protection status")
		}
	}
	first := records[0]
	if first["title"] != "春日" || first["owner"] != "制作方" || first["synopsis"] != "简介" ||
		!strings.Contains(first["note"].(string), "2024-01-01") ||
		!strings.Contains(first["source"].(string), "drama_id=1") ||
		!strings.HasSuffix(first["source"].(string), "对方已开启版权保护\n封面问题") ||
		strings.Count(first["source"].(string), "封面问题") != 1 {
		t.Fatalf("unexpected result %#v", first)
	}
	if records[1]["source"] == first["source"] || records[100]["title"] != "末页" {
		t.Fatal("lost same-title record or final page")
	}
}

func TestWeChatTruncatesAtRuneBoundary(t *testing.T) {
	w := wxReader{token: "fake", client: &http.Client{Transport: wxMock(func(*http.Request) (*http.Response, error) {
		return wxReply(`{"errcode":0,"media_info_list":[{"audit_detail":{"reason":"` + strings.Repeat("界", 3500) +
			`"}},{"audit_detail":{"reason":"著作权核实"}}]}`)
	})}}
	got, err := w.reasons(context.Background(), 1)
	if err != nil || !utf8.ValidString(got) || utf8.RuneCountInString(got) != wxReasonLimit ||
		!strings.HasPrefix(got, "著作权核实\n") || !strings.HasSuffix(got, "（审核备注已截断）") {
		t.Fatalf("incorrect truncation, err=%v length=%d", err, utf8.RuneCountInString(got))
	}
}

func TestWeChatErrorsAreSanitizedAndAtomic(t *testing.T) {
	const secret = "DO-NOT-LEAK"
	tests := map[string]wxMock{
		"network": func(r *http.Request) (*http.Response, error) { return nil, errors.New(r.URL.String()) },
		"invalid token": func(*http.Request) (*http.Response, error) {
			return wxReply(`{"errcode":40014,"errmsg":"DO-NOT-LEAK"}`)
		},
		"other api error": func(*http.Request) (*http.Response, error) {
			return wxReply(`{"errcode":10093011,"errmsg":"DO-NOT-LEAK"}`)
		},
		"redirect": func(r *http.Request) (*http.Response, error) {
			if r.URL.Host != "api.weixin.qq.com" {
				t.Fatal("redirect was followed")
			}
			resp, _ := wxReply(secret)
			resp.StatusCode = 302
			resp.Header = http.Header{"Location": []string{"https://example.org/"}}
			return resp, nil
		},
		"malformed":    func(*http.Request) (*http.Response, error) { return wxReply(secret) },
		"missing code": func(*http.Request) (*http.Response, error) { return wxReply(`{}`) },
		"unexpected media": func(r *http.Request) (*http.Response, error) {
			if strings.HasSuffix(r.URL.Path, "listdramas") {
				return wxReply(`{"errcode":0,"drama_info_list":[{"drama_id":1,"name":"甲"},{"drama_id":2,"name":"乙","status":2}]}`)
			}
			return wxReply(`{"errcode":0,"media_info_list":[{"drama_id":1,"audit_detail":{"reason":"DO-NOT-LEAK"}}]}`)
		},
	}
	for name, mock := range tests {
		t.Run(name, func(t *testing.T) {
			records, err := fetchWeChatWithTransport(context.Background(), secret, mock)
			if err == nil || strings.Contains(err.Error(), secret) || records != nil {
				t.Fatalf("unexpected error or partial results: %v %#v", err, records)
			}
		})
	}
}

func TestWeChatRejectEmptyToken(t *testing.T) {
	if rows, err := fetchWeChatWithTransport(context.Background(), " ", wxMock(func(*http.Request) (*http.Response, error) {
		t.Fatal("request sent without a token")
		return nil, nil
	})); rows != nil || err == nil {
		t.Fatal("blank token accepted")
	}
}
