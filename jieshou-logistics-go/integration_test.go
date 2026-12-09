package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

type testResponse struct {
	status int
	body   []byte
	err    error
}

func call(client *http.Client, address, token, key string, input any) testResponse {
	var method = http.MethodGet
	var body []byte
	if input != nil {
		method = http.MethodPost
		body, _ = json.Marshal(input)
	}
	req, err := http.NewRequest(method, address, bytes.NewReader(body))
	if err != nil {
		return testResponse{err: err}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Idempotency-Key", key)
	resp, err := client.Do(req)
	if err != nil {
		return testResponse{err: err}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	return testResponse{resp.StatusCode, data, err}
}

func decodeResponse[T any](t *testing.T, r testResponse, want int) T {
	t.Helper()
	var result T
	if r.err != nil || r.status != want {
		t.Fatalf("HTTP %d, want %d: %s %v", r.status, want, r.body, r.err)
	}
	if err := json.Unmarshal(r.body, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestPostgresWorkflow(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL to a dedicated PostgreSQL database")
	}
	ctx := context.Background()
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	otherDB, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer otherDB.Close()
	a := httptest.NewServer(service{db: db}.routes())
	defer a.Close()
	b := httptest.NewServer(service{db: otherDB}.routes())
	defer b.Close()
	client := a.Client()
	batch := "test-" + newID(6)
	tokens := map[string]string{}
	roles := []string{"dispatch", "erp", "registry", "driver", "gate", "scale", "yard", "print", "shipper", "checker"}
	for _, role := range roles {
		token := newID(32)
		hash := sha256.Sum256([]byte(token))
		_, err := db.Exec(ctx, `INSERT INTO accounts(id,role,token_hash) VALUES($1,$2,$3)`, batch+"-"+role, role, hash[:])
		if err != nil {
			t.Fatal(err)
		}
		tokens[role] = token
	}
	post := func(role, path string, input any, want int) {
		t.Helper()
		decodeResponse[map[string]any](t, call(client, a.URL+path, tokens[role], newID(10), input), want)
	}
	driver := batch + "-driver"
	plate := "皖K" + batch
	driverRecord := driverInput{ID: driver, Name: "测试司机", Plate: plate, Approved: true, Reason: "集成测试"}
	post("registry", "/api/drivers", driverRecord, 200)
	order := orderInput{ID: batch, Revision: 1, Product: "复合肥", FormulaVersion: "v1", Formula: "15-15-15", TotalKG: 1000}
	post("erp", "/api/orders", order, 200)
	amount := allocation{batch, driver, plate, 600}
	results := make([]testResponse, 2)
	keys := []string{newID(10), newID(10)}
	var wg sync.WaitGroup
	for i, server := range []string{a.URL, b.URL} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = call(client, server+"/api/waybills", tokens["dispatch"], keys[i], amount)
		}()
	}
	wg.Wait()
	var winner int
	if results[1].status == 200 {
		winner = 1
	}
	w := decodeResponse[waybill](t, results[winner], 200)
	decodeResponse[map[string]any](t, results[1-winner], 409)
	replayed := decodeResponse[waybill](t, call(client, b.URL+"/api/waybills", tokens["dispatch"], keys[winner], amount), 200)
	if replayed.ID != w.ID {
		t.Fatalf("request replay created a new waybill: %s != %s", replayed.ID, w.ID)
	}
	changed := amount
	changed.PlannedKG = 300
	decodeResponse[map[string]any](t, call(client, b.URL+"/api/waybills", tokens["dispatch"], keys[winner], changed), 409)
	checkOrder := func(reserved, shipped int64) {
		t.Helper()
		orders := decodeResponse[[]struct {
			Reserved int64 `json:"reserved_kg"`
			Shipped  int64 `json:"shipped_kg"`
		}](t, call(client, a.URL+"/api/orders?id="+batch, tokens["dispatch"], "", nil), 200)
		if len(orders) != 1 || orders[0].Reserved != reserved || orders[0].Shipped != shipped {
			t.Fatalf("unexpected order: %+v", orders)
		}
	}
	checkOrder(600, 0)
	second := decodeResponse[waybill](t, call(client, a.URL+"/api/waybills", tokens["dispatch"], newID(8), changed), 200)
	post("dispatch", "/api/waybills/"+second.ID+"/actions", actionInput{Action: "cancel", Version: second.Version, Reason: "撤销测试"}, 200)
	checkOrder(600, 0)
	order.Revision, order.FormulaVersion, order.Formula = 2, "v2", "14-16-15"
	post("erp", "/api/orders", order, 200)
	actionPath := "/api/waybills/" + w.ID + "/actions"
	step := func(role, name string, update func(*actionInput), status int) {
		t.Helper()
		in := actionInput{Action: name, Version: w.Version}
		if update != nil {
			update(&in)
		}
		r := call(client, b.URL+actionPath, tokens[role], newID(10), in)
		if status == 200 {
			w = decodeResponse[waybill](t, r, status)
		} else {
			decodeResponse[map[string]any](t, r, status)
		}
	}
	step("driver", "accept", nil, 200)
	if w.Formula != "" {
		t.Fatal("driver response included formula")
	}
	driverRecord.Blacklisted = true
	post("registry", "/api/drivers", driverRecord, 200)
	step("gate", "enter", nil, 409)
	step("gate", "enter", func(in *actionInput) { in.Reason = "人工核验放行" }, 200)
	weight := func(kg int64, reason string) func(*actionInput) {
		return func(in *actionInput) { in.WeightKG = &kg; in.Reason = reason }
	}
	step("scale", "tare", weight(2000, ""), 200)
	step("yard", "call", nil, 200)
	if w.TicketID == "" || w.FormulaVersion != "v1" {
		t.Fatalf("missing ticket or invalid snapshot: %+v", w)
	}
	step("yard", "formula_issue", func(in *actionInput) { in.Reason = "配方异常" }, 200)
	step("yard", "load", nil, 409)
	step("yard", "formula_check", func(in *actionInput) { in.FormulaVersion = "v2"; in.Reason = "复核" }, 409)
	step("yard", "formula_check", func(in *actionInput) { in.FormulaVersion = "v1"; in.Reason = "复核" }, 200)
	step("print", "print", nil, 400)
	step("print", "print", func(in *actionInput) { in.PaperConfirmed = true }, 200)
	step("yard", "load", nil, 200)
	step("checker", "shipper_sign", nil, 403)
	step("shipper", "shipper_sign", nil, 200)
	step("scale", "weigh", weight(1800, ""), 409)
	step("scale", "weigh", weight(2610, ""), 200)
	step("gate", "depart", nil, 409)
	step("checker", "verify", nil, 200)
	step("scale", "weigh", weight(2608, "复磅更正"), 200)
	if w.Checker != "" || w.NetKG == nil || *w.NetKG != 608 {
		t.Fatalf("reweigh failed to invalidate verification or update net weight: %+v", w)
	}
	step("checker", "verify", nil, 200)
	step("gate", "depart", nil, 200)
	checkOrder(0, 600)
	step("driver", "receive", nil, 200)
	if w.State != "received" {
		t.Fatalf("unexpected final state: %+v", w)
	}
	timeline := decodeResponse[[]map[string]any](t, call(client, a.URL+fmt.Sprintf("/api/waybills/%s/events", w.ID), tokens["dispatch"], "", nil), 200)
	if int64(len(timeline)) != w.Version {
		t.Fatalf("event sequence incomplete: %d vs version %d", len(timeline), w.Version)
	}
}
