package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
)

func showStats(dir string, out io.Writer) error {
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		return err
	}
	type agg struct {
		ms                                                  []int64
		useful, unhelpful, misleading, insufficient, tokens int
	}
	data := map[string]*agg{}
	for _, p := range files {
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		var u usage
		if json.Unmarshal(b, &u) != nil || !validID.MatchString(u.ID) || filepath.Base(p) != u.ID+".json" {
			continue
		}
		key := "示例 / " + u.Mode
		if u.Case == "custom" {
			key = "自填 / " + u.Mode
		}
		a := data[key]
		if a == nil {
			a = &agg{}
			data[key] = a
		}
		a.ms = append(a.ms, u.Elapsed)
		if u.Insufficient {
			a.insufficient++
		}
		a.tokens += u.Tokens
		switch u.Rating {
		case "useful":
			a.useful++
		case "unhelpful":
			a.unhelpful++
		case "misleading":
			a.misleading++
		}
	}
	fmt.Fprintln(out, "本机成功生成的报告，按输入来源和模式分开统计。自填内容也可能是演练，不能据此推算真实用户数。")
	for _, key := range []string{"示例 / baseline", "示例 / model", "自填 / baseline", "自填 / model"} {
		a := data[key]
		if a == nil {
			fmt.Fprintf(out, "%s  暂无记录\n", key)
			continue
		}
		slices.Sort(a.ms)
		n := len(a.ms)
		fmt.Fprintf(out, "%s  %d 份 | 有用 %d  无用 %d  误导 %d  未评价 %d | 证据不足 %d | P95 %d ms | 已报告 tokens %d\n", key, n, a.useful, a.unhelpful, a.misleading, n-a.useful-a.unhelpful-a.misleading, a.insufficient, a.ms[(n*95-1)/100], a.tokens)
	}
	return nil
}
