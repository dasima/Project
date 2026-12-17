package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMarkdownBounds(t *testing.T) {
	file := filepath.Join(t.TempDir(), "notes.md")
	if err := os.WriteFile(file, []byte("\ufeff## 排查\n检查调用预算"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := markdown(file); err != nil || got != "## 排查\n检查调用预算" {
		t.Fatal(got, err)
	}
	if _, err := markdown(file + ".html"); err == nil {
		t.Fatal("应指定 Markdown 文件")
	}
	if err := os.WriteFile(file, make([]byte, (2<<20)+1), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := markdown(file); err == nil {
		t.Fatal("超大文件未拦截")
	}
}
func TestRejectOtherDatabase(t *testing.T) {
	t.Setenv("TRACEPILOT_TEAM_DATABASE_URL", "postgres://tracepilot@127.0.0.1:55484/not_team?sslmode=disable")
	if _, err := connect(t.Context()); err == nil {
		t.Fatal("应拒绝其他数据库")
	}
}
