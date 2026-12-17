package model

import (
	"encoding/json"
	"strings"
	"testing"
	"tracepilot/phase1"
	"tracepilot/phase2"
)

func TestSnapshotUsesConnectorContract(t *testing.T) {
	for _, in := range []struct{ name, args string }{
		{"list_changes", `{"kind":"all","limit":1,"command":"anything"}`},
		{"list_changes", `{"kind":"all","limit":1,"limit":2}`},
		{"query_metrics", `{"metric":"http_5xx_ratio","group_by":"service","step_seconds":1}`},
	} {
		a := phase2.Action{Name: in.name, Call: phase1.ToolCall{Type: "function", Function: phase1.Function{Name: in.name, Arguments: in.args}}}
		if r := snapshot(phase2.Run{Input: phase2.Input{Case: "release"}}, a); r.OK || r.Code != "INVALID_ARGUMENTS" {
			t.Fatal(in, r)
		}
	}
	items := []phase1.Item{{Text: "[abc@v1#1] a"}, {Text: "[abc@v1#2] b"}}
	label(items, map[string]phase1.Item{"K1": {ID: "K1", Text: items[0].Text}}, "K")
	if items[0].ID != "K1" || items[1].ID != "K2" {
		t.Fatal(items)
	}
	rep := phase1.Report{Status: "hypothesis", Summary: "header Authorization: Bearer sample", Refs: []string{"L1", "T1"}, NextCheck: "核对延迟", Alternatives: []string{}}
	raw := cleanContent(string(pack(rep)))
	if !json.Valid([]byte(raw)) || strings.Contains(raw, "sample") {
		t.Fatal("脱敏破坏了 JSON 或保留了敏感信息")
	}
	data := map[string]phase1.Item{"L1": {TraceID: "a", Text: samples["timeout"].Log}, "T1": {TraceID: "a", Text: samples["timeout"].Span}}
	if _, err := verify(raw, data, "b"); err == nil {
		t.Fatal("证据不属于选定请求")
	}
}
