package main

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

//go:embed catalog.json
var catalogJSON []byte

const (
	freeShipping = 19900
	shippingFee  = 1000
	pointsRate   = 100
	commissionPC = 5
)

type catalog struct {
	Categories []string
	Showrooms  []showroom
	Products   []product
	Deals      []deal
	Live       liveRoom
}

type store struct {
	reader  *sql.DB
	writer  *sql.DB
	catalog catalog
}

func openStore(ctx context.Context, path string) (*store, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0750); err != nil {
		return nil, err
	}
	file := filepath.ToSlash(path)
	if !strings.HasPrefix(file, "/") {
		file = "/" + file
	}
	location := url.URL{Scheme: "file", Path: file}
	params := url.Values{"_pragma": {"busy_timeout(5000)", "foreign_keys(1)"}}
	location.RawQuery = params.Encode()
	reader, err := sql.Open("sqlite", location.String())
	if err != nil {
		return nil, err
	}
	reader.SetMaxOpenConns(8)
	params.Set("_txlock", "immediate")
	location.RawQuery = params.Encode()
	writer, err := sql.Open("sqlite", location.String())
	if err != nil {
		reader.Close()
		return nil, err
	}
	writer.SetMaxOpenConns(1)
	s := &store{reader: reader, writer: writer}
	if err := s.initialize(ctx); err != nil {
		s.close()
		return nil, err
	}
	return s, nil
}

func (s *store) close() {
	s.reader.Close()
	s.writer.Close()
}

type sqlRunner interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type scanner interface {
	Scan(...any) error
}

type queries struct {
	ctx context.Context
	sqlRunner
}

func (q queries) exec(statement string, args ...any) error {
	_, err := q.ExecContext(q.ctx, statement, args...)
	return err
}

func (q queries) row(statement string, args ...any) *sql.Row {
	return q.QueryRowContext(q.ctx, statement, args...)
}

func collect[T any](q queries, scan func(scanner) (T, error), statement string, args ...any) ([]T, error) {
	rows, err := q.QueryContext(q.ctx, statement, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]T, 0)
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func transaction(ctx context.Context, db *sql.DB, work func(queries) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := work(queries{ctx, tx}); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *store) initialize(ctx context.Context) error {
	if err := json.Unmarshal(catalogJSON, &s.catalog); err != nil {
		return err
	}
	if _, err := s.writer.ExecContext(ctx, "PRAGMA journal_mode = WAL"); err != nil {
		return err
	}
	return transaction(ctx, s.writer, func(q queries) error {
		if err := q.exec(schema); err != nil {
			return err
		}
		seeded, err := setting(q, "seeded", false)
		if err != nil || seeded {
			return err
		}
		for _, p := range s.catalog.Products {
			if err := q.exec("INSERT INTO products (id,title,category,subtitle,price,listPrice,memberPrice,floor,stock,image,badge,active) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)",
				p.ID, p.Title, p.Category, p.Subtitle, p.Price, p.ListPrice, p.MemberPrice, p.Floor, p.Stock, p.Image, p.Badge); err != nil {
				return err
			}
		}
		now := time.Now()
		if err := createCampaign(q, now.UnixMilli(), now.Add(24*time.Hour-44*time.Second).UnixMilli(), s.catalog.Deals); err != nil {
			return err
		}
		return saveSetting(q, "seeded", true)
	})
}

func setting[T any](q queries, key string, fallback T) (T, error) {
	var raw string
	err := q.row("SELECT value FROM settings WHERE key=?", key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return fallback, nil
	}
	var value T
	if err == nil {
		err = json.Unmarshal([]byte(raw), &value)
	}
	return value, err
}

func saveSetting(q queries, key string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return q.exec("INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, string(raw))
}

func createCampaign(q queries, start, end int64, deals []deal) error {
	result, err := q.ExecContext(q.ctx, "INSERT INTO campaigns(start,end) VALUES (?,?)", start, end)
	if err != nil {
		return err
	}
	id, err := result.LastInsertId()
	if err != nil {
		return err
	}
	for _, d := range deals {
		if err := q.exec("INSERT INTO deals VALUES (?,?,?,?,?)", id, d.Product, d.Price, d.Remaining, d.Capacity); err != nil {
			return err
		}
	}
	return saveSetting(q, "campaign", id)
}

func campaign(q queries) (*flash, error) {
	id, err := setting(q, "campaign", int64(-1))
	if err != nil {
		return nil, err
	}
	f := &flash{}
	err = q.row("SELECT id,start,end FROM campaigns WHERE id=?", id).Scan(&f.ID, &f.Start, &f.End)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return f, err
}

func scanDeal(row scanner) (deal, error) {
	var d deal
	err := row.Scan(&d.Product, &d.Price, &d.Remaining, &d.Capacity)
	return d, err
}

const productFields = "id,title,category,subtitle,price,listPrice,memberPrice,floor,stock,image,badge,active"

func scanProduct(row scanner) (product, error) {
	var p product
	err := row.Scan(&p.ID, &p.Title, &p.Category, &p.Subtitle, &p.Price, &p.ListPrice, &p.MemberPrice,
		&p.Floor, &p.Stock, &p.Image, &p.Badge, &p.Active)
	return p, err
}

func activeProduct(q queries, id string) (product, error) {
	return scanProduct(q.row("SELECT "+productFields+" FROM products WHERE id=? AND active=1", id))
}

func (s *store) storefront(q queries, operator bool) (storefront, error) {
	view := storefront{Now: time.Now().UnixMilli(), Categories: s.catalog.Categories, Commerce: map[string]any{
		"freeShipping": freeShipping, "shipping": shippingFee, "pointsRate": pointsRate, "commissionRate": float64(commissionPC) / 100,
	}}
	var err error
	if view.Showrooms, err = setting(q, "showrooms", s.catalog.Showrooms); err != nil {
		return view, err
	}
	if view.Live, err = setting(q, "live", s.catalog.Live); err != nil {
		return view, err
	}
	where := " WHERE active=1"
	if operator {
		where = ""
	}
	view.Products, err = collect(q, scanProduct, "SELECT "+productFields+" FROM products"+where+" ORDER BY rowid")
	if err != nil {
		return view, err
	}
	if !operator {
		for i := range view.Products {
			view.Products[i].Floor, view.Products[i].Active = 0, nil
		}
	}
	view.Flash, err = campaign(q)
	if err == nil && view.Flash != nil {
		view.Flash.Deals, err = collect(q, scanDeal, "SELECT product,price,remaining,capacity FROM deals WHERE campaign=? ORDER BY rowid", view.Flash.ID)
	}
	return view, err
}

func (s *store) front(ctx context.Context) (storefront, error) {
	var result storefront
	err := transaction(ctx, s.reader, func(q queries) error {
		var err error
		result, err = s.storefront(q, false)
		return err
	})
	return result, err
}

func (s *store) visit(ctx context.Context, visitor, id string) error {
	for _, showroom := range s.catalog.Showrooms {
		if showroom.ID == id {
			return (queries{ctx, s.writer}).exec("INSERT OR IGNORE INTO showroom_visits VALUES (?,?,?)", visitor, id, time.Now().UnixMilli())
		}
	}
	return nil
}

func (s *store) media(ctx context.Context, name string) ([]byte, error) {
	var data []byte
	err := (queries{ctx, s.reader}).row("SELECT data FROM media_assets WHERE name=?", name).Scan(&data)
	return data, err
}

type apiError struct {
	status  int
	message string
}

func (e *apiError) Error() string { return e.message }

func invalid(status int, message string) error { return &apiError{status, message} }

func field(value string, size int) string {
	value = strings.TrimFunc(value, func(r rune) bool {
		switch r {
		case '\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680',
			'\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff':
			return true
		}
		return r >= '\u2000' && r <= '\u200a'
	})
	for index, r := range value {
		size -= utf16Width(r)
		if size < 0 {
			return value[:index]
		}
	}
	return value
}

func utf16Width(r rune) int {
	if r > '\uffff' {
		return 2
	}
	return 1
}

func utf16Length(s string) int {
	length := 0
	for _, r := range s {
		length += utf16Width(r)
	}
	return length
}

func between(value, low, high int64) bool { return value >= low && value <= high }

func notFound(err error, message string) error {
	if errors.Is(err, sql.ErrNoRows) {
		return invalid(404, message)
	}
	return err
}

func requireStock(q queries, statement string, args ...any) error {
	result, err := q.ExecContext(q.ctx, statement, args...)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return fmt.Errorf("unexpected stock change: %d rows", count)
	}
	return nil
}
