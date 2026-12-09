package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"sort"
	"strings"
	"time"
)

const orderTimeout = 30 * time.Minute

var (
	requestPattern = regexp.MustCompile(`(?i)^[a-z0-9-]{12,64}$`)
	phonePattern   = regexp.MustCompile(`^\+?[\d -]{7,20}$`)
)

func (s *store) normalizeOrder(input checkout) (checkout, error) {
	if !between(int64(len(input.Items)), 1, 40) {
		return input, invalid(400, "请选择结算商品")
	}
	seen := make(map[string]bool)
	for _, item := range input.Items {
		if item.ID == "" || !between(item.Quantity, 1, 20) {
			return input, invalid(400, "商品或数量无效")
		}
		if seen[item.ID] {
			return input, invalid(400, "同款商品请合并结算")
		}
		seen[item.ID] = true
	}
	sort.Slice(input.Items, func(i, j int) bool { return input.Items[i].ID < input.Items[j].ID })
	if input.Delivery != "pickup" {
		input.Delivery = "ship"
	}
	if input.Showroom != nil && !s.validShowroom(*input.Showroom) {
		input.Showroom = nil
	}
	switch input.Channel {
	case "storefront", "live", "flash", "showroom":
	default:
		input.Channel = "storefront"
	}
	if !between(input.PointsUsed, 0, 100000000) {
		return input, invalid(400, "积分数值无效")
	}
	return input, nil
}

func (s *store) validShowroom(id string) bool {
	for _, showroom := range s.catalog.Showrooms {
		if showroom.ID == id {
			return true
		}
	}
	return false
}

func priceOrder(q queries, memberID *int64, data checkout) (quote, error) {
	var balance int64
	if memberID != nil {
		if err := q.row("SELECT points FROM members WHERE id=?", *memberID).Scan(&balance); err != nil {
			return quote{}, err
		}
	}
	f, err := campaign(q)
	if err != nil {
		return quote{}, err
	}
	result := quote{Items: make([]quotedItem, 0, len(data.Items))}
	now := time.Now().UnixMilli()
	for _, item := range data.Items {
		p, err := activeProduct(q, item.ID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && p.Stock < item.Quantity) {
			return quote{}, invalid(409, "商品库存不足或已下架")
		}
		if err != nil {
			return quote{}, err
		}
		line := quotedItem{cartItem: item, Title: p.Title, Image: p.Image, Price: p.Price}
		if memberID != nil {
			line.Price = p.MemberPrice
		}
		if item.Flash {
			noDeal := invalid(409, p.Title+"的秒杀已结束或余量不足")
			if f == nil || now < f.Start || now >= f.End {
				return quote{}, noDeal
			}
			deal, err := scanDeal(q.row("SELECT product,price,remaining,capacity FROM deals WHERE campaign=? AND product=?", f.ID, p.ID))
			if errors.Is(err, sql.ErrNoRows) {
				return quote{}, noDeal
			}
			if err != nil {
				return quote{}, err
			}
			if deal.Remaining < item.Quantity || !between(deal.Price, p.Floor, p.MemberPrice-1) {
				return quote{}, noDeal
			}
			line.Price, line.Campaign = deal.Price, &f.ID
		}
		result.Items = append(result.Items, line)
		result.Subtotal += line.Price * line.Quantity
	}
	if data.Delivery != "pickup" && result.Subtotal < freeShipping {
		result.Shipping = shippingFee
	}
	result.MaxPoints = max(0, min(balance, result.Subtotal/10))
	if data.PointsUsed > result.MaxPoints {
		return quote{}, invalid(409, "可用积分不足或超出本单抵扣上限")
	}
	paid := result.Subtotal - data.PointsUsed
	result.Total, result.PointsEarned, result.Commission = paid+result.Shipping, paid/pointsRate, paid*commissionPC/100
	return result, nil
}

func (s *store) quote(ctx context.Context, member *int64, input checkout) (quote, error) {
	data, err := s.normalizeOrder(input)
	if err != nil {
		return quote{}, err
	}
	var result quote
	err = transaction(ctx, s.reader, func(q queries) error {
		result, err = priceOrder(q, member, data)
		return err
	})
	return result, err
}

const orderFields = "id,member,status,created,subtotal,shipping,pointsUsed,pointsEarned,total,showroom,channel,delivery,contact,phone,address,tracking,fingerprint,referrer,commission"

func scanOrder(row scanner) (order, error) {
	var o order
	err := row.Scan(&o.ID, &o.Member, &o.Status, &o.Created, &o.Subtotal, &o.Shipping, &o.PointsUsed, &o.PointsEarned,
		&o.Total, &o.Showroom, &o.Channel, &o.Delivery, &o.Contact, &o.Phone, &o.Address, &o.Tracking, &o.fingerprint, &o.referrer, &o.commission)
	return o, err
}

func loadOrderItems(q queries, o *order) error {
	var err error
	o.Items, err = collect(q, func(row scanner) (orderItem, error) {
		var item orderItem
		err := row.Scan(&item.OrderID, &item.Product, &item.Title, &item.Image, &item.Quantity, &item.Price, &item.Campaign)
		return item, err
	}, "SELECT orderId,product,title,image,quantity,price,campaign FROM order_items WHERE orderId=? ORDER BY rowid", o.ID)
	return err
}

func orders(q queries, tail string, args ...any) ([]order, error) {
	all, err := collect(q, scanOrder, "SELECT "+orderFields+" FROM orders "+tail, args...)
	if err != nil {
		return nil, err
	}
	for i := range all {
		if err := loadOrderItems(q, &all[i]); err != nil {
			return nil, err
		}
	}
	return all, nil
}

func (s *store) orders(ctx context.Context, member int64) ([]order, error) {
	var all []order
	err := transaction(ctx, s.reader, func(q queries) error {
		var err error
		all, err = orders(q, "WHERE member=? ORDER BY created DESC", member)
		return err
	})
	return all, err
}

func checkoutFingerprint(input checkoutInput) (string, error) {
	var raw bytes.Buffer
	encoder := json.NewEncoder(&raw)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(struct {
		Data    checkout `json:"data"`
		Contact string   `json:"contact"`
		Phone   string   `json:"phone"`
		Address string   `json:"address"`
	}{input.checkout, input.Contact, input.Phone, input.Address})
	if err != nil {
		return "", err
	}
	// JSON.stringify leaves Unicode line separators literal. Preserve escaped backslashes.
	jsonBytes := bytes.TrimSuffix(raw.Bytes(), []byte{'\n'})
	var legacy bytes.Buffer
	for i := 0; i < len(jsonBytes); i++ {
		if jsonBytes[i] == '\\' && i+1 < len(jsonBytes) {
			switch {
			case bytes.HasPrefix(jsonBytes[i:], []byte(`\u2028`)):
				legacy.WriteRune('\u2028')
				i += 5
			case bytes.HasPrefix(jsonBytes[i:], []byte(`\u2029`)):
				legacy.WriteRune('\u2029')
				i += 5
			default:
				legacy.WriteByte(jsonBytes[i])
				i++
				legacy.WriteByte(jsonBytes[i])
			}
			continue
		}
		legacy.WriteByte(jsonBytes[i])
	}
	return hash(legacy.Bytes()), nil
}

func (s *store) placeOrder(ctx context.Context, member int64, input checkoutInput) (order, error) {
	var err error
	if input.checkout, err = s.normalizeOrder(input.checkout); err != nil {
		return order{}, err
	}
	input.Contact, input.Phone = field(input.Contact, 40), field(input.Phone, 32)
	input.Request, input.Address = field(input.Request, 64), field(input.Address, 200)
	if !requestPattern.MatchString(input.Request) {
		return order{}, invalid(400, "提交标识无效")
	}
	if input.Contact == "" || !phonePattern.MatchString(input.Phone) {
		return order{}, invalid(400, "请填写联系人及正确的联系电话")
	}
	if input.Delivery == "pickup" {
		input.Address = ""
	}
	if (input.Delivery == "pickup" && input.Showroom == nil) || (input.Delivery == "ship" && utf16Length(input.Address) < 5) {
		return order{}, invalid(400, "请填写收货地址或选择自提展厅")
	}
	fingerprint, err := checkoutFingerprint(input)
	if err != nil {
		return order{}, err
	}
	var result order
	err = transaction(ctx, s.writer, func(q queries) error {
		retry, err := scanOrder(q.row("SELECT "+orderFields+" FROM orders WHERE member=? AND request=?", member, input.Request))
		if err == nil {
			if retry.fingerprint != fingerprint {
				return invalid(409, "提交内容有变更，请重新结算")
			}
			result = retry
			return loadOrderItems(q, &result)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		pricing, err := priceOrder(q, &member, input.checkout)
		if err != nil {
			return err
		}
		if input.ExpectedTotal == nil || *input.ExpectedTotal != pricing.Total {
			return invalid(409, "价格或优惠已变化，请重新确认结算金额")
		}
		var referrer *int64
		if err := q.row("SELECT referrer FROM members WHERE id=?", member).Scan(&referrer); err != nil {
			return err
		}
		commission := int64(0)
		if referrer != nil {
			commission = pricing.Commission
		}
		id := "QX" + strings.ToUpper(randomID(8))
		if err := q.exec(`INSERT INTO orders(id,member,request,fingerprint,status,created,subtotal,shipping,
			pointsUsed,pointsEarned,total,referrer,commission,showroom,channel,delivery,contact,phone,address)
			VALUES (?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, member, input.Request, fingerprint,
			time.Now().UnixMilli(), pricing.Subtotal, pricing.Shipping, input.PointsUsed, pricing.PointsEarned, pricing.Total,
			referrer, commission, input.Showroom, input.Channel, input.Delivery, input.Contact, input.Phone, input.Address); err != nil {
			return err
		}
		for _, line := range pricing.Items {
			if err := reserve(q, id, line); err != nil {
				return err
			}
		}
		if err := changePoints(q, member, id, "points_use", -input.PointsUsed); err != nil {
			return err
		}
		result, err = scanOrder(q.row("SELECT "+orderFields+" FROM orders WHERE id=?", id))
		if err != nil {
			return err
		}
		return loadOrderItems(q, &result)
	})
	return result, err
}

func reserve(q queries, orderID string, item quotedItem) error {
	if err := requireStock(q, "UPDATE products SET stock=stock-? WHERE id=? AND stock>=?", item.Quantity, item.ID, item.Quantity); err != nil {
		return err
	}
	if item.Campaign != nil {
		if err := requireStock(q, "UPDATE deals SET remaining=remaining-? WHERE campaign=? AND product=? AND remaining>=?",
			item.Quantity, *item.Campaign, item.ID, item.Quantity); err != nil {
			return err
		}
	}
	return q.exec("INSERT INTO order_items VALUES (?,?,?,?,?,?,?)",
		orderID, item.ID, item.Title, item.Image, item.Quantity, item.Price, item.Campaign)
}

func changePoints(q queries, member int64, orderID, category string, amount int64) error {
	if amount == 0 {
		return nil
	}
	if err := q.exec("UPDATE members SET points=points+? WHERE id=?", amount, member); err != nil {
		return err
	}
	return record(q, member, orderID, category, amount)
}

func restock(q queries, o order) error {
	for _, item := range o.Items {
		if err := q.exec("UPDATE products SET stock=stock+? WHERE id=?", item.Quantity, item.Product); err != nil {
			return err
		}
		if item.Campaign != nil {
			if err := q.exec("UPDATE deals SET remaining=remaining+? WHERE campaign=? AND product=?", item.Quantity, *item.Campaign, item.Product); err != nil {
				return err
			}
		}
	}
	return changePoints(q, o.Member, o.ID, "points_return", o.PointsUsed)
}

func settle(q queries, o order, reverse bool) error {
	direction, points, commission := int64(1), "points_earn", "commission"
	if reverse {
		direction, points, commission = -1, "points_reversal", "commission_reversal"
	}
	if err := q.exec("UPDATE members SET purchased=purchased+? WHERE id=?", direction*(o.Subtotal-o.PointsUsed), o.Member); err != nil {
		return err
	}
	if err := changePoints(q, o.Member, o.ID, points, direction*o.PointsEarned); err != nil {
		return err
	}
	if o.referrer != nil {
		return record(q, *o.referrer, o.ID, commission, direction*o.commission)
	}
	return nil
}

var transitions = map[string]struct {
	from, to string
	operator bool
}{
	"pay": {"pending", "paid", false}, "cancel": {"pending", "cancelled", false},
	"ship": {"paid", "shipped", true}, "pickup": {"paid", "ready", true},
	"receive": {"shipped", "completed", false}, "collected": {"ready", "completed", true},
	"refund": {"paid", "refunded", true},
}

func (s *store) orderAction(ctx context.Context, id, action string, a actor, tracking string) (order, error) {
	var result order
	var actionErr error
	err := transaction(ctx, s.writer, func(q queries) error {
		o, err := scanOrder(q.row("SELECT "+orderFields+" FROM orders WHERE id=?", id))
		if err != nil {
			return notFound(err, "订单不存在")
		}
		if !a.Operator && (a.Member == nil || o.Member != *a.Member) {
			return invalid(404, "订单不存在")
		}
		t, ok := transitions[action]
		if !ok || t.operator != a.Operator {
			return invalid(403, "无权执行此订单操作")
		}
		if err := loadOrderItems(q, &o); err != nil {
			return err
		}
		if o.Status == t.to {
			result = o
			return nil
		}
		if o.Status != t.from && !(action == "refund" && o.Status == "completed") {
			return invalid(409, "当前订单状态无法执行该操作")
		}
		if action == "pay" && o.Created <= time.Now().Add(-orderTimeout).UnixMilli() {
			if err := cancelPending(q, o); err != nil {
				return err
			}
			actionErr = invalid(409, "订单已超时取消，请重新下单")
			return nil
		}
		switch action {
		case "ship":
			if o.Delivery != "ship" {
				return invalid(400, "此订单需到店自提")
			}
			number := field(tracking, 60)
			if number == "" {
				return invalid(400, "请填写运单号")
			}
			o.Tracking = &number
		case "pickup":
			if o.Delivery != "pickup" {
				return invalid(400, "此订单需快递发货")
			}
		case "refund", "cancel":
			if err := restock(q, o); err != nil {
				return err
			}
			if action == "refund" && o.Status == "completed" {
				if err := settle(q, o, true); err != nil {
					return err
				}
			}
		}
		if t.to == "completed" {
			if err := settle(q, o, false); err != nil {
				return err
			}
		}
		o.Status = t.to
		result = o
		return q.exec("UPDATE orders SET status=?,tracking=? WHERE id=?", o.Status, o.Tracking, id)
	})
	if err == nil {
		err = actionErr
	}
	return result, err
}

func cancelPending(q queries, o order) error {
	if err := restock(q, o); err != nil {
		return err
	}
	return q.exec("UPDATE orders SET status='cancelled' WHERE id=?", o.ID)
}

func (s *store) expire(ctx context.Context) error {
	cutoff := time.Now().Add(-orderTimeout).UnixMilli()
	var expired bool
	err := (queries{ctx, s.reader}).row("SELECT EXISTS(SELECT 1 FROM orders WHERE status='pending' AND created<=?)", cutoff).Scan(&expired)
	if err != nil || !expired {
		return err
	}
	return transaction(ctx, s.writer, func(q queries) error {
		list, err := orders(q, "WHERE status='pending' AND created<=?", cutoff)
		if err != nil {
			return err
		}
		for _, o := range list {
			if err := cancelPending(q, o); err != nil {
				return err
			}
		}
		return nil
	})
}
