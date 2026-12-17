package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"chy/gateway/internal/provider"
	"chy/gateway/internal/router"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type catalog struct {
	Routing     router.Config      `json:"routing,omitempty"`
	Accounts    []channelConfig    `json:"accounts"`
	Models      []modelConfig      `json:"models"`
	GroupLimits []groupLimitConfig `json:"group_limits,omitempty"`
	Grants      []projectGrant     `json:"grants"`
	active      map[string]bool
}
type channelConfig struct {
	Name          string        `json:"name"`
	Provider      string        `json:"provider"`
	Secret        string        `json:"secret_ref"`
	QwenWorkspace string        `json:"qwen_workspace,omitempty"`
	Enabled       bool          `json:"enabled"`
	Contract      string        `json:"contract_ref"`
	Regions       []string      `json:"allowed_regions"`
	Resale        bool          `json:"resale_allowed"`
	Until         *time.Time    `json:"valid_until"`
	Routes        []routeConfig `json:"routes"`
	groups        map[string]provider.Group
}
type routeConfig struct {
	Weight   *int   `json:"weight,omitempty"`
	Model    string `json:"model_id"`
	Upstream string `json:"upstream_model"`
	Priority int32  `json:"priority"`
	BuyIn    *int64 `json:"buy_input_per_million_micro"`
	BuyOut   *int64 `json:"buy_output_per_million_micro"`
}
type modelConfig struct {
	Model   string  `json:"model_id"`
	Group   *string `json:"model_group,omitempty"`
	Context int32   `json:"context_limit"`
	Output  int32   `json:"max_output_tokens"`
	SellIn  *int64  `json:"input_per_million_micro"`
	SellOut *int64  `json:"output_per_million_micro"`
}
type groupLimitConfig struct {
	Provider   string `json:"provider"`
	Group      string `json:"model_group"`
	RPM        int32  `json:"rpm_limit"`
	Concurrent int32  `json:"concurrent_limit"`
}
type projectGrant struct {
	Tenant  string `json:"tenant_id"`
	Project string `json:"project_id"`
	Model   string `json:"model_id"`
}

var (
	configName   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	configRegion = regexp.MustCompile(`^[A-Z]{2}$`)
	configSecret = regexp.MustCompile(`^CHY_PROVIDER_[A-Z][A-Z0-9_]{0,100}$`)
)

func readCatalog(path string, dev bool) (catalog, error) {
	var c catalog
	file, err := os.Open(path)
	if err != nil {
		return c, err
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, (1<<20)+1))
	if err != nil || len(raw) > 1<<20 {
		return c, errors.New("accounts: invalid file or exceeds 1 MiB")
	}
	check := json.NewDecoder(bytes.NewReader(raw))
	if !uniqueFields(check, 0) {
		return c, errors.New("accounts: malformed JSON or duplicate field")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&c) != nil || dec.Decode(new(any)) != io.EOF {
		return c, errors.New("accounts: invalid format or unknown field")
	}
	err = c.validate(dev)
	return c, err
}

// Configuration affects access and prices. Reject ambiguous duplicate fields
// before encoding/json can silently accept the last value.
func uniqueFields(dec *json.Decoder, depth int) bool {
	if depth > 12 {
		return false
	}
	token, err := dec.Token()
	if err != nil {
		return false
	}
	d, ok := token.(json.Delim)
	if !ok {
		return true
	}
	if d != '{' && d != '[' {
		return false
	}
	seen := map[string]bool{}
	for dec.More() {
		if d == '{' {
			k, err := dec.Token()
			name, ok := k.(string)
			if err != nil || !ok || seen[name] || name != strings.ToLower(name) {
				return false
			}
			seen[name] = true
		}
		if !uniqueFields(dec, depth+1) {
			return false
		}
	}
	_, err = dec.Token()
	return err == nil
}
func validRate(rate *int64) bool { return rate != nil && *rate >= 0 && *rate <= 9007199254740991 }

func (c *catalog) validate(dev bool) error {
	if err := c.Routing.Validate(); err != nil {
		return fmt.Errorf("accounts: routing: %w", err)
	}
	if len(c.Models) == 0 || len(c.Accounts) == 0 || c.Grants == nil {
		return errors.New("accounts: models, accounts and grants arrays required")
	}
	c.active = make(map[string]bool)
	models := map[string]modelConfig{}
	for _, m := range c.Models {
		if !configName.MatchString(m.Model) || models[m.Model].Model != "" || m.Context < 1 || m.Output < 1 || m.Output > m.Context {
			return errors.New("accounts: invalid or duplicate model")
		}
		if m.Group != nil && !configName.MatchString(*m.Group) {
			return errors.New("accounts: invalid model_group")
		}
		models[m.Model] = m
	}
	type pool struct{ provider, group string }
	limits := map[pool]groupLimitConfig{}
	for i, rule := range c.GroupLimits {
		key := pool{rule.Provider, rule.Group}
		if !configName.MatchString(rule.Group) || rule.RPM <= 0 || rule.Concurrent <= 0 {
			return fmt.Errorf("group_limits[%d]: valid model_group and positive RPM and concurrency required", i)
		}
		if _, exists := limits[key]; exists {
			return fmt.Errorf("group_limits[%d]: duplicate provider and model_group", i)
		}
		limits[key] = rule
	}
	referenced := map[pool]bool{}
	upstreamGroups := map[string]string{}
	channels := map[string]bool{}
	credentials := map[string]string{}
	mappings := map[string]string{}
	for i, a := range c.Accounts {
		if !configName.MatchString(a.Name) || channels[a.Name] || a.Regions == nil {
			return fmt.Errorf("accounts[%d]: duplicate name or invalid metadata", i)
		}
		channels[a.Name] = true
		if a.QwenWorkspace != "" && (a.Provider != "qwen" || !provider.ValidateQwenWorkspace(a.QwenWorkspace)) {
			return fmt.Errorf("accounts[%d]: invalid qwen_workspace or non-Qwen provider", i)
		}
		if dev {
			if a.Provider != "mock" || a.Secret != "mock" {
				return errors.New("accounts: development accepts only local mock accounts")
			}
		} else {
			if !slices.Contains(provider.ProductionProviders(), a.Provider) || !configSecret.MatchString(a.Secret) {
				return fmt.Errorf("accounts[%d]: unsupported provider or invalid secret reference", i)
			}
			// Keep the same credential scope as the provider catalog checker.
			for _, owner := range provider.ProductionProviders() {
				if owner != a.Provider && strings.HasPrefix(a.Secret, "CHY_PROVIDER_"+strings.ToUpper(owner)+"_") {
					return fmt.Errorf("accounts[%d]: secret reference belongs to another provider", i)
				}
			}
			if credentials[a.Secret] != "" && credentials[a.Secret] != a.Provider {
				return errors.New("accounts: credential cannot be shared across providers")
			}
			credentials[a.Secret] = a.Provider
		}
		for _, region := range a.Regions {
			if (dev && region != "DEMO") || (!dev && !configRegion.MatchString(region)) {
				return fmt.Errorf("accounts[%d]: invalid region", i)
			}
		}
		if a.Enabled && (!a.Resale || strings.TrimSpace(a.Contract) == "" || len(a.Regions) == 0 || a.Until == nil || !a.Until.After(time.Now()) || len(a.Routes) == 0) {
			return fmt.Errorf("accounts[%d]: missing or expired contract, resale permission, region or route", i)
		}
		seen := map[string]bool{}
		groups := make(map[string]provider.Group, len(a.Routes))
		c.Accounts[i].groups = groups
		for _, r := range a.Routes {
			m, ok := models[r.Model]
			if !ok || seen[r.Model] || r.Priority < 0 {
				return fmt.Errorf("accounts[%d]: duplicate or invalid route", i)
			}
			weight := 1
			if r.Weight != nil {
				weight = *r.Weight
				if weight < 1 || weight > 1000000 {
					return fmt.Errorf("accounts[%d]: weight must be between 1 and 1000000", i)
				}
			}
			seen[r.Model] = true
			// A disabled channel can retain a configured pool for reactivation.
			group := r.Upstream
			if m.Group != nil {
				group = *m.Group
			}
			key := pool{a.Provider, group}
			referenced[key] = true
			if !a.Enabled {
				continue
			}
			if !configName.MatchString(r.Upstream) || !validRate(r.BuyIn) || !validRate(r.BuyOut) || !validRate(m.SellIn) || !validRate(m.SellOut) {
				return fmt.Errorf("accounts[%d]: explicit upstream model, sale and purchase rates required", i)
			}
			pair := a.Provider + "/" + r.Upstream
			if previous := upstreamGroups[pair]; previous != "" && previous != group {
				return errors.New("accounts: same provider and upstream model cannot use different model groups")
			}
			upstreamGroups[pair] = group
			rule := limits[key]
			groups[r.Model] = provider.Group{
				Name: group, Upstream: r.Upstream, Weight: weight, RPM: int(rule.RPM), Concurrent: int(rule.Concurrent),
			}
			if mappings[r.Model] != "" && mappings[r.Model] != pair {
				return errors.New("accounts: public alias cannot mix upstream models")
			}
			mappings[r.Model] = pair
			c.active[r.Model] = true
		}
	}
	for i, rule := range c.GroupLimits {
		if !referenced[pool{rule.Provider, rule.Group}] {
			return fmt.Errorf("group_limits[%d]: no route references this provider and model_group", i)
		}
	}
	for _, g := range c.Grants {
		if uuid.Validate(g.Tenant) != nil || uuid.Validate(g.Project) != nil || len(g.Tenant) != 36 || len(g.Project) != 36 || models[g.Model].Model == "" {
			return errors.New("accounts: invalid tenant, project or model grant")
		}
	}
	return nil
}

// Load returns enabled accounts keyed by channel name. Only inference
// processes resolve the API credential. The model comes from the selected route.
func Load(path string, dev, withSecrets bool) (map[string]provider.Account, error) {
	accounts, _, err := LoadRuntime(path, dev, withSecrets)
	return accounts, err
}

// LoadRuntime reads accounts and the routing policy from one validated snapshot.
func LoadRuntime(path string, dev, withSecrets bool) (map[string]provider.Account, router.Config, error) {
	c, err := readCatalog(path, dev)
	if err != nil {
		return nil, router.Config{}, err
	}
	out := map[string]provider.Account{}
	for _, a := range c.Accounts {
		if !a.Enabled {
			continue
		}
		p := provider.Account{Provider: a.Provider, Groups: a.groups, QwenWorkspace: a.QwenWorkspace}
		if withSecrets && !dev {
			p.Key = os.Getenv(a.Secret)
			if strings.TrimSpace(p.Key) == "" || strings.TrimSpace(p.Key) != p.Key || strings.ContainsAny(p.Key, "\r\n\x00") {
				return nil, router.Config{}, fmt.Errorf("accounts: missing or invalid %s", a.Secret)
			}
		}
		out[a.Name] = p
	}
	return out, c.Routing, nil
}

// Sync applies a whole environment's snapshot. An invalid grant or an
// inconsistent identity rolls back changes to pricing, channels and routes.
func Sync(ctx context.Context, db *pgxpool.Pool, path string, dev bool) error {
	c, err := readCatalog(path, dev)
	if err != nil {
		return err
	}
	return catalogTx(ctx, db, func(tx pgx.Tx) error {
		providers := provider.ProductionProviders()
		if dev {
			providers = []string{"mock"}
		}
		if _, err := tx.Exec(ctx, `UPDATE chy.routes r SET enabled=false FROM chy.channels c
    WHERE r.channel_id=c.channel_id AND c.endpoint_ref=ANY($1::text[]) AND r.enabled`, providers); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE chy.channels SET enabled=false WHERE endpoint_ref=ANY($1::text[]) AND enabled`, providers); err != nil {
			return err
		}
		for _, m := range c.Models {
			if err := syncModel(ctx, tx, m, c.active[m.Model], dev); err != nil {
				return err
			}
		}
		for _, a := range c.Accounts {
			if err := syncChannel(ctx, tx, a); err != nil {
				return err
			}
		}
		for _, g := range c.Grants {
			tag, err := tx.Exec(ctx, `INSERT INTO chy.project_models(tenant_id,project_id,model_id,enabled)
     SELECT p.tenant_id,p.project_id,$3,$4 FROM chy.projects p JOIN chy.tenants t USING(tenant_id)
     WHERE p.tenant_id=$1 AND p.project_id=$2 AND p.status='active' AND t.status='active'
     ON CONFLICT(tenant_id,project_id,model_id) DO UPDATE SET enabled=EXCLUDED.enabled`, g.Tenant, g.Project, g.Model, c.active[g.Model])
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return errors.New("sync: grant references unknown, inactive or mismatched tenant/project")
			}
		}
		return nil
	})
}

func syncModel(ctx context.Context, tx pgx.Tx, m modelConfig, enabled, dev bool) error {
	_, err := tx.Exec(ctx, `INSERT INTO chy.models(model_id,context_limit,max_output_tokens,enabled)
  VALUES($1,$2,$3,$4) ON CONFLICT(model_id) DO UPDATE SET context_limit=EXCLUDED.context_limit,
  max_output_tokens=EXCLUDED.max_output_tokens,enabled=EXCLUDED.enabled`, m.Model, m.Context, m.Output, enabled)
	if err != nil {
		return err
	}
	// In development, the local bootstrapper owns the demo project grant.
	if !dev {
		if _, err = tx.Exec(ctx, `UPDATE chy.project_models SET enabled=false WHERE model_id=$1 AND enabled`, m.Model); err != nil {
			return err
		}
	}
	if !enabled {
		return nil
	}
	_, err = tx.Exec(ctx, `INSERT INTO chy.prices(model_id,input_per_million_micro,output_per_million_micro,effective_at)
  SELECT $1,$2,$3,clock_timestamp() WHERE NOT EXISTS(
   SELECT 1 FROM (SELECT input_per_million_micro,output_per_million_micro FROM chy.prices
    WHERE model_id=$1 AND effective_at<=clock_timestamp() ORDER BY effective_at DESC LIMIT 1) latest
   WHERE input_per_million_micro=$2 AND output_per_million_micro=$3)`, m.Model, *m.SellIn, *m.SellOut)
	return err
}

func syncChannel(ctx context.Context, tx pgx.Tx, a channelConfig) error {
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO chy.channels AS c(name,endpoint_ref,secret_ref,contract_ref,allowed_regions,resale_allowed,valid_until,enabled)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(name) DO UPDATE SET
   contract_ref=EXCLUDED.contract_ref, allowed_regions=EXCLUDED.allowed_regions,resale_allowed=EXCLUDED.resale_allowed,
   valid_until=EXCLUDED.valid_until,enabled=EXCLUDED.enabled
  WHERE c.endpoint_ref=EXCLUDED.endpoint_ref AND c.secret_ref=EXCLUDED.secret_ref
  RETURNING channel_id::text`, a.Name, a.Provider, a.Secret, a.Contract, a.Regions, a.Resale, a.Until, a.Enabled).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return errors.New("sync: use a new channel name for a different provider or credential reference")
	}
	if err != nil || !a.Enabled {
		return err
	}
	for _, r := range a.Routes {
		// Retain historic routes referenced by attempts. Re-using an identical
		// disabled version also makes a rollback safe and synchronizing idempotent.
		_, err = tx.Exec(ctx, `WITH reused AS (
   UPDATE chy.routes SET enabled=true WHERE route_id=(
    SELECT route_id FROM chy.routes WHERE model_id=$1 AND channel_id=$2 AND upstream_model=$3 AND priority=$4
     AND buy_input_per_million_micro=$5 AND buy_output_per_million_micro=$6 ORDER BY route_id LIMIT 1)
   RETURNING route_id)
   INSERT INTO chy.routes(model_id,channel_id,upstream_model,priority,buy_input_per_million_micro,buy_output_per_million_micro,enabled)
   SELECT $1,$2,$3,$4,$5,$6,true WHERE NOT EXISTS(SELECT 1 FROM reused)`,
			r.Model, id, r.Upstream, r.Priority, *r.BuyIn, *r.BuyOut)
		if err != nil {
			return err
		}
	}
	return nil
}
