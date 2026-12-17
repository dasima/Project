package provider

import (
	"errors"
	"net/http"
	"strings"
	"testing"
)

func TestQwenWorkspaceRoute(t *testing.T) {
	for _, label := range []string{"a", "ws-1234", strings.Repeat("0", 63)} {
		a := account("qwen")
		a.QwenWorkspace = label
		client := fixture(t, chatResult, func(req *http.Request, _ document) {
			want := "https://" + label + ".cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions"
			if req.URL.String() != want {
				t.Fatalf("unexpected Qwen URL %q", req.URL)
			}
		})
		if _, err := Call(t.Context(), client, a, request("chat", false), func([]byte) error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCompatibleInvalidRoutesDoNotDispatch(t *testing.T) {
	client := &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		t.Fatal("invalid request reached the network")
		return nil, nil
	})}
	for _, vendor := range []string{"qwen", "minimax", "xai", "deepseek"} {
		for _, protocol := range []string{"messages", "count"} {
			if _, _, err := execute(client, vendor, request(protocol, false)); !errors.Is(err, ErrInvalidRequest) {
				t.Fatalf("%s with %s: %v", vendor, protocol, err)
			}
		}
		for _, label := range []string{"bad.id", "-label", "label-", "TEST", "a/b", "a@b", "id:123", "a?b", "a\n", strings.Repeat("a", 64), "valid-label"} {
			if vendor == "qwen" && label == "valid-label" {
				continue
			}
			a := account(vendor)
			a.QwenWorkspace = label
			_, err := Call(t.Context(), client, a, request("chat", false), func([]byte) error { return nil })
			if !errors.Is(err, ErrUnavailable) {
				t.Fatalf("%s/%q: %v", vendor, label, err)
			}
		}
	}
}

func TestCompatibleProviderPayloads(t *testing.T) {
	const msg = `{"choices":[{"message":{"role":"assistant","content":"hi","reasoning_content":"private"},"finish_reason":"stop"}]`
	const sse = `{"choices":[{"delta":{"role":"assistant","content":"hi","reasoning_content":"private"},"finish_reason":"stop"}]`
	for _, tc := range []struct {
		name, vendor, fields string
		output               int64
		want                 error
	}{
		{"minimax-base", "minimax", `"base_resp":{"status_code":0},"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}`, 2, nil},
		{"minimax-error", "minimax", `"base_resp":{"status_code":2013,"status_msg":"private"},"usage":{"prompt_tokens":3,"completion_tokens":2}`, 0, ErrUpstream},
		{"qwen-filtered-error", "qwen", `"error":{"message":"private","type":"invalid_request_error"}`, 0, ErrUpstream},
		{"qwen-null-error", "qwen", `"error":null,"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}`, 2, nil},
		{"xai-separate-reasoning", "xai", `"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":9,"completion_tokens_details":{"reasoning_tokens":4}}`, 6, nil},
		{"xai-included-reasoning", "xai", `"usage":{"prompt_tokens":3,"completion_tokens":6,"total_tokens":9,"completion_tokens_details":{"reasoning_tokens":4}}`, 6, nil},
		{"xai-inconsistent", "xai", `"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":7,"completion_tokens_details":{"reasoning_tokens":4}}`, 0, ErrUsage},
		{"xai-missing-total", "xai", `"usage":{"prompt_tokens":3,"completion_tokens":2,"completion_tokens_details":{"reasoning_tokens":4}}`, 0, ErrUsage},
		{"xai-negative-reasoning", "xai", `"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5,"completion_tokens_details":{"reasoning_tokens":-2}}`, 0, ErrUsage},
		{"xai-overflow", "xai", `"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":9007199254740992,"completion_tokens_details":{"reasoning_tokens":9007199254740987}}`, 0, ErrUsage},
		{"other-vendors-stay-strict", "qwen", `"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":9,"completion_tokens_details":{"reasoning_tokens":4}}`, 0, ErrUsage},
		{"missing-usage", "minimax", `"usage":null`, 0, ErrUsage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, stream := range []bool{false, true} {
				data := msg + "," + tc.fields + "}"
				if stream {
					data = "data: " + sse + "," + tc.fields + "}\n\n" + end
				}
				u, out, err := execute(fixture(t, data, nil), tc.vendor, request("chat", stream))
				if !errors.Is(err, tc.want) || strings.Contains(out, "private") || strings.Contains(out, "reasoning") {
					t.Fatalf("stream=%t: unexpected result %v, %s", stream, err, out)
				}
				if tc.want != nil {
					if u.Known || strings.Contains(out, `"usage"`) || (tc.want == ErrUpstream && out != "") {
						t.Fatalf("invalid response accepted: %+v %s", u, out)
					}
				} else if u != (Usage{3, tc.output, true}) || strings.Count(out, `"usage"`) != 1 || !strings.Contains(out, `"content":"hi"`) {
					t.Fatalf("incorrect normalized response: %+v %s", u, out)
				}
			}
		})
	}
}
