package inference

import (
	"context"
	"errors"
	"net/http"

	"chy/gateway/internal/provider"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type route struct {
	model, price, id, channel      string
	priority                       int32
	window, output                 int64
	sellIn, sellOut, buyIn, buyOut int64
	account                        provider.Account
	group                          provider.Group
}

// List and dispatch use the same access policy and immutable price version.
// The selected channel must also exist in this replica's loaded configuration.
func (s *Server) routes(ctx context.Context, p identity, model string, native bool) ([]route, fault) {
	rows, err := s.DB.Query(ctx, `SELECT m.model_id,m.context_limit,m.max_output_tokens,
 price.price_id::text,price.input_per_million_micro,price.output_per_million_micro,
 r.route_id::text,r.buy_input_per_million_micro,r.buy_output_per_million_micro,
 c.name,c.endpoint_ref,r.upstream_model,r.priority
 FROM chy.project_models pm JOIN chy.models m USING(model_id)
 JOIN chy.routes r USING(model_id) JOIN chy.channels c ON c.channel_id=r.channel_id
 JOIN LATERAL (SELECT * FROM chy.prices x WHERE x.model_id=m.model_id
   AND x.effective_at<=now() ORDER BY x.effective_at DESC LIMIT 1) price ON true
 WHERE pm.tenant_id=$1 AND pm.project_id=$2 AND ($3='' OR m.model_id=$3)
 AND pm.enabled AND m.enabled AND r.enabled AND c.enabled AND c.resale_allowed
 AND c.valid_until>now() AND $4=ANY(c.allowed_regions) AND nullif(trim(c.contract_ref),'') IS NOT NULL
 AND (NOT $5 OR c.endpoint_ref IN ('anthropic','mock'))
 ORDER BY m.model_id,r.priority,r.route_id`, p.tenant, p.project, model, p.region, native)
	if err != nil {
		return nil, busy
	}
	defer rows.Close()
	var list []route
	eligible := false
	for rows.Next() {
		var a route
		var name, upstream string
		if rows.Scan(&a.model, &a.window, &a.output, &a.price, &a.sellIn, &a.sellOut, &a.id, &a.buyIn, &a.buyOut, &a.channel, &name, &upstream, &a.priority) != nil {
			return nil, busy
		}
		eligible = true
		// Listing is a projection, not a routing decision. Do not claim a probe.
		if model == "" && len(list) > 0 && list[len(list)-1].model == a.model {
			continue
		}
		acc, ok := s.Accounts[a.channel]
		if !ok || acc.Provider != name || (acc.Provider == "mock") != s.Dev {
			continue
		}
		// Trust only the authorized route. During a catalog rollout an old
		// replica must never run a new mapping against a different quota pool.
		a.group = provider.Group{Name: upstream, Upstream: upstream}
		if acc.Groups != nil {
			g, present := acc.Groups[a.model]
			if !present || g.Upstream != upstream || g.Name == "" {
				continue
			}
			a.group = g
		}
		if model != "" && len(list) > 0 && (list[0].account.Provider != name || list[0].account.Model != upstream || list[0].group.Name != a.group.Name) {
			// Reject an inconsistent database snapshot instead of silently switching models.
			return nil, busy
		}
		acc.Model = upstream
		a.account = acc
		list = append(list, a)
	}
	if rows.Err() != nil {
		return nil, busy
	}
	if model != "" && len(list) == 0 {
		if eligible {
			return nil, busy
		}
		return nil, forbidden
	}
	return list, fault{}
}
func (s *Server) read(ctx context.Context, r *http.Request, p identity, op string) (object, fault) {
	switch op {
	case "models":
		routes, f := s.routes(ctx, p, "", false)
		if f.status != 0 {
			return nil, f
		}
		data := make([]object, 0, len(routes))
		for _, a := range routes {
			data = append(data, object{"id": a.model, "object": "model", "currency": "CNY", "context_limit": a.window, "max_output_tokens": a.output, "input_per_million_micro": a.sellIn, "output_per_million_micro": a.sellOut})
		}
		return object{"object": "list", "data": data}, fault{}
	case "balance":
		var b, h, v int64
		err := s.DB.QueryRow(ctx, `SELECT balance_micro,held_micro,available_micro FROM chy.wallets WHERE tenant_id=$1 AND project_id=$2`, p.tenant, p.project).Scan(&b, &h, &v)
		if err != nil {
			return nil, busy
		}
		return object{"project_id": p.project, "currency": "CNY", "balance_micro": b, "held_micro": h, "available_micro": v}, fault{}
	default:
		id := r.PathValue("request_id")
		if len(id) != 36 || uuid.Validate(id) != nil {
			return nil, bad
		}
		var model, status, state string
		var hold int64
		var charge, in, out *int64
		err := s.DB.QueryRow(ctx, `SELECT r.model_id,r.status,r.settlement_status,r.reserved_micro,r.charged_micro,u.input_tokens,u.output_tokens
  FROM chy.requests r LEFT JOIN chy.usage_records u USING(request_id)
  WHERE r.tenant_id=$1 AND r.project_id=$2 AND r.request_id=$3`, p.tenant, p.project, id).Scan(&model, &status, &state, &hold, &charge, &in, &out)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, missing
		}
		if err != nil {
			return nil, busy
		}
		var usage object
		if in != nil && out != nil {
			usage = object{"prompt_tokens": *in, "completion_tokens": *out, "total_tokens": *in + *out}
		}
		return object{"request_id": id, "model": model, "status": status, "settlement_status": state, "reserved_micro": hold, "charged_micro": charge, "usage": usage}, fault{}
	}
}
