package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
	"time"
)

type productUpdate struct {
	ID          string
	Title       *string
	Category    *string
	Subtitle    *string
	Price       int64
	ListPrice   int64
	MemberPrice int64
	Floor       int64
	Stock       *int64
	Active      json.RawMessage
	ImageData   string
}

func (s *store) updateProduct(ctx context.Context, input productUpdate) error {
	return transaction(ctx, s.writer, func(q queries) error {
		id := field(input.ID, 32)
		var p product
		if id != "" {
			var err error
			p, err = scanProduct(q.row("SELECT "+productFields+" FROM products WHERE id=?", id))
			if err != nil {
				return notFound(err, "商品不存在")
			}
		}
		if input.Title != nil {
			p.Title = field(*input.Title, 65)
		}
		if input.Subtitle != nil {
			p.Subtitle = field(*input.Subtitle, 90)
		}
		if input.Category != nil {
			p.Category = *input.Category
		}
		if p.Title == "" || !slices.Contains(s.catalog.Categories, p.Category) {
			return invalid(400, "请填写商品名称并选择品类")
		}
		if !between(input.ListPrice, 1, 100000000) || !between(input.Price, 1, input.ListPrice) ||
			!between(input.MemberPrice, 1, input.Price) || !between(input.Floor, 1, input.MemberPrice) {
			return invalid(400, "价格必须满足底价 ≤ 会员价 ≤ 售价 ≤ 划线价")
		}
		if input.Stock == nil || !between(*input.Stock, 0, 1000000) {
			return invalid(400, "库存须为非负整数")
		}
		if id != "" {
			f, err := campaign(q)
			if err != nil {
				return err
			}
			if f != nil && f.End > time.Now().UnixMilli() {
				var price int64
				err := q.row("SELECT price FROM deals WHERE campaign=? AND product=?", f.ID, id).Scan(&price)
				if err == nil && !between(price, input.Floor, input.MemberPrice-1) {
					return invalid(400, "调价与当前秒杀冲突，请先调整活动")
				}
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
			}
		}
		if input.ImageData != "" {
			data, err := base64.StdEncoding.Strict().DecodeString(input.ImageData)
			if err != nil || len(data) <= 16 || len(data) > 185000 || !bytes.Equal(data[:4], []byte("RIFF")) ||
				!bytes.Equal(data[8:12], []byte("WEBP")) || uint64(binary.LittleEndian.Uint32(data[4:8]))+8 != uint64(len(data)) {
				return invalid(400, "请上传 185 KB 内的 WebP 商品图片")
			}
			p.Image = "upload-" + hash(data)[:24] + ".webp"
			if err := q.exec("INSERT OR IGNORE INTO media_assets VALUES (?,?)", p.Image, data); err != nil {
				return err
			}
		}
		if p.Image == "" {
			return invalid(400, "请上传商品图片")
		}
		active := !bytes.Equal(input.Active, []byte("false")) && !bytes.Equal(input.Active, []byte("0"))
		if id == "" {
			return q.exec("INSERT INTO products (id,title,category,subtitle,price,listPrice,memberPrice,floor,stock,image,badge,active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
				"sku-"+randomID(6), p.Title, p.Category, p.Subtitle, input.Price, input.ListPrice, input.MemberPrice, input.Floor,
				*input.Stock, p.Image, "自营精选", active)
		}
		return q.exec("UPDATE products SET title=?,category=?,subtitle=?,price=?,listPrice=?,memberPrice=?,floor=?,stock=?,active=?,image=? WHERE id=?",
			p.Title, p.Category, p.Subtitle, input.Price, input.ListPrice, input.MemberPrice, input.Floor, *input.Stock, active, p.Image, id)
	})
}

type campaignUpdate struct {
	Start *int64
	End   int64
	Deals []struct {
		Product string
		Price   int64
		Limit   int64
	}
}

func (s *store) updateFlash(ctx context.Context, input campaignUpdate) error {
	if input.Start == nil || !between(*input.Start, 0, 9999999999999) || !between(input.End, *input.Start+1, 9999999999999) {
		return invalid(400, "请输入有效的活动时段")
	}
	if input.Deals == nil || len(input.Deals) > 20 {
		return invalid(400, "活动商品格式无效")
	}
	return transaction(ctx, s.writer, func(q queries) error {
		seen := make(map[string]bool)
		deals := make([]deal, 0, len(input.Deals))
		for _, d := range input.Deals {
			if seen[d.Product] {
				return invalid(400, "活动商品不可重复")
			}
			seen[d.Product] = true
			p, err := activeProduct(q, d.Product)
			if errors.Is(err, sql.ErrNoRows) || (err == nil && (!between(d.Price, p.Floor, p.MemberPrice-1) || !between(d.Limit, 1, p.Stock))) {
				return invalid(400, "秒杀价或活动库存超出商品允许范围")
			}
			if err != nil {
				return err
			}
			deals = append(deals, deal{d.Product, d.Price, d.Limit, d.Limit})
		}
		return createCampaign(q, *input.Start, input.End, deals)
	})
}

func cleanProducts(q queries, input []string, limit int, message string) ([]string, error) {
	if input == nil || len(input) > limit {
		return nil, invalid(400, message)
	}
	result := make([]string, 0, len(input))
	for _, id := range input {
		if slices.Contains(result, id) {
			continue
		}
		if _, err := activeProduct(q, id); errors.Is(err, sql.ErrNoRows) {
			return nil, invalid(400, message)
		} else if err != nil {
			return nil, err
		}
		result = append(result, id)
	}
	return result, nil
}

func (s *store) updateLive(ctx context.Context, live liveRoom) error {
	live.Title, live.Host, live.Source = field(live.Title, 90), field(live.Host, 45), field(live.Source, 700)
	if live.Title == "" || live.Host == "" || !slices.Contains([]string{"live", "replay", "scheduled"}, live.Status) {
		return invalid(400, "请填写直播标题、主播和有效状态")
	}
	if live.Status != "scheduled" && live.Source == "" {
		return invalid(400, "请提供直播或回放地址")
	}
	if live.Source != "" && live.Source != s.catalog.Live.Source {
		u, err := url.Parse(live.Source)
		if err != nil || u.Scheme != "https" || u.Host == "" || strings.ContainsAny(live.Source, " \t\r\n") {
			return invalid(400, "请输入 HTTPS 视频地址")
		}
	}
	return transaction(ctx, s.writer, func(q queries) error {
		var err error
		live.Products, err = cleanProducts(q, live.Products, 12, "直播商品不存在或已下架")
		if err != nil {
			return err
		}
		return saveSetting(q, "live", live)
	})
}

func (s *store) updateShowroom(ctx context.Context, input showroom) error {
	input.Name, input.Address, input.Hours = field(input.Name, 55), field(input.Address, 120), field(input.Hours, 70)
	if input.Name == "" || input.Address == "" || input.Hours == "" {
		return invalid(400, "请填写展厅名称、地址和营业时间")
	}
	return transaction(ctx, s.writer, func(q queries) error {
		products, err := cleanProducts(q, input.Products, 30, "展厅商品不存在或已下架")
		if err != nil {
			return err
		}
		stores, err := setting(q, "showrooms", s.catalog.Showrooms)
		if err != nil {
			return err
		}
		stores = slices.Clone(stores)
		for i, store := range stores {
			if store.ID == input.ID {
				stores[i] = showroom{store.ID, store.City, input.Name, input.Address, input.Hours, products}
				return saveSetting(q, "showrooms", stores)
			}
		}
		return invalid(404, "展厅不存在")
	})
}

func (s *store) operatorData(ctx context.Context) (operatorData, error) {
	var data operatorData
	err := transaction(ctx, s.reader, func(q queries) error {
		var err error
		data.storefront, err = s.storefront(q, true)
		if err != nil {
			return err
		}
		data.Orders, err = orders(q, "ORDER BY created DESC LIMIT 150")
		if err != nil {
			return err
		}
		data.Payouts, err = collect(q, func(row scanner) (operatorPayout, error) {
			var p operatorPayout
			err := row.Scan(&p.ID, &p.Amount, &p.Status, &p.Created, &p.Updated, &p.Reference, &p.Member, &p.Name, &p.Account)
			return p, err
		}, `SELECT p.id,p.amount,p.status,p.created,p.updated,p.reference,p.member,m.name,m.account
			FROM payouts p JOIN members m ON m.id=p.member
			ORDER BY CASE p.status WHEN 'requested' THEN 0 ELSE 1 END,p.created DESC LIMIT 150`)
		if err != nil {
			return err
		}
		data.Analytics = make([]showroomAnalytics, 0, len(data.Showrooms))
		for _, store := range data.Showrooms {
			a := showroomAnalytics{showroom: store}
			err := q.row(`SELECT (SELECT COUNT(*) FROM showroom_visits WHERE showroom=?),
				COUNT(*), COALESCE(SUM(total),0) FROM orders WHERE showroom=? AND status IN ('paid','shipped','ready','completed')`,
				store.ID, store.ID).Scan(&a.Visits, &a.Orders, &a.Sales)
			if err != nil {
				return err
			}
			data.Analytics = append(data.Analytics, a)
		}
		return nil
	})
	return data, err
}
