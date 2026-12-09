package main

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestPaymentAfterExpiryReleasesInventory(t *testing.T) {
	ctx := context.Background()
	db, err := openStore(ctx, filepath.Join(t.TempDir(), "retail.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.close)
	token, err := db.authenticate(ctx, credentials{Account: "expiry@example.com", Password: "🔐🔐🔐🔐"}, true, "")
	if err != nil {
		t.Fatal(err)
	}
	a, err := db.session(ctx, token)
	if err != nil || a.Member == nil {
		t.Fatalf("load member session: %v", err)
	}
	q := queries{ctx, db.writer}
	if err := q.exec("UPDATE members SET points=100 WHERE id=?", *a.Member); err != nil {
		t.Fatal(err)
	}
	before, err := db.front(ctx)
	if err != nil {
		t.Fatal(err)
	}
	id := "sh-jingan"
	input := checkoutInput{
		checkout: checkout{Items: []cartItem{{ID: "bottle", Quantity: 1, Flash: true}}, Delivery: "pickup", Showroom: &id, PointsUsed: 100},
		Request:  "test-order-expiry", Contact: "顾客", Phone: "13800000000",
	}
	price, err := db.quote(ctx, a.Member, input.checkout)
	if err != nil {
		t.Fatal(err)
	}
	input.ExpectedTotal = &price.Total
	order, err := db.placeOrder(ctx, *a.Member, input)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.exec("UPDATE orders SET created=? WHERE id=?", time.Now().Add(-31*time.Minute).UnixMilli(), order.ID); err != nil {
		t.Fatal(err)
	}
	var problem *apiError
	if _, err := db.orderAction(ctx, order.ID, "pay", a, ""); !errors.As(err, &problem) || problem.status != 409 {
		t.Fatalf("late payment must fail with 409, got %v", err)
	}
	if err := db.expire(ctx); err != nil {
		t.Fatal(err)
	}
	all, err := db.orders(ctx, *a.Member)
	if err != nil || len(all) != 1 || all[0].Status != "cancelled" {
		t.Fatalf("order must be cancelled: %+v, %v", all, err)
	}
	after, err := db.front(ctx)
	if err != nil || after.Flash.Deals[0] != before.Flash.Deals[0] || after.Products[1].Stock != before.Products[1].Stock {
		t.Fatalf("stock and flash allocation must be restored once: %v", err)
	}
	profile, err := db.profile(ctx, a.Member)
	if err != nil || profile.Points != 100 {
		t.Fatalf("reserved points must be returned: %+v, %v", profile, err)
	}
}
