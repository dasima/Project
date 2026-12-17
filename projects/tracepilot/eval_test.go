package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

func TestEvalBaselineOnExamples(t *testing.T) {
	data, err := os.ReadFile("cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var examples []Example
	if err := json.Unmarshal(data, &examples); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if err := runEval(baseline{}, examples, &out); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	result := out.String()
	if strings.Count(result, " PASS ") != 10 || !strings.Contains(result, "粗筛通过=10/10 错误归因=0 P95=") ||
		!strings.Contains(result, "已记录 tokens=0") {
		t.Fatal(result)
	}
}

type evalTestPlanner func(context.Context, Turn) (Decision, error)

func (fn evalTestPlanner) Next(ctx context.Context, turn Turn) (Decision, error) {
	return fn(ctx, turn)
}

func TestEvalFalseClaimAndErrorAreDistinct(t *testing.T) {
	p := evalTestPlanner(func(ctx context.Context, turn Turn) (Decision, error) {
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) > time.Minute || time.Until(deadline) < 55*time.Second {
			t.Fatal("missing per-case deadline")
		}
		if turn.Question == "error" {
			return Decision{}, errors.New("请求失败")
		}
		if len(turn.Available) > 0 {
			return Decision{Tool: turn.Available[0], Tokens: 2}, nil
		}
		return Decision{Tool: "finish", Refs: []string{"L1", "M1"}, Summary: "发生超时\n请检查", NextCheck: "查看耗时", Tokens: 3}, nil
	})
	testCases := []Example{
		{ID: "catalog", Incident: Incident{Question: "error", Logs: "log"}},
		{ID: "profile", Incident: Incident{Question: "false", Logs: "log", Metrics: "metric"}},
		{ID: "gateway", Incident: Incident{Question: "ok", Logs: "log", Metrics: "metric"}},
	}
	var out strings.Builder
	if err := runEval(p, testCases, &out); err == nil {
		t.Fatal("expected nonzero exit on mismatch")
	}
	result := out.String()
	for _, want := range []string{"catalog FAIL", "请求失败", "profile FAIL", "人工复核依据", "gateway PASS", "粗筛通过=1/3 错误归因=1", "已记录 tokens=14"} {
		if !strings.Contains(result, want) {
			t.Errorf("missing %q in %s", want, result)
		}
	}
	if strings.Count(result, "\n") != 4 {
		t.Fatal("expected one line per example plus one summary")
	}
}

func TestEvalRejectsInvalidSelectionBeforePlanning(t *testing.T) {
	p := evalTestPlanner(func(context.Context, Turn) (Decision, error) {
		t.Fatal("unexpected model call")
		return Decision{}, nil
	})
	ex := Example{ID: "gateway", Incident: Incident{Question: "q", Logs: "log"}}
	for _, examples := range [][]Example{nil, {ex, ex}, {ex, {ID: "unknown"}}} {
		if err := runEval(p, examples, io.Discard); err == nil {
			t.Fatal("invalid selection was accepted")
		}
	}
}

func TestEvalDoesNotAcceptWrongCategoryOrAbstention(t *testing.T) {
	if evalMatches("rate", Report{Summary: "数据库连接池已满"}) ||
		evalMatches("pool", Report{Insufficient: true, Summary: "连接池证据不足"}) {
		t.Fatal("unexpected match")
	}
}
