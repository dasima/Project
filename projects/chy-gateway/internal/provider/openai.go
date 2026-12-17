package provider

var openAI = compatible{
	endpoint:  "https://api.openai.com/v1/chat/completions",
	configure: useCompletionLimit,
}
