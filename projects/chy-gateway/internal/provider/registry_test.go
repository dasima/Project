package provider

import (
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestProductionRegistry(t *testing.T) {
	want := []string{"deepseek", "openai", "anthropic", "qwen", "minimax", "xai"}
	names := ProductionProviders()
	if !slices.Equal(names, want) {
		t.Fatalf("unexpected provider set or order: %v", names)
	}
	names[0] = "mock"
	if !slices.Equal(ProductionProviders(), want) {
		t.Fatal("modifying returned names changed the registry")
	}
	for _, name := range want {
		if adapter, ok := lookupAdapter(name); !ok || adapter == nil {
			t.Fatalf("missing adapter for %s", name)
		}
	}
	for _, name := range []string{"mock", "", "OPENAI", "https://api.example.invalid"} {
		if _, ok := lookupAdapter(name); ok {
			t.Fatalf("unexpected production adapter %q", name)
		}
	}
}

func TestAdapterReferenceHeaders(t *testing.T) {
	for _, name := range ProductionProviders() {
		t.Run(name, func(t *testing.T) {
			want := "chat-123"
			if name == "anthropic" {
				want = "native-123"
			}
			for _, invalid := range []bool{false, true} {
				headers := http.Header{"X-Request-Id": {"chat-123"}, "Request-Id": {"native-123"}}
				if invalid {
					headers.Set("X-Request-Id", "unsafe\nheader")
					headers.Set("Request-Id", strings.Repeat("a", 129))
				}
				client := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
					defer r.Body.Close()
					return &http.Response{StatusCode: http.StatusTooManyRequests, Header: headers, Body: io.NopCloser(strings.NewReader(""))}, nil
				})}
				var refs []string
				req := request("chat", false)
				req.OnReference = func(ref string) { refs = append(refs, ref) }
				_, _, err := execute(client, name, req)
				if !errors.Is(err, ErrUpstream) {
					t.Fatalf("expected upstream error, got %v", err)
				}
				if invalid && len(refs) != 0 || !invalid && !slices.Equal(refs, []string{want}) {
					t.Fatalf("invalid=%t: unexpected references %q", invalid, refs)
				}
			}
		})
	}
}
