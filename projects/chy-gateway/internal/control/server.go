// Package control implements the tenant console and a separate private finance endpoint.
package control

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Config struct {
	DB                                                            *pgxpool.Pool
	HMACKey                                                       []byte
	AdminToken, TenantID, Subject, FinanceToken, Issuer, ClientID string
	Dev                                                           bool
}

type Server struct {
	cfg      Config
	verifier *oidc.IDTokenVerifier
}

func New(ctx context.Context, cfg Config) (*Server, error) {
	if cfg.DB == nil {
		return nil, errors.New("control: database required")
	}
	if (cfg.AdminToken != "" || cfg.Issuer != "" || cfg.ClientID != "") && len(cfg.HMACKey) < 32 {
		return nil, errors.New("control: admin service requires a 32-byte or longer HMAC key")
	}
	s := &Server{cfg: cfg}
	if cfg.Dev {
		if cfg.AdminToken != "" && (!uuidRE.MatchString(cfg.TenantID) || cfg.Subject == "") {
			return nil, errors.New("control: missing development principal")
		}
		if cfg.AdminToken != "" && cfg.AdminToken == cfg.FinanceToken {
			return nil, errors.New("control: use separate admin and finance credentials")
		}
		return s, nil
	}
	if cfg.AdminToken != "" {
		return nil, errors.New("control: fixed admin token is development-only")
	}
	if cfg.Issuer == "" && cfg.ClientID == "" && cfg.FinanceToken != "" {
		return s, nil
	}
	issuer, err := url.Parse(cfg.Issuer)
	if err != nil || issuer.Scheme != "https" || issuer.Host == "" || issuer.User != nil || issuer.RawQuery != "" || issuer.Fragment != "" || cfg.ClientID == "" {
		return nil, errors.New("control: HTTPS OIDC issuer and client ID required")
	}
	// Use a client timeout independent of the startup context. JWKS refreshes
	// continue after the discovery deadline has expired.
	ctx = oidc.ClientContext(ctx, &http.Client{Timeout: 8 * time.Second})
	p, err := oidc.NewProvider(ctx, cfg.Issuer)
	if err != nil {
		return nil, errors.New("control: OIDC discovery failed")
	}
	s.verifier = p.Verifier(&oidc.Config{ClientID: cfg.ClientID})
	return s, nil
}

type object = map[string]any
type failure struct {
	status        int
	code, message string
}

func (f failure) Error() string { return f.code }

var (
	invalid     = failure{400, "invalid_request", "请求参数格式或范围无效。"}
	unauth      = failure{401, "unauthorized", "身份验证失败。"}
	denied      = failure{403, "forbidden", "没有访问该资源的权限。"}
	missing     = failure{404, "not_found", "资源不存在。"}
	conflict    = failure{409, "idempotency_conflict", "该凭据或幂等键已绑定其他参数。"}
	issued      = failure{409, "key_already_issued", "密钥已签发，请核对密钥列表。"}
	internal    = failure{500, "internal_error", "服务异常，请保存请求编号。"}
	unavailable = failure{503, "service_unavailable", "依赖暂不可用，请稍后重试。"}
)

func send(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Cache-Control", "no-store")
	if status != http.StatusNoContent {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
	}
	w.WriteHeader(status)
	if status != http.StatusNoContent {
		_ = json.NewEncoder(w).Encode(body)
	}
}

func fail(w http.ResponseWriter, err error) {
	var f failure
	if !errors.As(err, &f) {
		f = internal
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) || pgconn.SafeToRetry(err) {
			f = unavailable
		}
	}
	if f.status == 401 {
		w.Header().Set("WWW-Authenticate", "Bearer")
	}
	send(w, f.status, object{"error": object{"code": f.code, "message": f.message, "request_id": w.Header().Get("X-Request-Id"), "retryable": f.status == 503}})
}

func secretOK(got, want string) bool {
	if want == "" || got == "" {
		return false
	}
	a, b := sha256.Sum256([]byte(got)), sha256.Sum256([]byte(want))
	return hmac.Equal(a[:], b[:])
}

func bearer(r *http.Request) string {
	a := r.Header.Values("Authorization")
	if len(a) != 1 {
		return ""
	}
	auth := strings.Fields(a[0])
	if len(auth) != 2 || !strings.EqualFold(auth[0], "Bearer") {
		return ""
	}
	return auth[1]
}

func (s *Server) identity(ctx context.Context, token string) (tenant, subject string, err error) {
	if token == "" {
		return "", "", unauth
	}
	if s.cfg.Dev {
		if !secretOK(token, s.cfg.AdminToken) {
			return "", "", unauth
		}
		return strings.ToLower(s.cfg.TenantID), s.cfg.Subject, nil
	}
	if s.verifier == nil {
		return "", "", unavailable
	}
	t, e := s.verifier.Verify(ctx, token)
	if e != nil || t.Subject == "" {
		return "", "", unauth
	}
	var claims struct {
		Tenant string `json:"tenant_id"`
	}
	if t.Claims(&claims) != nil || !uuidRE.MatchString(claims.Tenant) {
		return "", "", denied
	}
	return strings.ToLower(claims.Tenant), t.Issuer + "|" + t.Subject, nil
}

type session struct {
	ctx                   context.Context
	tx                    pgx.Tx
	tenant, user, project string
	r                     *http.Request
}
type endpoint func(*session) (int, any, error)

func (s *Server) RegisterAdmin(mux *http.ServeMux) {
	const root = "/admin/v1/projects"
	const project = root + "/{project_id}"
	const keys = project + "/keys"
	managers := []string{"owner", "admin"}
	finance := []string{"owner", "admin", "billing"}
	mux.HandleFunc("GET "+root, s.handle(s.listProjects))
	mux.HandleFunc("POST "+root, s.handle(s.createProject, managers...))
	mux.HandleFunc("GET "+project, s.handle(s.getProject))
	mux.HandleFunc("GET "+keys, s.handle(s.listKeys, "owner", "admin", "developer"))
	mux.HandleFunc("POST "+keys, s.handle(s.issueKey, managers...))
	mux.HandleFunc("DELETE "+keys+"/{key_id}", s.handle(s.revokeKey, managers...))
	mux.HandleFunc("GET "+project+"/usage", s.handle(s.getUsage, finance...))
	mux.HandleFunc("GET "+project+"/ledger", s.handle(s.listLedger, finance...))
}
func (s *Server) RegisterFinance(mux *http.ServeMux) {
	mux.HandleFunc("POST /internal/v1/credits", s.confirmCredit)
}

func (s *Server) handle(fn endpoint, roles ...string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
		defer cancel()
		if len(s.cfg.HMACKey) < 32 {
			fail(w, unavailable)
			return
		}
		tenant, subject, err := s.identity(ctx, bearer(r))
		if err != nil {
			fail(w, err)
			return
		}
		if err = validateParams(r); err != nil {
			fail(w, err)
			return
		}
		// Bound request body reads before borrowing database connections.
		if r.Method == "POST" {
			if err = bufferBody(r); err != nil {
				fail(w, err)
				return
			}
		}
		tx, err := s.cfg.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			fail(w, unavailable)
			return
		}
		defer tx.Rollback(ctx)
		a := &session{ctx: ctx, tx: tx, tenant: tenant, project: strings.ToLower(r.PathValue("project_id")), r: r}
		var role string
		err = tx.QueryRow(ctx, `SELECT u.user_id::text,m.role FROM chy.memberships m
    JOIN chy.users u ON m.user_id=u.user_id JOIN chy.tenants t ON t.tenant_id=m.tenant_id
    WHERE m.tenant_id=$1 AND u.subject=$2 AND t.status='active'
    AND u.status='active' AND m.status='active'`, tenant, subject).Scan(&a.user, &role)
		if errors.Is(err, pgx.ErrNoRows) {
			fail(w, denied)
			return
		}
		if err != nil {
			fail(w, err)
			return
		}
		if len(roles) > 0 && !slices.Contains(roles, role) {
			fail(w, denied)
			return
		}
		if a.project != "" {
			var status string
			q := `SELECT status FROM chy.projects WHERE tenant_id=$1 AND project_id=$2`
			if r.Method == "POST" {
				q += " FOR SHARE"
			}
			err = tx.QueryRow(ctx, q, tenant, a.project).Scan(&status)
			if errors.Is(err, pgx.ErrNoRows) {
				fail(w, missing)
				return
			}
			if err != nil {
				fail(w, err)
				return
			}
			if r.Method == "POST" && status != "active" {
				fail(w, denied)
				return
			}
		}
		status, payload, err := fn(a)
		if err != nil {
			fail(w, err)
			return
		}
		if err = tx.Commit(ctx); err != nil {
			fail(w, err)
			return
		}
		send(w, status, payload)
	}
}

func (a *session) audit(action, resource string) error {
	_, err := a.tx.Exec(a.ctx, `INSERT INTO chy.audit_log(tenant_id,project_id,actor_ref,action,resource_ref,result)
 VALUES ($1,$2,$3,$4,$5,'success')`, a.tenant, a.project, a.user, action, resource)
	return err
}
