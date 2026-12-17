package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"supporthub/internal/search"
	"supporthub/internal/store"
	"testing"
	"time"
)

func TestHTTPIsolationScoringAndReview(t *testing.T) {
	t.Setenv("SUPPORT_SEARCH", "")
	db, err := store.Open(context.Background(), "", filepath.Join(t.TempDir(), "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	seed, _ := json.Marshal(initial())
	if _, err := db.Save(context.Background(), seed, 0); err != nil {
		t.Fatal(err)
	}
	a := &app{db: db, engine: search.New(), pass: "only-test-secret", token: uid()}
	call := func(user, path, body string, code int) M {
		t.Helper()
		verb := "GET"
		if body != "" {
			verb = "POST"
		}
		r := httptest.NewRequest(verb, "http://127.0.0.1:18361/api/"+path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.AddCookie(&http.Cookie{Name: "cloud_session", Value: strings.Repeat(user, 32)})
		if user == "z" {
			r.AddCookie(&http.Cookie{Name: "cloud_ops", Value: a.issue(digest(strings.Repeat(user, 32)), time.Now())})
		}
		w := httptest.NewRecorder()
		a.api(w, r)
		if w.Code != code {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		var v M
		if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	call("a", "ops/state", "", 401)
	call("a", "ops/rules", "{}", 401)
	call("a", "login", `{"password":"only-test-secret"}`, 200)
	q := `{"clientId":"once","query":"充值未到账，手机号 13800000000"}`
	turn := call("a", "ask", q, 200)
	id := turn["id"].(string)
	if len(turn["choices"].([]any)) != 3 || strings.Contains(turn["query"].(string), "13800000000") {
		t.Fatal(turn)
	}
	if call("a", "ask", q, 200)["id"] != id {
		t.Fatal("duplicate request")
	}
	if len(call("b", "home", "", 200)["turns"].([]any)) != 0 {
		t.Fatal("history exposed")
	}
	choice := turn["choices"].([]any)[0].(M)["id"].(string)
	b := `{"turnId":"` + id + `","id":"` + choice + `"}`
	call("b", "choose", b, 400)
	r := call("a", "choose", b, 200)["replies"].([]any)[0].(M)
	if r["score"] != nil || r["blocked"] != nil {
		t.Fatal("quality details exposed")
	}
	f := `{"turnId":"` + id + `","replyId":"` + r["id"].(string) + `","stars":1,"resolved":false}`
	call("b", "feedback", f, 400)
	call("a", "feedback", f, 200)
	call("a", "feedback", f, 200)
	state := call("z", "ops/state", "", 200)
	if len(state["turns"].([]any)) != 1 {
		t.Fatal("duplicate turns")
	}
	n := 0
	for _, v := range state["reviews"].([]any) {
		if v.(M)["replyId"] == r["id"] {
			n++
			if !strings.Contains(v.(M)["reason"].(string), "未解决") {
				t.Fatal(v)
			}
		}
	}
	if n != 1 {
		t.Fatal(n)
	}
	call("z", "ops/reply", `{"turnId":"`+id+`","answer":"请提供验证码。"}`, 400)
	call("z", "ops/knowledge", `{"action":"save","id":"PAY-01","version":1,"doc":{"title":"补充支付说明","category":"充值"}}`, 200)
	call("z", "ops/knowledge", `{"action":"publish","id":"PAY-01","version":1}`, 400)
	rule := `{"version":1,"threshold":90,"lowStars":2,"evidence":40,"intent":25,"action":20,"privacy":15}`
	call("z", "ops/rules", rule, 200)
	call("z", "ops/rules", rule, 400)
}
