package store

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const first = `{"knowledge":null,"turns":[],"reviews":[],"rules":null}`
const sample = `{
    "knowledge":[{"id":"PAY-01","category":"充值","title":"充值未到账","question":"扣款怎么没到账？","status":"published","version":1}],
    "turns":[
        {"id":"q1","session":"s1","query":"扣款了","method":"exact","ambiguous":false,"createdAt":"2026-12-17T01:00:00Z","choices":[{"id":"PAY-01"},{"id":"PAY-02"},{"id":"PAY-03"}],
         "replies":[
            {"id":"r1","knowledgeId":"PAY-01","version":1,"answer":"请勿重复付款。","createdAt":"2026-12-17T01:01:00Z","stars":1,"resolved":false,"score":{"total":90}},
            {"id":"r2","knowledgeId":"PAY-02","version":1,"answer":"请联系专席。","createdAt":"2026-12-17T01:02:00Z","stars":0,"resolved":null,"score":{"total":100}}
         ]},
        {"id":"q2","replies":null}
    ],
    "reviews":[{"id":"v1","turnId":"q1","replyId":"r1","state":"open","reason":"低星","note":"","createdAt":"2026-12-17T01:03:00Z"}],
    "rules":{"version":2,"threshold":85}
}`

func exercise(t *testing.T, open func() *Store) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	s := open()
	defer s.Close()
	if b, r, err := s.Load(ctx); b != nil || r != 0 || err != nil {
		t.Fatalf("empty state %q %d %v", b, r, err)
	}
	if _, err := s.Save(ctx, []byte(first), 1); !errors.Is(err, ErrConflict) {
		t.Fatalf("nonexistent version: %v", err)
	}
	for _, v := range []string{"null", "[]", "{bad"} {
		if _, err := s.Save(ctx, []byte(v), 0); err == nil {
			t.Fatal("accepted malformed state", v)
		}
	}
	if r, err := s.Save(ctx, []byte(first), 0); r != 1 || err != nil {
		t.Fatal(r, err)
	}
	if _, err := s.Save(ctx, []byte(first), 0); !errors.Is(err, ErrConflict) {
		t.Fatal("duplicate init", err)
	}
	other := open()
	defer other.Close()
	results := make(chan error, 2)
	for _, writer := range []*Store{s, other} {
		go func() {
			_, err := writer.Save(ctx, []byte(sample), 1)
			results <- err
		}()
	}
	var succeeded, conflicts int
	for i := 0; i < 2; i++ {
		err := <-results
		switch {
		case err == nil:
			succeeded++
		case errors.Is(err, ErrConflict):
			conflicts++
		default:
			t.Fatal(err)
		}
	}
	if succeeded != 1 || conflicts != 1 {
		t.Fatalf("successful %d, conflicts %d", succeeded, conflicts)
	}
	if _, err := s.Save(ctx, []byte(first), 1); !errors.Is(err, ErrConflict) {
		t.Fatal("stale write", err)
	}
	reopened := open()
	defer reopened.Close()
	b, r, err := reopened.Load(ctx)
	var got struct{ Turns []json.RawMessage }
	if err != nil || r != 2 || json.Unmarshal(b, &got) != nil || len(got.Turns) != 2 {
		t.Fatalf("reopened: %s %d %v", b, r, err)
	}
	cancel()
	if _, err := s.Save(ctx, []byte(first), 2); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled write", err)
	}
}

func TestLocal(t *testing.T) {
	file := filepath.Join(t.TempDir(), "state", "demo.json")
	exercise(t, func() *Store {
		s, err := Open(context.Background(), "", file)
		if err != nil {
			t.Fatal(err)
		}
		return s
	})
}

func TestBadDSNDoesNotFallback(t *testing.T) {
	file := filepath.Join(t.TempDir(), "demo.json")
	if _, err := Open(context.Background(), "postgres://invalid:%", file); err == nil {
		t.Fatal("accepted invalid PostgreSQL URL")
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("unexpected file created")
	}
}

func TestPostgres(t *testing.T) {
	dsn := os.Getenv("SUPPORT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set SUPPORT_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("support_hub_test_%x", b)
	connect := func() *Store {
		s, err := openDB(ctx, dsn, schema)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	db := connect()
	defer db.Close()
	defer func() {
		if _, err := db.db.ExecContext(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	}()
	exercise(t, connect)
	queries := map[string]int{
		"knowledge WHERE id='PAY-01' AND status='published' AND category='充值'": 1,
		"turns WHERE jsonb_array_length(choices)=3":                            1,
		"turns": 2,
		"replies WHERE turn_id='q1' AND stars IS NULL AND resolved IS NULL": 1,
		"replies WHERE stars=1 AND NOT resolved AND score=90":               1,
		"reviews WHERE reply_id='r1' AND state='open'":                      1,
		"rules WHERE version=2 AND threshold=85":                            1,
	}
	for query, want := range queries {
		var count int
		if err := db.db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+"."+query).Scan(&count); err != nil || count != want {
			t.Errorf("%s: got %d want %d: %v", query, count, want, err)
		}
	}
}
