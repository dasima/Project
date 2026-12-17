package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
	"net/http"
	"time"
	"tracepilot/phase2"
)

type User struct {
	Workspace string `json:"-"`
	ID        string `json:"member_id"`
	Name      string `json:"name"`
	Role      string `json:"role"`
	Active    int    `json:"max_active"`
	Daily     int    `json:"daily"`
}

const Developer = "10000000-0000-4000-8000-000000000004"
const Reviewer = "10000000-0000-4000-8000-000000000005"
const Billing = "10000000-0000-4000-8000-000000000006"

var ErrLogin = errors.New("账号或密码不正确")

func (u User) Admin() bool { return u.Role == "admin" }
func (u User) Write() bool { return u.Admin() || u.Role == "developer" }

// 密码仅用于首次初始化。授权被撤销后再启动不会重新赋权。
func Seed(ctx context.Context, db *pgxpool.Pool, passwords map[string]string) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(7548320)"); err != nil {
			return err
		}
		ws := phase2.Workspace
		if _, err := tx.Exec(ctx, "insert into workspaces(id,name) values($1,'demo') on conflict do nothing", ws); err != nil {
			return err
		}
		for id, name := range map[string]string{phase2.Service: "gateway", Billing: "billing"} {
			if _, err := tx.Exec(ctx, `insert into services values ($1,$2,$3,'lab','local') on conflict do nothing`, ws, id, name); err != nil {
				return err
			}
		}
		for id, name := range map[string]string{phase2.Member: "admin", Developer: "developer", Reviewer: "reviewer"} {
			var exists bool
			if err := tx.QueryRow(ctx, "select exists(select 1 from accounts where workspace_id=$1 and member_id=$2)", ws, id).Scan(&exists); err != nil {
				return err
			}
			if exists {
				continue
			}
			if len(passwords[name]) < 12 {
				return errors.New("首次启动需为三个账号设置各自的随机密码")
			}
			hash, err := bcrypt.GenerateFromPassword([]byte(passwords[name]), bcrypt.DefaultCost)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "insert into members values ($1,$2,$3) on conflict do nothing", ws, id, "local:"+name); err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "insert into accounts(workspace_id,member_id,username,role,hash) values($1,$2,$3,$3,$4)", ws, id, name, hash); err != nil {
				return err
			}
			for _, service := range []string{phase2.Service, Billing} {
				if service == Billing && id != phase2.Member {
					continue
				}
				if _, err = tx.Exec(ctx, "insert into service_grants(workspace_id,service_id,member_id) values($1,$2,$3) on conflict do nothing", ws, service, id); err != nil {
					return err
				}
			}
		}
		return nil
	})
}
func token(r *http.Request) []byte {
	c, e := r.Cookie("tp_team")
	if e != nil || len(c.Value) < 24 {
		return nil
	}
	h := sha256.Sum256([]byte(c.Value))
	return h[:]
}
func Login(ctx context.Context, db *pgxpool.Pool, name, password string) (string, error) {
	var hash []byte
	var ws, id string
	err := db.QueryRow(ctx, "select workspace_id::text,member_id::text,hash from accounts where username=$1", name).Scan(&ws, &id, &hash)
	if err != nil || bcrypt.CompareHashAndPassword(hash, []byte(password)) != nil {
		return "", ErrLogin
	}
	key := rand.Text() + rand.Text()
	h := sha256.Sum256([]byte(key))
	_, err = db.Exec(ctx, "insert into logins(digest,workspace_id,member_id) values($1,$2,$3)", h[:], ws, id)
	return key, err
}
func Current(r *http.Request, db *pgxpool.Pool) (u User, err error) {
	err = db.QueryRow(r.Context(), `select a.workspace_id::text,a.member_id::text,username,role,max_active,daily from logins l join accounts a using(workspace_id,member_id) where l.digest=$1 and l.expires_at>clock_timestamp()`, token(r)).Scan(&u.Workspace, &u.ID, &u.Name, &u.Role, &u.Active, &u.Daily)
	return
}
func Set(w http.ResponseWriter, key string, secure bool) {
	c := http.Cookie{Name: "tp_team", Value: key, Path: "/", HttpOnly: true, Secure: secure, SameSite: http.SameSiteStrictMode, MaxAge: int((8 * time.Hour).Seconds())}
	if key == "" {
		c.MaxAge = -1
	}
	http.SetCookie(w, &c)
}
func Logout(r *http.Request, db *pgxpool.Pool) error {
	_, err := db.Exec(r.Context(), "delete from logins where digest=$1 or expires_at<=now()", token(r))
	return err
}
