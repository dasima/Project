package request

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

const msg = `{"role":"user","content":"你好"}`
const base = `{"model":"chy-mock","messages":[` + msg + `]`
const chat = base + `,"max_tokens":128}`

func accepted(t *testing.T, proto, payload string) Input {
	t.Helper()
	got, err := Parse(proto, []byte(payload))
	if err != nil || !json.Valid(got.Canonical) || got.Estimate <= 0 {
		t.Fatalf("%s should accept %s, got %v", proto, payload, err)
	}
	return got
}

func reject(t *testing.T, proto, payload string) {
	t.Helper()
	got, err := Parse(proto, []byte(payload))
	if !errors.Is(err, ErrInvalid) || got.Canonical != nil {
		t.Fatalf("%s accepted invalid input %s: %s", proto, payload, got.Canonical)
	}
}

func TestOpenAPIRequests(t *testing.T) {
	raw, err := os.ReadFile("../../spec/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Paths map[string]struct {
			Post struct {
				RequestBody struct {
					Content map[string]struct{ Example json.RawMessage }
				}
			}
		}
	}
	if err = json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for path, protocol := range map[string]string{"/v1/chat/completions": "chat", "/v1/messages": "messages", "/v1/messages/count_tokens": "count"} {
		sample := doc.Paths[path].Post.RequestBody.Content["application/json"].Example
		got := accepted(t, protocol, string(sample))
		if (got.MaxTokens == 0) != (protocol == "count") {
			t.Fatalf("wrong output limit for %s", path)
		}
	}
}

func TestCanonicalChat(t *testing.T) {
	a := accepted(t, "chat", chat)
	b := accepted(t, "chat", ` { "n":1,"stream":false,"max_tokens":128, "messages":[{"content":"\u4f60\u597d","role":"user"}],"model":"chy-mock"} `)
	if a.Model != "chy-mock" || a.MaxTokens != 128 || a.Stream || !bytes.Equal(a.Canonical, b.Canonical) || a.Estimate != b.Estimate {
		t.Fatalf("%s != %s", a.Canonical, b.Canonical)
	}
	if string(a.Canonical) != `{"max_tokens":128,"messages":[{"content":"你好","role":"user"}],"model":"chy-mock","n":1,"stream":false}` {
		t.Fatal(string(a.Canonical))
	}
	changed := accepted(t, "chat", strings.Replace(chat, "你好", " 你好", 1))
	if bytes.Equal(a.Canonical, changed.Canonical) || changed.Estimate != a.Estimate+1 {
		t.Fatal("content whitespace changed")
	}
	control := accepted(t, "chat", base+`,"max_tokens":65536,"stream":true}`)
	if !control.Stream || control.MaxTokens != 65536 || control.Estimate != a.Estimate {
		t.Fatal("generation controls changed input estimate")
	}
	long := accepted(t, "chat", strings.Replace(chat, "你好", "你好中", 1))
	if long.Estimate != a.Estimate+3 {
		t.Fatal("budget must count UTF-8 bytes")
	}
}

func TestRejectAmbiguousAndInvalidInput(t *testing.T) {
	reject(t, "other", chat)
	for _, s := range []string{"", "{", "[]", "null", "{}", "{abc:0}", chat + chat, chat + " garbage", chat + " \xff",
		strings.Replace(chat, "你好", "\xff", 1), base + `}`,
		base + `,"model":"other","max_tokens":10}`, base + `,"mo\u0064el":"other","max_tokens":10}`,
		strings.Replace(chat, `"content":`, `"content":"first","content":`, 1),
		strings.Replace(chat, `"model"`, `"Model"`, 1),
		strings.Replace(chat, `"chy-mock"`, `null`, 1),
		strings.Replace(chat, `"chy-mock"`, `""`, 1),
		strings.Replace(chat, "chy-mock", strings.Repeat("模", 129), 1),
		strings.Replace(chat, msg, "", 1), strings.Replace(chat, msg, strings.Repeat(msg+",", 128)+msg, 1),
		strings.Repeat("[", 135) + strings.Repeat("]", 135),
		`{"model":"x","messages":[]}`, `{"x":[`, `{"x":[0 1]}`, `{"x":1`,
	} {
		reject(t, "chat", s)
	}
	for _, extra := range []string{`"n":0`, `"n":null`, `"n":2`, `"n":1.3`, `"Stream":true`, `"stream":null`, `"stream":"false"`,
		`"temperature":0`, `"stream_options":{}`, `"tools":[]`, `"url":"https://example.invalid"`, `"project_id":"other"`} {
		reject(t, "chat", base+`,"max_tokens":1,`+extra+`}`)
	}
	for _, limit := range []string{"-1", "0", "65537", "1.5", "null", "true", `"1"`, "9223372036854775808"} {
		reject(t, "chat", base+`,"max_tokens":`+limit+`}`)
	}
	for _, m := range []string{`null`, `{"role":"tool","content":"x"}`, `{"role":"user","content":"x","file":1}`, `{"role":"user","content":null}`, `{"role":"user","content":""}`, `{"role":"user","content":[{"type":"image"}]}`} {
		reject(t, "chat", strings.Replace(chat, msg, m, 1))
	}
}

const tools = `"tools":[{"type":"custom","name":"get_menu","description":"查菜单","input_schema":{"type":"object","properties":{"canteen":{"type":"string"}}},"cache_control":{"type":"ephemeral","ttl":"1h"}}]`

func TestNativeToolRoundTrip(t *testing.T) {
	raw := `{"model":"chy-claude","system":[{"type":"text","text":"帮用户查菜单","cache_control":{"type":"ephemeral"}}],"messages":[` + msg + `,
	{"role":"assistant","content":[{"type":"thinking","thinking":"","signature":"signed"},{"type":"redacted_thinking","data":"masked"},{"type":"tool_use","id":"call1","name":"get_menu","input":{"canteen":"A","ticket":9007199254740993}}]},
	{"role":"user","content":[{"type":"tool_result","tool_use_id":"call1","is_error":false,"content":[{"type":"text","text":"青菜"}]}]}],` + tools + `,"tool_choice":{"type":"tool","name":"get_menu","disable_parallel_tool_use":true},"thinking":{"type":"enabled","budget_tokens":1024}`
	count := accepted(t, "count", raw+"}")
	if count.Stream || count.MaxTokens != 0 || strings.Contains(string(count.Canonical), `"stream"`) || !strings.Contains(string(count.Canonical), "9007199254740993") {
		t.Fatal(string(count.Canonical))
	}
	full := accepted(t, "messages", raw+`,"max_tokens":4096,"temperature":0.5,"top_p":1.0,"top_k":0,"metadata":{"user_id":"u"},"stop_sequences":["end"],"stream":true}`)
	if !full.Stream || full.Estimate != count.Estimate || full.Estimate < 512+int64(len("青菜")) {
		t.Fatal("input estimates must not depend on generation options")
	}
	basic := accepted(t, "messages", chat)
	if !strings.Contains(string(basic.Canonical), `"stream":false`) || strings.Contains(string(basic.Canonical), `"n":`) {
		t.Fatal(string(basic.Canonical))
	}
	tool := accepted(t, "messages", base+`,"max_tokens":128,`+tools+`}`)
	if tool.Estimate < basic.Estimate+512+int64(len("get_menu")) {
		t.Fatal("tool schema missing from input estimate")
	}
	accepted(t, "messages", base+`,"max_tokens":1,"thinking":{"type":"disabled"},"tool_choice":{"type":"auto"}}`)
	accepted(t, "messages", base+`,"max_tokens":1,"thinking":{"type":"adaptive"},"system":"ok","tools":[]}`)
}

func TestNativeInvalidFields(t *testing.T) {
	for _, field := range []string{`"stream":false`, `"max_tokens":1`, `"top_k":0`, `"metadata":{"user_id":"a"}`, `"temperature":0.1`} {
		reject(t, "count", base+","+field+"}")
	}
	for _, field := range []string{
		`"n":1`, `"temperature":1.1`, `"top_p":-1`, `"temperature":"0.3"`, `"top_k":1.2`, `"metadata":null`, `"metadata":{"user_id":"a","tenant_id":"b"}`,
		`"stop_sequences":[null]`, `"stop_sequences":"x"`, `"system":[]`, `"system":[{"type":"tool_result","content":"","tool_use_id":"x"}]`,
		`"tools":null`, `"tools":[null]`, `"tools":[{"name":"web_search","type":"web_search_20250305","input_schema":{"type":"object"}}]`,
		`"tools":[{"name":"x","input_schema":{"type":"array"}}]`, `"tools":[{"name":"x","input_schema":{"type":"object","type":"object"}}]`,
		`"tools":[{"name":"x","description":1,"input_schema":{"type":"object"}}]`, `"mcp_servers":[]`,
		`"tool_choice":{"type":"auto","name":"x"}`, `"tool_choice":{"type":"tool"}`, `"tool_choice":{"type":"bogus"}`,
		`"thinking":{"type":"enabled","budget_tokens":1000}`, `"thinking":{"type":"adaptive","budget_tokens":1024}`, `"thinking":{"type":"unknown"}`,
	} {
		reject(t, "messages", base+`,"max_tokens":2048,`+field+`}`)
	}
	for _, m := range []string{
		`{"role":"system","content":"x"}`, `{"role":"user","content":null}`, `{"role":"assistant","content":[]}`,
		`{"role":"user","content":[{"type":"image","source":{}}]}`, `{"role":"assistant","content":[{"type":"server_tool_use"}]}`,
		`{"role":"user","content":[{"type":"tool_use","id":"x","name":"fn","input":{}}]}`,
		`{"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":[{"type":"image"}]}]}`,
		`{"role":"assistant","content":[{"type":"tool_use","id":"x","name":"fn","input":{"a":1,"a":2}}]}`,
		`{"role":"user","content":[{"type":"text","text":"x","cache_control":{"type":"ephemeral","ttl":"1d"}}]}`,
	} {
		reject(t, "messages", strings.Replace(chat, msg, m, 1))
	}
}

func FuzzParse(f *testing.F) {
	f.Add("chat", chat)
	f.Add("messages", base+`,"max_tokens":2,`+tools+"}")
	f.Add("count", base+"}")
	f.Fuzz(func(t *testing.T, protocol, raw string) {
		a, err := Parse(protocol, []byte(raw))
		if err != nil {
			return
		}
		b, err := Parse(protocol, a.Canonical)
		if err != nil || !bytes.Equal(a.Canonical, b.Canonical) || a.Estimate != b.Estimate {
			t.Fatalf("unstable normalization %s", a.Canonical)
		}
	})
}
