package search

import (
	"context"
	"net/http"
	"testing"
)

func TestModelAdvice(t *testing.T) {
	e := &Engine{endpoint: "https://example.invalid", client: &http.Client{Transport: mockTransport(func(r *http.Request) (*http.Response, error) {
		return mockJSON(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": `{"result":"offtopic"}`}}}}), nil
	})}}
	t.Setenv("SUPPORT_QA_MODEL", "qa-mock")
	if e.Audit(context.Background(), "怎么充值？", "请检查播放进度。") != "疑似答非所问" {
		t.Fatal("invalid advice")
	}
	if e.Audit(context.Background(), "账户 1234567", "请检查。") != "跳过外发" {
		t.Fatal("sensitive input")
	}
}
