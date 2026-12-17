package provider

import "regexp"

var workspaceLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

// ValidateQwenWorkspace accepts an optional single DNS label, never a URL.
func ValidateQwenWorkspace(id string) bool {
	return id == "" || workspaceLabel.MatchString(id)
}

var qwen = compatible{
	endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
	workspaceURL: func(label string) (string, error) {
		if !ValidateQwenWorkspace(label) {
			return "", ErrUnavailable
		}
		return "https://" + label + ".cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions", nil
	},
}
