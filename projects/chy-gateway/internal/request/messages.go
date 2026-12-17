package request

import "encoding/json"

func native(o object, messages []any, count bool) bool {
	if count {
		if !o.only("model", "messages", "system", "tools", "tool_choice", "thinking") {
			return false
		}
	} else if !o.only("model", "messages", "system", "tools", "tool_choice", "thinking", "max_tokens", "stream",
		"metadata", "temperature", "top_p", "top_k", "stop_sequences") || !generationOptions(o) {
		return false
	}
	for _, v := range messages {
		m, _ := v.(object)
		role, _ := m["role"].(string)
		if !m.only("role", "content") || !oneOf(role, "user", "assistant") || !content(role, m["content"]) {
			return false
		}
	}
	if v, ok := o["system"]; ok && !content("system", v) {
		return false
	}
	if v, ok := o["tools"]; ok {
		tools, ok := v.([]any)
		if !ok {
			return false
		}
		for _, t := range tools {
			to, _ := t.(object)
			if !clientTool(to) {
				return false
			}
		}
	}
	if v, ok := o["tool_choice"]; ok {
		c, _ := v.(object)
		if !c.only("type", "name", "disable_parallel_tool_use") || !oneOf(c["type"], "auto", "any", "none", "tool") || !c.optionalBool("disable_parallel_tool_use") {
			return false
		}
		name, present := c["name"]
		if c["type"] == "tool" && !text(name) || c["type"] != "tool" && present {
			return false
		}
	}
	if v, ok := o["thinking"]; ok {
		t, _ := v.(object)
		switch t["type"] {
		case "disabled", "adaptive":
			if !t.only("type") {
				return false
			}
		case "enabled":
			budget, ok := integer(t["budget_tokens"])
			if !ok || budget < 1024 || !t.only("type", "budget_tokens") {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func generationOptions(o object) bool {
	for _, key := range []string{"temperature", "top_p"} {
		if v, present := o[key]; present {
			n, ok := v.(json.Number)
			if !ok {
				return false
			}
			value, err := n.Float64()
			if err != nil || value < 0 || value > 1 {
				return false
			}
			o[key] = value
		}
	}
	if v, present := o["top_k"]; present {
		if n, ok := integer(v); !ok || n < 0 {
			return false
		}
	}
	if v, present := o["metadata"]; present {
		m, _ := v.(object)
		if !m.only("user_id") || !text(m["user_id"]) {
			return false
		}
	}
	if v, present := o["stop_sequences"]; present {
		stops, ok := v.([]any)
		if !ok {
			return false
		}
		for _, s := range stops {
			if !text(s) {
				return false
			}
		}
	}
	return true
}

// Only custom tools with a client-defined argument schema may be advertised.
// Reject all provider-owned tool types, including future billable variants.
func clientTool(t object) bool {
	schema, _ := t["input_schema"].(object)
	if !t.only("name", "description", "input_schema", "type", "cache_control") || !text(t["name"]) ||
		schema["type"] != "object" || !cacheOK(t) {
		return false
	}
	if v, ok := t["type"]; ok && v != "custom" {
		return false
	}
	if v, ok := t["description"]; ok {
		if _, ok := v.(string); !ok {
			return false
		}
	}
	return true
}

func cacheOK(o object) bool {
	raw, present := o["cache_control"]
	if !present {
		return true
	}
	cache, _ := raw.(object)
	ttl, hasTTL := cache["ttl"]
	return cache.only("type", "ttl") && cache["type"] == "ephemeral" && (!hasTTL || oneOf(ttl, "5m", "1h"))
}

// System and nested tool-result arrays accept text blocks only. Tool argument
// objects remain application data and are never interpreted as protocol blocks.
func content(role string, v any) bool {
	if s, ok := v.(string); ok {
		return s != "" || role == "tool_result"
	}
	parts, ok := v.([]any)
	if !ok || len(parts) == 0 {
		return false
	}
	for _, item := range parts {
		p, _ := item.(object)
		if !cacheOK(p) || !block(role, p) {
			return false
		}
	}
	return true
}

func block(role string, p object) bool {
	switch p["type"] {
	case "text":
		return p.only("type", "text", "cache_control") && text(p["text"])
	case "tool_use":
		_, args := p["input"].(object)
		return role == "assistant" && p.only("type", "id", "name", "input", "cache_control") &&
			text(p["id"]) && text(p["name"]) && args
	case "tool_result":
		return role == "user" && p.only("type", "tool_use_id", "content", "is_error", "cache_control") &&
			text(p["tool_use_id"]) && p.optionalBool("is_error") && content("tool_result", p["content"])
	case "thinking":
		_, hasText := p["thinking"].(string)
		return role == "assistant" && p.only("type", "thinking", "signature") && hasText && text(p["signature"])
	case "redacted_thinking":
		return role == "assistant" && p.only("type", "data") && text(p["data"])
	default:
		return false
	}
}
