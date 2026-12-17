package provider

// Keep the allowlist and dispatch table in a single, stable order. The offline
// mock never participates in production discovery or HTTP dispatch.
var production = [...]struct {
	name           string
	implementation adapter
}{
	{"deepseek", deepSeek},
	{"openai", openAI},
	{"anthropic", anthropicAdapter{}},
	{"qwen", qwen},
	{"minimax", miniMax},
	{"xai", xAI},
}

func lookupAdapter(name string) (adapter, bool) {
	for _, entry := range production {
		if entry.name == name {
			return entry.implementation, true
		}
	}
	return nil, false
}

// ProductionProviders returns a fresh slice so callers cannot change the allowlist.
func ProductionProviders() []string {
	names := make([]string, len(production))
	for i, entry := range production {
		names[i] = entry.name
	}
	return names
}
