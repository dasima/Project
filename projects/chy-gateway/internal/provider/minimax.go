package provider

var miniMax = compatible{
	endpoint:  "https://api.minimax.cn/v1/chat/completions",
	configure: useCompletionLimit,
}

// MiniMax may signal a failure in base_resp despite an HTTP 200 status.
// Treat a present but incomplete status as a failure as well.
type miniMaxStatus struct {
	StatusCode *int `json:"status_code"`
}

func (s *miniMaxStatus) failed() bool {
	return s != nil && (s.StatusCode == nil || *s.StatusCode != 0)
}
