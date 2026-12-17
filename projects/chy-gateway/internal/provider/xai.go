package provider

var xAI = compatible{
	endpoint:    "https://api.x.ai/v1/chat/completions",
	adjustUsage: xAIUsage,
}

// Some Grok models report reasoning separately from completion_tokens.
// Only add it when total_tokens confirms that it was excluded.
func xAIUsage(u Usage, reported *chatUsage) (Usage, error) {
	if reported.Details == nil || reported.Details.Reasoning == nil {
		return u, nil
	}
	n := *reported.Details.Reasoning
	total := reported.Total
	if n < 0 || n > maxTokens || (n > 0 && total == nil) {
		return Usage{}, ErrUsage
	}
	if n > 0 && *total == u.Input+u.Output+n {
		if *total > maxTokens {
			return Usage{}, ErrUsage
		}
		u.Output += n
	} else if n > u.Output {
		return Usage{}, ErrUsage
	}
	return u, nil
}
