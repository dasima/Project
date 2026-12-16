package control

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const maxSafe int64 = 9007199254740991

var uuidRE = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
var idemRE = regexp.MustCompile(`^[a-zA-Z0-9._:-]{8,128}$`)

func validateParams(r *http.Request) error {
	for _, name := range []string{"project_id", "key_id"} {
		if id := r.PathValue(name); id != "" && !uuidRE.MatchString(id) {
			return invalid
		}
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return invalid
	}
	report := strings.HasSuffix(r.URL.Path, "/usage") || strings.HasSuffix(r.URL.Path, "/ledger")
	paged := r.URL.Path == "/admin/v1/projects" || strings.HasSuffix(r.URL.Path, "/keys") || strings.HasSuffix(r.URL.Path, "/ledger")
	for k, v := range q {
		if len(v) != 1 || r.Method != "GET" || !(report && (k == "from" || k == "to") || paged && (k == "cursor" || k == "limit")) || v[0] == "" {
			return invalid
		}
	}
	return nil
}

func bufferBody(r *http.Request) error {
	data, err := io.ReadAll(io.LimitReader(r.Body, 65537))
	if err != nil || len(data) > 65536 || !utf8.Valid(data) {
		return invalid
	}
	r.Body = io.NopCloser(bytes.NewReader(data))
	return nil
}

// All control request bodies are flat. Walk keys explicitly to reject duplicate,
// case-insensitive or unknown fields before decoding into the typed request.
func parse(r *http.Request, dst any, allowed ...string) error {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return invalid
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return invalid
	}
	seen := map[string]bool{}
	for d.More() {
		t, err := d.Token()
		k, ok := t.(string)
		if err != nil || !ok || !slices.Contains(allowed, k) || seen[k] {
			return invalid
		}
		seen[k] = true
		var v json.RawMessage
		if d.Decode(&v) != nil || k != "expires_at" && bytes.Equal(v, []byte("null")) {
			return invalid
		}
	}
	if json.Unmarshal(raw, dst) != nil {
		return invalid
	}
	return nil
}

func validText(s string, n int) bool {
	return strings.TrimSpace(s) != "" && !strings.ContainsRune(s, 0) && utf8.RuneCountInString(s) <= n
}
func digest(key []byte, msg string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(msg))
	return mac.Sum(nil)
}

type pagination struct {
	size   int
	scope  string
	before any
	id     any
}

func (s *Server) pagination(a *session) (pagination, error) {
	r := a.r
	q := r.URL.Query()
	info := pagination{size: 20}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 100 {
			return info, invalid
		}
		info.size = n
	}
	info.scope = strings.Join([]string{"cursor", a.tenant, a.user, r.URL.Path, q.Get("from"), q.Get("to"), ""}, "\x00")
	if v := q.Get("cursor"); v != "" {
		if len(v) > 2048 {
			return info, invalid
		}
		enc := base64.RawURLEncoding.Strict()
		data, err := enc.DecodeString(v)
		if err != nil || enc.EncodeToString(data) != v || len(data) <= sha256.Size {
			return info, invalid
		}
		body, tag := data[:len(data)-sha256.Size], data[len(data)-sha256.Size:]
		if !hmac.Equal(digest(s.cfg.HMACKey, info.scope+string(body)), tag) {
			return info, invalid
		}
		ts, id, ok := strings.Cut(string(body), "/")
		t, err := time.Parse(time.RFC3339Nano, ts)
		if !ok || err != nil || !uuidRE.MatchString(id) {
			return info, invalid
		}
		info.before = t
		info.id = id
	}
	return info, nil
}

func (s *Server) nextCursor(p pagination, at time.Time, id string) string {
	val := at.UTC().Format(time.RFC3339Nano) + "/" + id
	return base64.RawURLEncoding.EncodeToString(append([]byte(val), digest(s.cfg.HMACKey, p.scope+val)...))
}
func interval(r *http.Request) (time.Time, time.Time, error) {
	q := r.URL.Query()
	start, e1 := time.Parse(time.RFC3339Nano, q.Get("from"))
	end, e2 := time.Parse(time.RFC3339Nano, q.Get("to"))
	if e1 != nil || e2 != nil || !start.Before(end) || end.Sub(start) > 31*24*time.Hour {
		return time.Time{}, time.Time{}, invalid
	}
	return start.UTC(), end.UTC(), nil
}
