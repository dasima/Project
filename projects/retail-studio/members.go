package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"
)

const sessionAge = 30 * 24 * time.Hour

var accountPattern = regexp.MustCompile(`(?i)^(?:1\d{10}|[\w.+-]+@[\w.-]+\.[a-z]{2,})$`)

func randomID(size int) string {
	data := make([]byte, size)
	rand.Read(data)
	return hex.EncodeToString(data)
}

func hash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func memberPassword(password, salt string) (string, error) {
	key, err := scrypt.Key([]byte(password), []byte(salt), 16384, 8, 1, 32)
	return hex.EncodeToString(key), err
}

func scanMember(row scanner) (member, error) {
	var m member
	err := row.Scan(&m.ID, &m.Name, &m.Account, &m.Password, &m.Code, &m.Referrer, &m.Points, &m.Purchased)
	return m, err
}

const memberFields = "id,name,account,password,code,referrer,points,purchased"

func (s *store) authenticate(ctx context.Context, input credentials, signup bool, previous string) (string, error) {
	account := strings.ToLower(field(input.Account, 64))
	if !accountPattern.MatchString(account) {
		return "", invalid(400, "请输入有效手机号或邮箱")
	}
	if !between(int64(utf16Length(input.Password)), 8, 100) {
		return "", invalid(400, "密码长度为 8–100 位")
	}
	if !signup {
		q := queries{ctx, s.reader}
		person, err := scanMember(q.row("SELECT "+memberFields+" FROM members WHERE account=?", account))
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
		salt, expected, found := strings.Cut(person.Password, ":")
		if !found {
			salt, expected = "retail-login", strings.Repeat("0", 64)
		}
		candidate, err := memberPassword(input.Password, salt)
		if err != nil {
			return "", err
		}
		if !found || subtle.ConstantTimeCompare([]byte(candidate), []byte(expected)) != 1 {
			return "", invalid(401, "账号或密码不正确")
		}
		return s.issue(ctx, &person.ID, false, previous)
	}

	salt := randomID(16)
	encoded, err := memberPassword(input.Password, salt)
	if err != nil {
		return "", err
	}
	name := field(input.Name, 30)
	if name == "" {
		name = "栖选会员"
	}
	ref := strings.ToUpper(field(input.Ref, 24))
	var session string
	err = transaction(ctx, s.writer, func(q queries) error {
		var existing bool
		if err := q.row("SELECT EXISTS(SELECT 1 FROM members WHERE account=?)", account).Scan(&existing); err != nil {
			return err
		}
		if existing {
			return invalid(409, "此账号已注册，请直接登录")
		}
		var referrer *int64
		if ref != "" {
			err := q.row("SELECT id FROM members WHERE code=?", ref).Scan(&referrer)
			if errors.Is(err, sql.ErrNoRows) {
				return invalid(400, "推广码无效，请核对后重试")
			}
			if err != nil {
				return err
			}
		}
		result, err := q.ExecContext(ctx, "INSERT INTO members(account,name,password,code,referrer) VALUES (?,?,?,?,?)",
			account, name, salt+":"+encoded, strings.ToUpper(randomID(6)), referrer)
		if err != nil {
			return err
		}
		id, err := result.LastInsertId()
		if err != nil {
			return err
		}
		session, err = issueSession(q, &id, false, previous)
		return err
	})
	return session, err
}

func issueSession(q queries, member *int64, operator bool, previous string) (string, error) {
	token := randomID(32)
	now := time.Now()
	if err := q.exec("DELETE FROM sessions WHERE expires<=? OR token=?", now.UnixMilli(), hash([]byte(previous))); err != nil {
		return "", err
	}
	return token, q.exec("INSERT INTO sessions VALUES (?,?,?,?)", hash([]byte(token)), member, operator, now.Add(sessionAge).UnixMilli())
}

func (s *store) issue(ctx context.Context, member *int64, operator bool, previous string) (string, error) {
	var token string
	err := transaction(ctx, s.writer, func(q queries) error {
		var err error
		token, err = issueSession(q, member, operator, previous)
		return err
	})
	return token, err
}

func (s *store) session(ctx context.Context, token string) (actor, error) {
	var current actor
	if token == "" {
		return current, nil
	}
	q := queries{ctx, s.reader}
	err := q.row("SELECT member,operator FROM sessions WHERE token=? AND expires>?",
		hash([]byte(token)), time.Now().UnixMilli()).Scan(&current.Member, &current.Operator)
	if errors.Is(err, sql.ErrNoRows) {
		return actor{}, nil
	}
	return current, err
}

func (s *store) logout(ctx context.Context, token string) error {
	return (queries{ctx, s.writer}).exec("DELETE FROM sessions WHERE token=?", hash([]byte(token)))
}

func (s *store) profile(ctx context.Context, id *int64) (*memberProfile, error) {
	if id == nil {
		return nil, nil
	}
	p := &memberProfile{Level: "悦享会员"}
	err := transaction(ctx, s.reader, func(q queries) error {
		m, err := scanMember(q.row("SELECT "+memberFields+" FROM members WHERE id=?", *id))
		if err != nil {
			return err
		}
		p.Name, p.Account, p.Points, p.Purchased, p.Code = m.Name, m.Account, m.Points, m.Purchased, m.Code
		if p.Purchased >= 100000 {
			p.Level = "金卡会员"
		}
		info, err := commissions(q, *id)
		if err != nil {
			return err
		}
		p.Commission, p.CommissionBalance = info.earned, info.balance()
		if err := q.row("SELECT COUNT(*) FROM members WHERE referrer=?", *id).Scan(&p.Invited); err != nil {
			return err
		}
		p.Payouts, err = collect(q, scanPayout, "SELECT "+payoutFields+" FROM payouts WHERE member=? ORDER BY created DESC LIMIT 50", *id)
		if err != nil {
			return err
		}
		p.Ledger, err = collect(q, func(row scanner) (ledgerEntry, error) {
			var l ledgerEntry
			err := row.Scan(&l.Type, &l.Amount, &l.OrderID, &l.Created)
			return l, err
		}, "SELECT type,amount,orderId,created FROM ledger WHERE member=? ORDER BY id DESC LIMIT 50", *id)
		return err
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return p, err
}

func record(q queries, member int64, order, category string, amount int64) error {
	if amount == 0 {
		return nil
	}
	return q.exec("INSERT INTO ledger(member,orderId,type,amount,created) VALUES (?,?,?,?,?)",
		member, order, category, amount, time.Now().UnixMilli())
}

const payoutFields = "id,amount,status,created,updated,reference"

func scanPayout(row scanner) (payout, error) {
	var p payout
	err := row.Scan(&p.ID, &p.Amount, &p.Status, &p.Created, &p.Updated, &p.Reference)
	return p, err
}

type commissionAccount struct{ earned, paid, requested int64 }

func (c commissionAccount) balance() int64 { return c.earned - c.paid - c.requested }

func commissions(q queries, id int64) (commissionAccount, error) {
	var c commissionAccount
	err := q.row(`SELECT
		(SELECT COALESCE(SUM(amount),0) FROM ledger WHERE member=? AND type IN ('commission','commission_reversal')),
		COALESCE(SUM(CASE WHEN status='paid' THEN amount ELSE 0 END),0),
		COALESCE(SUM(CASE WHEN status='requested' THEN amount ELSE 0 END),0)
		FROM payouts WHERE member=?`, id, id).Scan(&c.earned, &c.paid, &c.requested)
	return c, err
}

func (s *store) requestPayout(ctx context.Context, member, amount int64) (string, error) {
	id := "P" + strings.ToUpper(randomID(8))
	err := transaction(ctx, s.writer, func(q queries) error {
		c, err := commissions(q, member)
		if err != nil {
			return err
		}
		if !between(amount, 1, c.balance()) {
			return invalid(409, "申请金额超出可结算余额")
		}
		return q.exec("INSERT INTO payouts(id,member,amount,status,created) VALUES (?,?,?,'requested',?)",
			id, member, amount, time.Now().UnixMilli())
	})
	return id, err
}

type payoutUpdate struct{ ID, Status, Reference string }

func (s *store) updatePayout(ctx context.Context, input payoutUpdate) error {
	return transaction(ctx, s.writer, func(q queries) error {
		var member, amount int64
		var status string
		id := field(input.ID, 40)
		if err := q.row("SELECT member,amount,status FROM payouts WHERE id=?", id).Scan(&member, &amount, &status); err != nil {
			return notFound(err, "结算申请不存在")
		}
		if input.Status != "paid" && input.Status != "rejected" {
			return invalid(400, "结算状态无效")
		}
		if input.Status == status {
			return nil
		}
		if status != "requested" {
			return invalid(409, "结算申请已处理")
		}
		var reference *string
		if input.Status == "paid" {
			c, err := commissions(q, member)
			if err != nil {
				return err
			}
			if amount > c.earned-c.paid {
				return invalid(409, "退款冲回导致可结算金额不足")
			}
			value := field(input.Reference, 80)
			var used bool
			if err := q.row("SELECT EXISTS(SELECT 1 FROM payouts WHERE reference=?)", value).Scan(&used); err != nil {
				return err
			}
			if value == "" || used {
				return invalid(400, "请填写唯一的转账凭证号")
			}
			reference = &value
		}
		return q.exec("UPDATE payouts SET status=?,updated=?,reference=? WHERE id=?", input.Status, time.Now().UnixMilli(), reference, id)
	})
}
