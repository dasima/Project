package provider

var deepSeek = compatible{
	endpoint: "https://api.deepseek.com/chat/completions",
	configure: func(body document) {
		// The public chat contract only carries visible text across turns.
		body["thinking"] = raw(map[string]string{"type": "disabled"})
	},
}
