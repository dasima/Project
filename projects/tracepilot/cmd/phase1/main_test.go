package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"tracepilot/phase1"
)

func TestOfflinePage(t *testing.T) {
	t.Setenv("TRACEPILOT_KEY", "test-placeholder-never-embed")
	got, err := lessonPage(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(got, []byte("__LESSON_DATA__")) || bytes.Contains(got, []byte("test-placeholder-never-embed")) {
		t.Fatal("模板替换或密钥隔离失败")
	}
	first, _, ok := bytes.Cut(got, []byte("const lessons = "))
	if !ok {
		t.Fatal("未生成案例")
	}
	var samples []phase1.Lesson
	if err := json.NewDecoder(bytes.NewReader(got[len(first)+len("const lessons = "):])).Decode(&samples); err != nil || len(samples) != 4 {
		t.Fatal(err)
	}
	var output strings.Builder
	printLesson(&output, samples[1], false)
	if !strings.Contains(output.String(), "call_trace_01") || !strings.Contains(output.String(), "L1 T2") {
		t.Fatal(output.String())
	}
}
