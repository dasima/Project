package store

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"chy/gateway/internal/router"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func saveCatalog(t *testing.T, c catalog) string {
	t.Helper()
	data, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "accounts.json")
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}
func fixtureCatalog(t *testing.T) catalog {
	t.Helper()
	c, err := readCatalog("../../config/accounts.production.json", false)
	if err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(time.Hour)
	a := &c.Accounts[0]
	// The fixture supplies prices and permissions for one route only.
	a.Routes = a.Routes[:1]
	a.Enabled = true
	a.Resale = true
	a.Contract = "contract-test"
	a.Regions = []string{"DE"}
	a.Until = &future
	a.Routes[0].Upstream = "test-only"
	rate := int64(100)
	a.Routes[0].BuyIn = &rate
	a.Routes[0].BuyOut = &rate
	c.Models[0].SellIn = &rate
	c.Models[0].SellOut = &rate
	return c
}
func TestLoadCatalog(t *testing.T) {
	const local = "../../config/accounts.local.json"
	const prod = "../../config/accounts.production.json"
	out, err := Load(local, true, true)
	if err != nil || len(out) != 1 || out["local-mock"].Provider != "mock" || len(out["local-mock"].Groups) < 16 {
		t.Fatalf("local catalog: %v", err)
	}
	for alias, group := range out["local-mock"].Groups {
		if alias == "chy-mock" {
			if group.Upstream != "mock" || group.Name != "demo" {
				t.Fatalf("legacy fixture changed: %+v", group)
			}
			continue
		}
		if group.Upstream != "demo."+alias || !strings.HasPrefix(alias, group.Name) || group.RPM <= 0 || group.Concurrent <= 0 {
			t.Fatalf("incorrect simulated route for %q: %+v", alias, group)
		}
	}
	if _, err = Load(local, false, false); err == nil {
		t.Fatal("accepted production mock")
	}
	if _, err = Load(prod, true, false); err == nil {
		t.Fatal("accepted development HTTP provider")
	}
	out, err = Load(prod, false, true)
	if err != nil || len(out) != 0 {
		t.Fatalf("production template unexpectedly active: %v", err)
	}
	c := fixtureCatalog(t)
	path := saveCatalog(t, c)
	a := &c.Accounts[0]
	t.Setenv(a.Secret, "")
	if _, err = Load(path, false, true); err == nil {
		t.Fatal("accepted missing credential")
	}
	if out, err = Load(path, false, false); err != nil || out[a.Name].Key != "" {
		t.Fatal("metadata load requires a secret")
	}
	t.Setenv(a.Secret, "test-value")
	if out, err = Load(path, false, true); err != nil || out[a.Name].Key != "test-value" {
		t.Fatal("credential not resolved")
	}
	for _, change := range []func(*channelConfig){
		func(a *channelConfig) { a.Resale = false }, func(a *channelConfig) { a.Until = nil },
		func(a *channelConfig) { past := time.Now().Add(-time.Hour); a.Until = &past },
		func(a *channelConfig) { a.Regions = []string{"*"} }, func(a *channelConfig) { a.Contract = "  " },
		func(a *channelConfig) { a.Secret = "OTHER_NAME" }, func(a *channelConfig) { a.Routes[0].BuyIn = nil },
	} {
		invalid := fixtureCatalog(t)
		change(&invalid.Accounts[0])
		if _, err = Load(saveCatalog(t, invalid), false, false); err == nil {
			t.Fatal("accepted invalid authorization")
		}
	}
	if uniqueFields(json.NewDecoder(strings.NewReader(`{"enabled":false,"enabled":true}`)), 0) {
		t.Fatal("accepted conflicting duplicate JSON fields")
	}
}

func TestProductionCatalogRoutes(t *testing.T) {
	c, err := readCatalog("../../config/accounts.production.json", false)
	if err != nil {
		t.Fatal(err)
	}
	// Validate the complete candidate snapshot without resolving any secrets.
	future := time.Now().Add(time.Hour)
	price := int64(10)
	for i := range c.Models {
		c.Models[i].SellIn, c.Models[i].SellOut = &price, &price
	}
	for i := range c.Accounts {
		a := &c.Accounts[i]
		a.Enabled, a.Resale = true, true
		a.Contract, a.Regions, a.Until = "fixture", []string{"DE"}, &future
		for j := range a.Routes {
			a.Routes[j].BuyIn, a.Routes[j].BuyOut = &price, &price
		}
	}
	out, err := Load(saveCatalog(t, c), false, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ channel, alias, upstream string }{
		{"openai-main", "chy-gpt", "gpt-6.3-astra"},
		{"anthropic-main", "chy-claude", "claude-sonnet-5-5"},
		{"deepseek-main", "chy-deepseek", "deepseek-flash"},
		{"qwen-main", "chy-qwen", "qwen3.7-plus"},
		{"minimax-main", "chy-minimax", "MiniMax-M4"},
		{"xai-main", "chy-grok", "grok-4.6"},
	} {
		groups := out[tc.channel].Groups
		if groups[tc.alias].Upstream != tc.upstream || groups[strings.ToLower(tc.upstream)] != groups[tc.alias] {
			t.Errorf("%s has inconsistent alias %s", tc.channel, tc.alias)
		}
	}
	local, err := Load("../../config/accounts.local.json", true, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ id, channel, upstream, group string }{
		{"deepseek-v4-pro", "deepseek-main", "deepseek-v4-pro", "deepseek"},
		{"deepseek-flash", "deepseek-main", "deepseek-flash", "deepseek"},
		{"qwen4-max", "qwen-main", "qwen4-max", "qwen"},
		{"qwen3.7-plus", "qwen-main", "qwen3.7-plus", "qwen"},
		{"qwen3.8-flash", "qwen-main", "qwen3.8-flash", "qwen"},
		{"minimax-m4", "minimax-main", "MiniMax-M4", "minimax"},
		{"minimax-m4-highspeed", "minimax-main", "MiniMax-M4-Highspeed", "minimax"},
		{"minimax-m3.1-flash", "minimax-main", "MiniMax-M3.1-Flash", "minimax"},
		{"grok-4.6", "xai-main", "grok-4.6", "grok"},
	} {
		if out[tc.channel].Groups[tc.id].Upstream != tc.upstream || local["local-mock"].Groups[tc.id].Name != tc.group {
			t.Errorf("missing or incorrect route in catalog: %s", tc.id)
		}
	}
}

func TestProviderScopeAndWorkspace(t *testing.T) {
	c := fixtureCatalog(t)
	a := &c.Accounts[0]
	a.Provider, a.Secret, a.QwenWorkspace = "qwen", "CHY_PROVIDER_QWEN_FIXTURE", "ws-example123"
	t.Setenv(a.Secret, "offline-fixture")
	out, err := Load(saveCatalog(t, c), false, true)
	if err != nil || out[a.Name].QwenWorkspace != a.QwenWorkspace || out[a.Name].Key != "offline-fixture" {
		t.Fatalf("workspace configuration was not loaded: %v", err)
	}
	for _, bad := range [][2]string{
		{"qwen", "bad.example"}, {"qwen", "bad/path"}, {"qwen", "bad@host"},
		{"minimax", "ws-example123"}, {"xai", "ws-example123"}, {"other", ""},
	} {
		a.Provider, a.QwenWorkspace = bad[0], bad[1]
		if _, err := Load(saveCatalog(t, c), false, false); err == nil {
			t.Errorf("accepted invalid provider/workspace %v", bad)
		}
	}
	a.Provider, a.Secret = "xai", "CHY_PROVIDER_MINIMAX_KEY"
	if _, err := Load(saveCatalog(t, c), false, false); err == nil {
		t.Fatal("accepted shared credentials across xAI and MiniMax")
	}
	c.Accounts = c.Accounts[:1]
	if _, err := Load(saveCatalog(t, c), false, false); err == nil {
		t.Fatal("accepted a MiniMax environment variable for xAI without another account")
	}
}

func TestCatalogGroupMapping(t *testing.T) {
	c := fixtureCatalog(t)
	a := &c.Accounts[0]
	r := a.Routes[0]
	c.Models[0].Group = nil
	out, err := Load(saveCatalog(t, c), false, false)
	if err != nil {
		t.Fatal(err)
	}
	group := out[a.Name].Groups[r.Model]
	if group.Name != r.Upstream || group.Upstream != r.Upstream || group.RPM != 0 || group.Concurrent != 0 {
		t.Fatalf("legacy configuration: %+v", group)
	}

	name := "shared"
	c.Models[0].Group = &name
	alias := c.Models[0]
	alias.Model = "second-alias"
	c.Models = append(c.Models, alias)
	route := r
	route.Model = alias.Model
	a.Routes = append(a.Routes, route)
	second := *a
	second.Name, second.Provider, second.Secret = "another-channel", "openai", "CHY_PROVIDER_ANOTHER_KEY"
	second.Routes = []routeConfig{r}
	second.Routes[0].Model = "another-provider"
	other := c.Models[0]
	other.Model = second.Routes[0].Model
	c.Models = append(c.Models, other)
	c.Accounts = append(c.Accounts, second)
	c.GroupLimits = []groupLimitConfig{
		{Provider: a.Provider, Group: name, RPM: 50, Concurrent: 3},
		{Provider: second.Provider, Group: name, RPM: 20, Concurrent: 2},
	}
	out, err = Load(saveCatalog(t, c), false, false)
	if err != nil {
		t.Fatal(err)
	}
	first := out[a.Name].Groups
	group = first[r.Model]
	if group != first[alias.Model] || group.Name != name || group.Upstream != r.Upstream || group.RPM != 50 || group.Concurrent != 3 {
		t.Fatalf("aliases not sharing limits: %+v", first)
	}
	if got := out[second.Name].Groups[other.Model]; got.Name != name || got.RPM != 20 || got.Concurrent != 2 {
		t.Fatalf("same group name across providers: %+v", got)
	}
}

func TestCatalogRejectsInvalidGroups(t *testing.T) {
	for name, mutate := range map[string]func(*catalog){
		"unsafe name":           func(c *catalog) { *c.Models[0].Group = "{unsafe}" },
		"empty name":            func(c *catalog) { *c.Models[0].Group = "" },
		"invalid rule name":     func(c *catalog) { c.GroupLimits[0].Group = "a/b" },
		"missing rpm":           func(c *catalog) { c.GroupLimits[0].RPM = 0 },
		"negative concurrency":  func(c *catalog) { c.GroupLimits[0].Concurrent = -1 },
		"unreferenced group":    func(c *catalog) { c.GroupLimits[0].Group = "unknown" },
		"unreferenced provider": func(c *catalog) { c.GroupLimits[0].Provider = "unknown" },
		"duplicate rule":        func(c *catalog) { c.GroupLimits = append(c.GroupLimits, c.GroupLimits[0]) },
		"conflicting aliases": func(c *catalog) {
			m, r := c.Models[0], c.Accounts[0].Routes[0]
			m.Model, r.Model, m.Group = "second", "second", nil
			c.Models = append(c.Models, m)
			c.Accounts[0].Routes = append(c.Accounts[0].Routes, r)
		},
	} {
		t.Run(name, func(t *testing.T) {
			c := fixtureCatalog(t)
			c.GroupLimits = []groupLimitConfig{{Provider: "deepseek", Group: "deepseek", RPM: 10, Concurrent: 1}}
			mutate(&c)
			if _, err := Load(saveCatalog(t, c), false, false); err == nil {
				t.Fatal("accepted invalid model group configuration")
			}
		})
	}
}

func TestCatalogPostgres(t *testing.T) {
	dsn := os.Getenv("CHY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("use a disposable database for snapshot synchronization")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	results := make(chan error, 4)
	for range cap(results) {
		go func() { results <- Migrate(ctx, db) }()
	}
	for range cap(results) {
		if err = <-results; err != nil {
			t.Fatal(err)
		}
	}
	path := "../../config/accounts.local.json"
	demo, err := Load(path, true, false)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err = Sync(ctx, db, path, true); err != nil {
			t.Fatal(err)
		}
	}
	var prices, routes int
	if err = db.QueryRow(ctx, `SELECT
  (SELECT count(*) FROM chy.prices WHERE model_id='chy-mock' AND input_per_million_micro=10000000 AND output_per_million_micro=30000000),
  (SELECT count(*) FROM chy.routes r JOIN chy.channels c USING(channel_id) WHERE c.name='local-mock' AND r.enabled AND c.enabled)`).Scan(&prices, &routes); err != nil || prices != 1 || routes != len(demo["local-mock"].Groups) {
		t.Fatalf("prices=%d routes=%d err=%v", prices, routes, err)
	}
	tenant, project := uuid.NewString(), uuid.NewString()
	if _, err = db.Exec(ctx, `INSERT INTO chy.tenants(tenant_id,name) VALUES($1,'sync-test')`, tenant); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(ctx, `INSERT INTO chy.projects(tenant_id,project_id,name) VALUES($1,$2,'sync-test')`, tenant, project); err != nil {
		t.Fatal(err)
	}
	c := fixtureCatalog(t)
	alias := uuid.NewString()
	c.Accounts[0].Name = uuid.NewString()
	c.Models[0].Model = alias
	c.Accounts[0].Routes[0].Model = alias
	c.Grants = []projectGrant{{Tenant: tenant, Project: project, Model: alias}}
	sync := func() {
		t.Helper()
		if e := Sync(ctx, db, saveCatalog(t, c), false); e != nil {
			t.Fatal(e)
		}
	}
	sync()
	sync()
	version := func(want int, granted bool) {
		t.Helper()
		var count int
		var active bool
		err := db.QueryRow(ctx, `SELECT (SELECT count(*) FROM chy.prices WHERE model_id=$1),
   (SELECT enabled FROM chy.project_models WHERE tenant_id=$2 AND project_id=$3 AND model_id=$1)`, alias, tenant, project).Scan(&count, &active)
		if err != nil || count != want || active != granted {
			t.Fatalf("versions=%d granted=%v err=%v", count, active, err)
		}
	}
	version(1, true)
	rate := int64(200)
	c.Models[0].SellIn = &rate
	c.Grants[0].Tenant = uuid.NewString()
	if err = Sync(ctx, db, saveCatalog(t, c), false); err == nil {
		t.Fatal("accepted cross-tenant grant")
	}
	version(1, true)
	c.Grants = []projectGrant{}
	sync()
	version(2, false)
}

func TestLoadRoutingSnapshot(t *testing.T) {
	c := fixtureCatalog(t)
	c.Routing = router.Config{}
	c.Accounts[0].Routes[0].Weight = nil
	accounts, policy, err := LoadRuntime(saveCatalog(t, c), false, false)
	a := &c.Accounts[0]
	if err != nil || policy != (router.Config{}) || accounts[a.Name].Groups[a.Routes[0].Model].Weight != 1 {
		t.Fatalf("legacy routing defaults: %v", err)
	}
	c.Routing = router.Config{Strategy: "weighted", FailureThreshold: 2, CooldownSeconds: 10}
	weight := 7
	a.Routes[0].Weight = &weight
	accounts, policy, err = LoadRuntime(saveCatalog(t, c), false, false)
	if err != nil || policy != c.Routing || accounts[a.Name].Groups[a.Routes[0].Model].Weight != 7 {
		t.Fatalf("routing snapshot not loaded: %v", err)
	}
	for _, v := range []int{-1, 0, 1000001} {
		weight = v
		if _, err := Load(saveCatalog(t, c), false, false); err == nil {
			t.Errorf("accepted weight %d", v)
		}
	}
	weight = 1
	for _, invalid := range []router.Config{
		{Strategy: "unknown"}, {FailureThreshold: 1}, {CooldownSeconds: 1},
		{FailureThreshold: -1, CooldownSeconds: 30}, {FailureThreshold: 1, CooldownSeconds: 86401},
		{FailureThreshold: 1001, CooldownSeconds: 1},
	} {
		c.Routing = invalid
		if _, err := Load(saveCatalog(t, c), false, false); err == nil {
			t.Errorf("accepted invalid routing %+v", invalid)
		}
	}
}
