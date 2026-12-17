// 在模块根目录运行 go run ./cmd/eval -split all -variant ABC。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"unicode/utf8"

	"tracepilot/phase1"
	"tracepilot/phase4/benchmark"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func configured(prefix string) (phase1.Model, error) {
	return phase1.NewClient(os.Getenv(prefix+"ENDPOINT"), os.Getenv(prefix+"MODEL"), os.Getenv(prefix+"KEY"))
}
func readPrompt(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, benchmark.MaxPromptBytes+4))
	if err != nil {
		return "", err
	}
	p := strings.TrimPrefix(string(b), "\ufeff")
	if len(p) > benchmark.MaxPromptBytes || !utf8.ValidString(p) || strings.TrimSpace(p) == "" || strings.ContainsRune(p, 0) {
		return "", fmt.Errorf("系统提示词必须为非空 UTF-8 文本，最多 %d 字节，不含 NUL", benchmark.MaxPromptBytes)
	}
	return p, nil
}
func run() error {
	var c benchmark.Config
	flag.StringVar(&c.Split, "split", "all", "dev、holdout 或 all")
	flag.StringVar(&c.Variant, "variant", "ABC", "A 规则，B 工具，C 检索，亦可组合")
	flag.StringVar(&c.Revision, "revision", "fixed", "legacy 或 fixed")
	flag.StringVar(&c.Only, "case", "", "仅评测指定题，例如 INC-02-1")
	flag.Float64Var(&c.InputPrice, "input-price", 0, "每一百万输入 token 单价，零为未知")
	flag.Float64Var(&c.OutputPrice, "output-price", 0, "每一百万输出 token 单价，零为未知")
	flag.StringVar(&c.Currency, "currency", "CNY", "CNY 或 USD")
	live := flag.Bool("live", false, "显式启用真实模型，可能计费")
	judge := flag.Bool("judge", false, "额外调用独立模型复核，可能计费")
	out := flag.String("out", "", "导出 JSON 至新文件")
	compare := flag.String("compare", "", "读取旧批次 JSON，按同题比较")
	promptPath := flag.String("prompt-file", "", "用本地 UTF-8 文本替换 B/C 的系统提示词，最大 4096 字节")
	gate := flag.Bool("gate", false, "门禁拦截或对比退化时返回非零退出码")
	flag.Parse()
	if flag.NArg() != 0 {
		return benchmark.ErrInvalid
	}
	var lm, jm phase1.Model
	var err error
	if *promptPath != "" {
		if c.Variant == "A" {
			return errors.New("A 为规则方案，-prompt-file 需要选择 B 或 C")
		}
		c.SystemPrompt, err = readPrompt(*promptPath)
		if err != nil {
			return err
		}
	}
	if *live || *judge {
		fmt.Fprintln(os.Stderr, "已启用外部模型。每题每种 Agent 方案最多 5 次模型请求，另加可选独立评委 1 次。")
	}
	if *live {
		lm, err = configured("TRACEPILOT_")
		if err != nil {
			return err
		}
	}
	if *judge {
		jm, err = configured("TRACEPILOT_JUDGE_")
		if err != nil {
			return err
		}
	}
	var old benchmark.Batch
	if *compare != "" {
		data, err := os.ReadFile(*compare)
		if err != nil {
			return err
		}
		if err = json.Unmarshal(data, &old); err != nil {
			return err
		}
	}
	if *out != "" {
		if _, err := os.Stat(*out); !os.IsNotExist(err) {
			return errors.New("请用未占用的新文件名导出")
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	b, err := benchmark.Execute(ctx, c, lm, jm)
	if err != nil {
		return err
	}
	fmt.Printf("网关 504 · %s · %s · 模型 %s · 在线 %t\n", b.Meta.Split, b.Meta.Revision, b.Meta.Model, b.Meta.Live)
	if *promptPath != "" || *compare != "" {
		fmt.Println("本次提示词指纹", b.Meta.Prompt)
	}
	for _, s := range b.Summary {
		fmt.Printf("%s  自动通过 %d/%d  工具匹配 %d/%d  参数有效 %d/%d  证据完整 %d/%d  错误归因 %d/%d  P95 %.3f ms\n", s.Variant, s.Passed, s.Attempts, s.ToolMatches, s.Attempts, s.ValidParams, s.ToolCalls, s.Complete, s.Attempts, s.Unsupported, s.Negatives, s.P95)
		if s.Variant == "C" {
			fmt.Printf("   Recall@5 %d/%d  MRR@5 %.3f  知识引用正确 %d/%d\n", s.Recalled, s.Attempts, s.MRR, s.KCorrect, s.KRefs)
		}
		if *live && s.Variant != "A" {
			fmt.Printf("   输入 %d  输出 %d  未报告用量 %d 次", s.InputTokens, s.OutputTokens, s.UnknownUsage)
			if s.Cost != nil {
				fmt.Printf("  已知费用 %.8f %s", *s.Cost, c.Currency)
			} else {
				fmt.Print("  费用未知")
			}
			if s.CostPerPass != nil {
				fmt.Printf("  每个自动通过样本 %.8f %s", *s.CostPerPass, c.Currency)
			}
			fmt.Println()
		}
	}
	for _, x := range b.Results {
		if !x.Passed {
			fmt.Printf("失败 %s %s  %s\n", x.Key, x.Variant, strings.Join(x.Issues, "，"))
		}
	}
	if *out != "" {
		f, e := os.OpenFile(*out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return e
		}
		enc := json.NewEncoder(f)
		enc.SetIndent("", "  ")
		if err = errors.Join(enc.Encode(b), f.Close()); err != nil {
			return err
		}
	}
	blocked := b.Gate.Blocked
	if *compare != "" {
		delta, e := benchmark.Compare(old, b)
		if e != nil {
			return e
		}
		fmt.Println("基线提示词指纹", old.Meta.Prompt)
		for _, d := range delta {
			fmt.Printf("%s  通过数变化 %+d  修复 %v  退化 %v\n", d.Variant, d.PassChange, d.Fixed, d.Regressed)
			if len(d.Regressed) > 0 {
				blocked = true
			}
		}
	}
	if blocked {
		fmt.Println("自动门禁拦截", strings.Join(b.Gate.Reasons, "，"))
		if *gate {
			return errors.New("评测或版本回归失败")
		}
	} else {
		fmt.Println("自动门禁通过，语义与上线风险仍需人工复核。")
	}
	return nil
}
