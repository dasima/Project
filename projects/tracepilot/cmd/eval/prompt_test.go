package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"tracepilot/phase4/benchmark"
)

func TestPromptFile(t *testing.T) {
	oldArgs, oldFlags := os.Args, flag.CommandLine
	t.Cleanup(func() { os.Args = oldArgs; flag.CommandLine = oldFlags })
	dir := t.TempDir()
	path := filepath.Join(dir, "prompt.txt")
	base := filepath.Join(dir, "base.json")
	next := filepath.Join(dir, "next.json")
	exec := func(args ...string) error {
		flag.CommandLine = flag.NewFlagSet("eval-test", flag.ContinueOnError)
		os.Args = append([]string{"eval", "-case", "INC-01-1", "-variant", "BC"}, args...)
		return run()
	}
	write := func(text string) {
		if err := os.WriteFile(path, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, v := range []string{"", "   ", "\xff", strings.Repeat("x", benchmark.MaxPromptBytes+1)} {
		write(v)
		if err := exec("-prompt-file", path); err == nil {
			t.Fatal("无效文件被接受")
		}
	}
	const secret = "提示词-V2-only-38ba1a"
	write("\ufeff" + secret)
	if v, err := readPrompt(path); err != nil || v != secret {
		t.Fatal("BOM 未正确处理")
	}
	if err := exec("-out", base); err != nil {
		t.Fatal(err)
	}
	if err := exec("-prompt-file", path, "-compare", base, "-out", next); err != nil {
		t.Fatal(err)
	}
	getID := func(name string) string {
		content, err := os.ReadFile(name)
		var batch benchmark.Batch
		if err != nil || json.Unmarshal(content, &batch) != nil || bytes.Contains(content, []byte(secret)) || batch.Meta.Prompt == "" {
			t.Fatal("报告格式或提示词隔离失败", err)
		}
		return batch.Meta.Prompt
	}
	if getID(base) == getID(next) {
		t.Fatal("提示词指纹没有变化")
	}
}
