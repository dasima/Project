package main

import (
	"strings"
	"testing"
)

func modelChoice(k Knowledge) Choice {
	return Choice{ID: k.ID, Category: k.Category, Question: k.Question, Version: k.Version, Similarity: .1}
}

func versionedEdit(id, action string, version int, doc Knowledge) Input {
	v := Input{ID: id, Action: action, Doc: doc}
	v.Version = version
	return v
}

func TestSeedPublishAndAnswer(t *testing.T) {
	s := initial()
	if n := len(s.published()); n != 24 {
		t.Fatalf("已发布知识数 = %d，应为 24", n)
	}
	seen := map[string]bool{}
	for _, k := range s.Knowledge {
		t.Run(k.ID, func(t *testing.T) {
			if seen[k.ID] || k.ID == "" {
				t.Fatal("知识编号缺失或重复")
			}
			seen[k.ID] = true
			if err := validDoc(k); err != nil {
				t.Errorf("种子知识无法通过发布校验: %v", err)
			}
			turn := Turn{ID: uid(), Choices: []Choice{modelChoice(k)}}
			if err := s.answer(&turn, k.ID, true); err != nil {
				t.Fatal(err)
			}
			if err := s.answer(&turn, k.ID, true); err != nil {
				t.Fatal(err)
			}
			if len(turn.Replies) != 1 {
				t.Fatalf("重复点击生成 %d 条回复", len(turn.Replies))
			}
			reply := turn.Replies[0]
			want := k.Template
			if k.Mode == "只读查询" {
				want = k.Fallback
			}
			if reply.Answer != want || reply.Blocked != nil || strings.ContainsAny(reply.Answer, "{}") {
				t.Fatalf("期望安全话术 %q，收到 %+v", want, reply)
			}
			if reply.ID == "" || reply.KnowledgeID != k.ID || reply.Version != k.Version || reply.Created.IsZero() || reply.Stars != 0 || reply.Resolved != nil {
				t.Errorf("回复归属或反馈初值错误: %+v", reply)
			}
			score := reply.Score
			if score.Version != s.Rules.Version || score.Blocked || score.Total < s.Rules.Threshold || score.Total > 100 || score.Total != score.Evidence+score.Intent+score.Action+score.Privacy || score.Intent != s.Rules.Intent {
				t.Errorf("用户已主动选择，评分不正确: %+v", score)
			}
			if k.ID == "PAY-01" && (k.Mode != "只读查询" || !strings.Contains(reply.Answer, "无法确认") || strings.Contains(reply.Answer, "订单已扣款") || strings.Contains(reply.Answer, "6281")) {
				t.Error("支付未核验时不得输出订单状态或演示数据")
			}
		})
	}
}

func TestChoiceAndVersionBoundaries(t *testing.T) {
	s := initial()
	turn := Turn{ID: uid(), Choices: []Choice{modelChoice(*s.find("PLAY-01")), modelChoice(*s.find("DL-01")), modelChoice(*s.find("FILE-01"))}}
	if err := s.answer(&turn, "PAY-01", true); err == nil {
		t.Fatal("接受了未展示的答案编号")
	}
	for _, id := range []string{"DL-01", "PLAY-01", "FILE-01"} {
		if err := s.answer(&turn, id, true); err != nil {
			t.Fatal(err)
		}
	}
	if len(turn.Replies) != 3 {
		t.Fatalf("三个选项对应 %d 个回复", len(turn.Replies))
	}
	ids := map[string]bool{}
	for _, r := range turn.Replies {
		if ids[r.ID] {
			t.Error("多个选项共用了同一条回复")
		}
		ids[r.ID] = true
	}
	stale := Turn{ID: uid(), Choices: turn.Choices}
	s.find("PLAY-01").Version++
	s.find("DL-01").Status = "offline"
	for _, id := range []string{"PLAY-01", "DL-01"} {
		if err := s.answer(&stale, id, true); err == nil {
			t.Error("过期或下线选项仍可答复", id)
		}
	}
	if len(stale.Replies) != 0 {
		t.Fatal("被拒绝的选项不应进入消息列表")
	}
}

func TestKnowledgeLifecycle(t *testing.T) {
	s := initial()
	k := Knowledge{Category: "下载记录", Title: "任务暂停", Question: "如何暂停正在下载的任务？", Mode: "直接答复", Template: "请打开下载列表，点击暂停。", Fallback: "请确认设备类型，或转人工咨询。", Source: "下载管理指引"}
	if err := s.edit(Input{Action: "save", Doc: k}); err != nil {
		t.Fatal(err)
	}
	draft := s.Knowledge[len(s.Knowledge)-1]
	if draft.Status != "draft" || draft.Version != 0 || !strings.HasPrefix(draft.ID, "DL-") || len(s.published()) != 24 {
		t.Fatalf("草稿状态异常: %+v", draft)
	}
	id := draft.ID
	edit := func(action string, version int) {
		t.Helper()
		if err := s.edit(versionedEdit(id, action, version, k)); err != nil {
			t.Fatalf("%s: %v", action, err)
		}
	}
	edit("publish", 0)
	if len(s.published()) != 25 || s.find(id).Version != 1 || s.find(id).Draft != nil {
		t.Fatal("发布后版本或可检索数量错误")
	}
	old := k.Template
	k.Template = "请打开下载管理，点击任务右侧的暂停按钮。"
	edit("save", 1)
	if s.find(id).Template != old || s.find(id).Draft == nil {
		t.Fatal("草稿修改影响了已发布知识")
	}
	edit("publish", 1)
	if s.find(id).Template != k.Template || len(s.History) != 1 || s.History[0].Template != old {
		t.Fatal("历史快照或新版本未正确保留")
	}
	if err := s.edit(versionedEdit(id, "offline", 1, k)); err == nil {
		t.Fatal("允许旧版本下线新版本")
	}
	edit("offline", 2)
	if s.find(id).Status != "offline" || len(s.published()) != 24 {
		t.Fatal("下线知识仍可被检索")
	}
	edit("restore", 2)
	if s.find(id).Status != "published" || s.find(id).Version != 3 || len(s.published()) != 25 {
		t.Fatal("恢复后知识未重新进入检索")
	}
	k.Question = s.find("PAY-01").Question
	edit("save", 3)
	if err := s.edit(versionedEdit(id, "publish", 3, k)); err == nil {
		t.Fatal("重复标准问法发布成功")
	}
	edit("discard", 3)
	if s.find(id).Draft != nil || s.find(id).Version != 3 {
		t.Fatal("丢弃草稿影响已发布版本")
	}
	s.Knowledge = s.Knowledge[:3]
	if err := s.edit(versionedEdit(s.Knowledge[0].ID, "offline", s.Knowledge[0].Version, k)); err == nil {
		t.Fatal("不足三个候选仍允许下线")
	}
}

func TestRulesAndIndependentFallback(t *testing.T) {
	s := initial()
	r := s.Rules
	if !r.valid() {
		t.Fatal("默认评分规则无效")
	}
	invalid := []Rules{r, r, r, r, r, r, r}
	invalid[0].Threshold = 59
	invalid[1].Threshold = 101
	invalid[2].LowStars = 0
	invalid[3].LowStars = 4
	invalid[4].Evidence++
	invalid[5].Privacy, invalid[5].Evidence = 4, 51
	invalid[6].Evidence, invalid[6].Intent = 61, 4
	for i, c := range invalid {
		if c.valid() {
			t.Errorf("无效规则 %d 通过校验: %+v", i, c)
		}
	}
	r.Evidence, r.Intent, r.Action, r.Privacy = 35, 30, 20, 15
	r.Version++
	if !r.valid() {
		t.Fatal("合法权重被拒绝")
	}
	score := r.evaluate("请查看下载管理，或转人工排查。", true, true, false)
	if score.Total != 100 || score.Version != r.Version || score.Evidence != 35 || score.Intent != 30 || score.Blocked {
		t.Fatal(score)
	}
	under := r.evaluate("好的。", true, true, false)
	if !under.Blocked || under.Action != 0 || under.Total != 80 {
		t.Fatal(under)
	}
	r.Threshold = 60
	for _, bad := range []string{"请提供密码。", "请发送验证码。", "请确认，保证到账。", "不要重复付款并请提供验证码。", "请联系人工查看订单 {订单号}。", "订单已扣款，请等待。"} {
		if got := r.evaluate(bad, true, true, false); !got.Blocked || len(got.Reasons) == 0 {
			t.Errorf("应硬性拦截 %q: %+v", bad, got)
		}
	}
	if got := r.evaluate("请查看会员中心。", false, true, true); !got.Blocked || got.Evidence != 0 {
		t.Errorf("人工缺少依据仍然通过: %+v", got)
	}
	k := s.find("DL-01")
	k.Template = "请提供密码。"
	if validDoc(*k) == nil {
		t.Fatal("有风险的话术不能发布")
	}
	turn := Turn{ID: uid(), Choices: []Choice{modelChoice(*k)}}
	if err := s.answer(&turn, k.ID, true); err != nil {
		t.Fatal(err)
	}
	reply := turn.Replies[0]
	if reply.Blocked == nil || !reply.Blocked.Blocked || reply.Score.Blocked || strings.Contains(reply.Answer, "密码") || !strings.Contains(reply.Answer, "转人工") {
		t.Fatalf("原候选与备用话术的评分应分离: %+v", reply)
	}
	s.review(&turn, reply.ID, "低星")
	s.review(&turn, reply.ID, "低星")
	if len(s.Reviews) != 1 || s.Reviews[0].ReplyID != reply.ID || !strings.Contains(s.Reviews[0].Reason, "候选拦截") || strings.Count(s.Reviews[0].Reason, "低星") != 1 {
		t.Fatalf("同一条回复应只产生一项复核任务: %+v", s.Reviews)
	}
}
