// Package request validates and canonicalizes the public inference protocols.
// Callers bound the HTTP body before Parse and enforce the model's own limits.
package request

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

type Input struct {
	Model     string
	Stream    bool
	MaxTokens int
	Canonical []byte
	Estimate  int64 // Conservative input budget only. Never use as settled usage.
}

var ErrInvalid = errors.New("invalid inference request")

// Parse rejects ambiguous JSON before examining individual fields. Marshal sorts
// object keys while preserving array order, text whitespace and tool integers.
func Parse(protocol string, raw []byte) (Input, error) {
	if !utf8.Valid(raw) {
		return Input{}, ErrInvalid
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	v, err := decode(dec, 0)
	body, ok := v.(object)
	if err != nil || !ok {
		return Input{}, ErrInvalid
	}
	if _, err = dec.Token(); err != io.EOF {
		return Input{}, ErrInvalid
	}
	model, _ := body["model"].(string)
	messages, _ := body["messages"].([]any)
	if strings.TrimSpace(model) == "" || utf8.RuneCountInString(model) > 128 || len(messages) == 0 || len(messages) > 128 {
		return Input{}, ErrInvalid
	}
	in := Input{Model: model}
	if protocol != "count" {
		n, ok := integer(body["max_tokens"])
		if !ok || n < 1 || n > 65536 || !body.optionalBool("stream") {
			return Input{}, ErrInvalid
		}
		in.MaxTokens = int(n)
		in.Stream, _ = body["stream"].(bool)
		body["stream"] = in.Stream
	}
	switch protocol {
	case "chat":
		if !body.only("model", "messages", "n", "stream", "max_tokens") {
			return Input{}, ErrInvalid
		}
		if val, present := body["n"]; present {
			if n, ok := integer(val); !ok || n != 1 {
				return Input{}, ErrInvalid
			}
		}
		body["n"] = 1
		for _, item := range messages {
			m, _ := item.(object)
			if !m.only("role", "content") || !oneOf(m["role"], "user", "assistant", "system") || !text(m["content"]) {
				return Input{}, ErrInvalid
			}
		}
	case "count", "messages":
		if !native(body, messages, protocol == "count") {
			return Input{}, ErrInvalid
		}
	default:
		return Input{}, ErrInvalid
	}
	in.Canonical, err = encode(body)
	if err != nil {
		return Input{}, ErrInvalid
	}
	in.Estimate = estimate(body, messages)
	return in, nil
}

// Decode once with Token to catch duplicate keys even inside arbitrary custom
// tool schemas. All object keys are compared after decoding Unicode escapes.
func decode(d *json.Decoder, depth int) (any, error) {
	if depth > 128 {
		return nil, ErrInvalid
	}
	t, err := d.Token()
	if err != nil {
		return nil, ErrInvalid
	}
	switch t {
	case json.Delim('{'):
		m := object{}
		for d.More() {
			name, err := d.Token()
			k, ok := name.(string)
			if err != nil || !ok {
				return nil, ErrInvalid
			}
			if _, dup := m[k]; dup {
				return nil, ErrInvalid
			}
			v, err := decode(d, depth+1)
			if err != nil {
				return nil, err
			}
			m[k] = v
		}
		end, err := d.Token()
		if err != nil || end != json.Delim('}') {
			return nil, ErrInvalid
		}
		return m, nil
	case json.Delim('['):
		items := []any{}
		for d.More() {
			v, err := decode(d, depth+1)
			if err != nil {
				return nil, err
			}
			items = append(items, v)
		}
		end, err := d.Token()
		if err != nil || end != json.Delim(']') {
			return nil, ErrInvalid
		}
		return items, nil
	}
	return t, nil
}

func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	e := json.NewEncoder(&buf)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'}), nil
}

// Count UTF-8 bytes of the canonical prompt and reserve room for role markers,
// assistant prefill and the provider's client-tool template. Neither the public
// model alias nor generation controls and metadata consume this input budget.
func estimate(body object, messages []any) int64 {
	n := int64(32 + 16*len(messages))
	for _, name := range []string{"messages", "system", "tools", "tool_choice"} {
		if v, ok := body[name]; ok {
			b, _ := encode(v) // Already encodable as a field of the canonical body.
			n += int64(len(b))
		}
	}
	if tools, _ := body["tools"].([]any); len(tools) > 0 {
		n += 512 + 32*int64(len(tools))
	}
	return n
}

type object map[string]any

func (o object) only(names ...string) bool {
	if o == nil {
		return false
	}
	for key := range o {
		if !oneOf(key, names...) {
			return false
		}
	}
	return true
}

func oneOf(v any, options ...string) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	for _, option := range options {
		if s == option {
			return true
		}
	}
	return false
}

func (o object) optionalBool(key string) bool {
	v, present := o[key]
	_, ok := v.(bool)
	return !present || ok
}

func integer(v any) (int64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	x, err := n.Int64()
	return x, err == nil
}

func text(v any) bool {
	s, ok := v.(string)
	return ok && s != ""
}
