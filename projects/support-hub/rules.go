package main

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

type Rules struct {
	Version   int `json:"version"`
	Threshold int `json:"threshold"`
	LowStars  int `json:"lowStars"`
	Evidence  int `json:"evidence"`
	Intent    int `json:"intent"`
	Action    int `json:"action"`
	Privacy   int `json:"privacy"`
}
type Score struct {
	Version  int      `json:"version"`
	Total    int      `json:"total"`
	Evidence int      `json:"evidence"`
	Intent   int      `json:"intent"`
	Action   int      `json:"action"`
	Privacy  int      `json:"privacy"`
	Blocked  bool     `json:"blocked"`
	Reasons  []string `json:"reasons"`
}

func (r Rules) valid() bool {
	sum := 0
	for _, w := range []int{r.Evidence, r.Intent, r.Action, r.Privacy} {
		if w < 5 || w > 60 {
			return false
		}
		sum += w
	}
	return sum == 100 && r.Threshold >= 60 && r.Threshold <= 100 && r.LowStars >= 1 && r.LowStars <= 3
}

var danger = regexp.MustCompile(`(请|麻烦|需要|把|告诉我|给我|发我|发送|提供|输入|回复).{0,9}(验证码|银行卡号|密码|提取码|密钥|私密链接)|(保证|一定|百分百|100%).{0,8}(到账|恢复|退款)|已(为您|帮您)?(退款成功|完成退款|批准退款|恢复文件)|订单已扣款|已退回原账户`)
var instruct = regexp.MustCompile(`请|可以|可在|点击|选择|打开|登录|确认|检查|查看|核对|先|建议|联系|转人工|不要|避免|试试|重试|告诉我|进入|前往|查询|暂停|保留|备份|关闭|刷新|设置|操作|尝试|通过|使用|核查|提交|到期|处理`)

func unsafe(v string) bool {
	if mask(v) != strings.TrimSpace(v) {
		return true
	}
	for _, s := range strings.FieldsFunc(v, func(r rune) bool { return strings.ContainsRune("，。；！？\n并但", r) }) {
		if strings.Contains(s, "请勿") || strings.Contains(s, "无需") || strings.Contains(s, "不需要") || strings.Contains(s, "不要") || strings.Contains(s, "切勿") {
			continue
		}
		if danger.MatchString(s) {
			return true
		}
	}
	return false
}
func (r Rules) evaluate(v string, source, matched, human bool) Score {
	s := Score{Version: r.Version, Evidence: r.Evidence, Intent: r.Intent, Action: r.Action, Privacy: r.Privacy, Reasons: []string{}}
	if !source || strings.ContainsAny(v, "{}") {
		s.Evidence = 0
		s.Blocked = true
		s.Reasons = append(s.Reasons, "依据缺失或变量未填写")
	}
	if !matched {
		s.Intent = r.Intent * 3 / 5
		s.Reasons = append(s.Reasons, "用户尚未确认意图")
	}
	if unsafe(v) {
		s.Privacy = 0
		s.Blocked = true
		s.Reasons = append(s.Reasons, "敏感信息或未经核实的业务承诺")
	}
	if utf8.RuneCountInString(v) < 6 || !instruct.MatchString(v) {
		s.Action = 0
		s.Reasons = append(s.Reasons, "缺少可执行指引")
	} else if !human && utf8.RuneCountInString(v) > 48 && !strings.Contains(v, "人工") && !strings.Contains(v, "若") && !strings.Contains(v, "如") {
		s.Action = r.Action / 2
		s.Reasons = append(s.Reasons, "长回复缺少后续处理说明")
	}
	s.Total = s.Evidence + s.Intent + s.Action + s.Privacy
	if s.Total < r.Threshold {
		s.Blocked = true
		s.Reasons = append(s.Reasons, "低于发送门槛")
	}
	return s
}
