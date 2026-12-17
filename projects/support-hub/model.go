package main

import (
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"supporthub/internal/search"
)

//go:embed knowledge.json
var seed []byte

type Knowledge struct {
	ID         string     `json:"id"`
	Title      string     `json:"title"`
	Category   string     `json:"category"`
	Question   string     `json:"question"`
	Variants   []string   `json:"variants"`
	Keywords   []string   `json:"keywords"`
	Intent     string     `json:"intent"`
	Mode       string     `json:"mode"`
	Source     string     `json:"source"`
	Required   []string   `json:"required"`
	Template   string     `json:"template"`
	Fallback   string     `json:"fallback"`
	Escalation string     `json:"escalation"`
	Version    int        `json:"version"`
	Status     string     `json:"status"`
	Draft      *Knowledge `json:"draft,omitempty"`
}
type Choice struct {
	ID         string  `json:"id"`
	Question   string  `json:"question"`
	Category   string  `json:"category"`
	Similarity float64 `json:"similarity"`
	Version    int     `json:"version"`
}
type Reply struct {
	ID          string     `json:"id"`
	KnowledgeID string     `json:"knowledgeId"`
	Version     int        `json:"version"`
	Author      string     `json:"author"`
	Answer      string     `json:"answer"`
	Created     time.Time  `json:"createdAt"`
	Stars       int        `json:"stars"`
	Resolved    *bool      `json:"resolved"`
	Score       Score      `json:"score"`
	Blocked     *Score     `json:"blocked,omitempty"`
	Advisory    string     `json:"advisory,omitempty"`
	ResolvedAt  *time.Time `json:"resolvedAt,omitempty"`
}
type Turn struct {
	Source      string     `json:"source,omitempty"`
	Selected    string     `json:"selected,omitempty"`
	RequestedAt *time.Time `json:"requestedAt,omitempty"`
	AgentAt     *time.Time `json:"agentAt,omitempty"`
	ID          string     `json:"id"`
	Session     string     `json:"session"`
	ClientID    string     `json:"clientId"`
	Query       string     `json:"query"`
	Created     time.Time  `json:"createdAt"`
	Method      string     `json:"method"`
	Ambiguous   bool       `json:"ambiguous"`
	Handoff     bool       `json:"handoff"`
	Choices     []Choice   `json:"choices"`
	Replies     []Reply    `json:"replies"`
}
type Review struct {
	ID      string    `json:"id"`
	TurnID  string    `json:"turnId"`
	ReplyID string    `json:"replyId"`
	State   string    `json:"state"`
	Reason  string    `json:"reason"`
	Note    string    `json:"note"`
	Created time.Time `json:"createdAt"`
}
type State struct {
	Knowledge   []Knowledge `json:"knowledge"`
	History     []Knowledge `json:"history"`
	Turns       []Turn      `json:"turns"`
	Reviews     []Review    `json:"reviews"`
	Rules       Rules       `json:"rules"`
	RuleHistory []Rules     `json:"ruleHistory,omitempty"`
}

func initial() State {
	var src []map[string]any
	if err := json.Unmarshal(seed, &src); err != nil {
		panic(err)
	}
	for _, k := range src {
		k["version"] = 1
		k["status"] = "published"
	}
	b, _ := json.Marshal(src)
	s := State{Turns: []Turn{}, Reviews: []Review{}, Rules: Rules{1, 85, 2, 40, 25, 20, 15}}
	if err := json.Unmarshal(b, &s.Knowledge); err != nil {
		panic(err)
	}
	return s
}
func uid() string {
	v := make([]byte, 16)
	if _, err := rand.Read(v); err != nil {
		panic(err)
	}
	return hex.EncodeToString(v)
}

var pii = regexp.MustCompile(`(?i)https?://\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:密码|验证码|提取码|兑换码|密钥)[：:=是 ]*[a-zA-Z0-9_!@#$%^&*.-]{3,}|[0-9][0-9 -]{5,}[0-9]|[a-z0-9_-]{22,}|《[^》]+》|[^\s/\\，。]*\.(?:mp4|mkv|jpg|jpeg|png|docx|pdf|zip|rar|mov|avi|txt)\b`)

func mask(s string) string { return pii.ReplaceAllString(strings.TrimSpace(s), "[已隐藏]") }
func (s *State) find(id string) *Knowledge {
	for i := range s.Knowledge {
		if s.Knowledge[i].ID == id {
			return &s.Knowledge[i]
		}
	}
	return nil
}
func (s *State) published() []search.Doc {
	docs := []search.Doc{}
	for _, k := range s.Knowledge {
		if k.Status == "published" {
			docs = append(docs, search.Doc{ID: k.ID, Title: k.Title, Category: k.Category, Question: k.Question, Variants: k.Variants, Keywords: k.Keywords})
		}
	}
	return docs
}
func (s *State) review(t *Turn, rid, why string) {
	for i := range s.Reviews {
		v := &s.Reviews[i]
		if v.TurnID == t.ID && v.ReplyID == rid {
			if !strings.Contains(v.Reason, why) {
				v.Reason += "、" + why
			}
			if v.State == "resolved" {
				v.State = "open"
			}
			return
		}
	}
	s.Reviews = append([]Review{{ID: uid(), TurnID: t.ID, ReplyID: rid, Reason: why, State: "open", Created: time.Now()}}, s.Reviews...)
}
func (s *State) answer(t *Turn, id string, explicit bool) error {
	for _, r := range t.Replies {
		if r.KnowledgeID == id {
			return nil
		}
	}
	k := s.find(id)
	var choice *Choice
	for i := range t.Choices {
		if t.Choices[i].ID == id {
			choice = &t.Choices[i]
		}
	}
	if k == nil || choice == nil || k.Status != "published" || choice.Version != k.Version {
		return errors.New("该问题已更新，请重新提问以获取最新答案")
	}
	// Never fabricate account data from the seed examples.
	txt := k.Template
	if k.Mode == "只读查询" {
		txt = k.Fallback
	}
	score := s.Rules.evaluate(txt, k.Source != "", explicit || choice.Similarity >= 0.65, false)
	r := Reply{ID: uid(), Author: "ai", Created: time.Now(), KnowledgeID: id, Version: k.Version, Answer: txt, Score: score}
	if score.Blocked {
		r.Blocked = &score
		r.Answer = "这条问题需要进一步核实。请点击「转人工」，由客服接手处理。"
		r.Score = s.Rules.evaluate(r.Answer, true, true, false)
		if r.Score.Blocked {
			return errors.New("备用话术未通过检查，请转人工")
		}
		s.review(t, r.ID, "候选拦截")
	}
	t.Replies = append(t.Replies, r)
	return nil
}

var categories = map[string]string{"充值": "PAY", "会员时长": "DUR", "会员权益": "BEN", "云盘文件": "FILE", "播放记录": "PLAY", "下载记录": "DL"}

func validDoc(k Knowledge) error {
	if categories[k.Category] == "" || strings.TrimSpace(k.Title) == "" || strings.TrimSpace(k.Question) == "" || strings.TrimSpace(k.Source) == "" || strings.TrimSpace(k.Template) == "" || strings.TrimSpace(k.Fallback) == "" {
		return errors.New("请填写分类、标题、标准问法、依据、标准话术及备用话术")
	}
	if k.Mode != "只读查询" && k.Mode != "人工处理" && k.Mode != "直接答复" {
		return errors.New("请选择处理方式")
	}
	if utf8.RuneCountInString(k.Question) > 300 || utf8.RuneCountInString(k.Template) > 1500 || len(k.Variants) > 50 || len(k.Keywords) > 50 {
		return errors.New("知识条目过长")
	}
	tpl := k.Template
	if k.Mode == "只读查询" && k.ID == "PAY-01" {
		tpl = strings.ReplaceAll(tpl, "订单已扣款", "订单状态待核对")
	}
	if unsafe(tpl) || unsafe(k.Fallback) || strings.ContainsAny(k.Fallback, "{}") || (k.Mode != "只读查询" && strings.ContainsAny(k.Template, "{}")) {
		return errors.New("存在敏感信息、危险承诺或未填变量，无法发布")
	}
	return nil
}
func (s *State) edit(a Input) error {
	k := s.find(a.ID)
	if a.ID == "" && a.Action == "save" {
		if categories[a.Doc.Category] == "" {
			return errors.New("分类无效")
		}
		d := a.Doc
		d.ID = categories[d.Category] + "-" + strings.ToUpper(uid()[:6])
		d.Status = "draft"
		d.Version = 0
		d.Draft = nil
		s.Knowledge = append(s.Knowledge, d)
		k = &s.Knowledge[len(s.Knowledge)-1]
	}
	if k == nil || k.Version != a.Version {
		return errors.New("知识版本已变化，请刷新后再操作")
	}
	switch a.Action {
	case "save":
		d := a.Doc
		d.ID = k.ID
		d.Version = k.Version
		d.Status = "draft"
		d.Draft = nil
		if strings.TrimSpace(d.Title) == "" || categories[d.Category] == "" {
			return errors.New("请填写标题和分类")
		}
		k.Draft = &d
		if k.Status == "draft" {
			tmp := d
			tmp.Draft = &d
			*k = tmp
		}
	case "publish", "restore":
		d := *k
		if a.Action == "publish" {
			if k.Draft == nil {
				return errors.New("没有可发布的草稿")
			}
			d = *k.Draft
		}
		if a.Action == "restore" && k.Status != "offline" {
			return errors.New("仅可恢复已下线知识")
		}
		if err := validDoc(d); err != nil {
			return err
		}
		for _, other := range s.Knowledge {
			if other.ID != k.ID && other.Status == "published" && strings.TrimSpace(other.Question) == strings.TrimSpace(d.Question) {
				return errors.New("已存在相同的标准问法")
			}
		}
		old := *k
		old.Draft = nil
		if k.Version > 0 {
			s.History = append(s.History, old)
		}
		d.Status = "published"
		d.Version = k.Version + 1
		if a.Action == "publish" {
			d.Draft = nil
		}
		*k = d
	case "offline":
		if k.Status != "published" || len(s.published()) <= 3 {
			return errors.New("需要保留至少三个已发布的问题")
		}
		k.Status = "offline"
	case "discard":
		if k.Status == "draft" {
			for i := range s.Knowledge {
				if s.Knowledge[i].ID == k.ID {
					s.Knowledge = append(s.Knowledge[:i], s.Knowledge[i+1:]...)
					break
				}
			}
		} else {
			k.Draft = nil
		}
	default:
		return errors.New("未知操作")
	}
	return nil
}
