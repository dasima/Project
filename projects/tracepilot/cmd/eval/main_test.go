package main

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"

	"tracepilot/phase4/benchmark"
)

func TestGateAndExport(t *testing.T) {
	// 直接调用 CLI 入口，避免依赖 go run 或额外编译的二进制。
	oldArgs, oldFlags := os.Args, flag.CommandLine
	t.Cleanup(func() { os.Args = oldArgs; flag.CommandLine = oldFlags })
	runCase := func(args ...string) error {
		flag.CommandLine = flag.NewFlagSet("eval-test", flag.ContinueOnError)
		os.Args = append([]string{"eval", "-case", "INC-02-1", "-variant", "A", "-gate"}, args...)
		return run()
	}
	dir := t.TempDir()
	old, now := filepath.Join(dir, "old.json"), filepath.Join(dir, "new.json")
	if err := runCase("-revision", "legacy", "-out", old); err == nil {
		t.Fatal("旧版缺少证据，应拦截")
	}
	if err := runCase("-revision", "fixed", "-compare", old, "-out", now); err != nil {
		t.Fatal(err)
	}
	if err := runCase("-out", now); err == nil {
		t.Fatal("不应覆盖已有导出文件")
	}
	data, err := os.ReadFile(now)
	if err != nil {
		t.Fatal(err)
	}
	var b benchmark.Batch
	if err = json.Unmarshal(data, &b); err != nil || b.Gate.Blocked || len(b.Results) != 1 || !b.Results[0].Passed {
		t.Fatal("输出文件无效", err)
	}
}
