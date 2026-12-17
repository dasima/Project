package inference

import (
	"context"
	"errors"

	"chy/gateway/internal/provider"
	"chy/gateway/internal/router"
)

// The router only sees metadata. Credentials and the selected price version
// stay together in the original authorized route.
func (s *Server) selectRoute(routes []route, input, output int64) (route, *router.Selection) {
	candidates := make([]router.Candidate, len(routes))
	for i, a := range routes {
		candidates[i] = router.Candidate{
			ID: a.id, Provider: a.account.Provider, Channel: a.channel, Upstream: a.account.Model,
			Priority: a.priority, Weight: a.group.Weight, BuyIn: a.buyIn, BuyOut: a.buyOut,
		}
	}
	i, selection := s.Router.Select(candidates, input, output)
	if selection == nil {
		return route{}, nil
	}
	return routes[i], selection
}

// Availability and billing have different semantics. A provider 429 can
// release the hold and still count as a channel failure. Client mistakes,
// disconnects and local write failures must not trip the upstream circuit.
func routeResult(err error, confirmed, downstreamFailed bool) router.Result {
	if downstreamFailed || errors.Is(err, context.Canceled) || errors.Is(err, provider.ErrInvalidRequest) {
		return router.Neutral
	}
	if err == nil && confirmed {
		return router.Success
	}
	var he *provider.HTTPError
	if errors.As(err, &he) && he.Status >= 400 && he.Status < 500 {
		switch he.Status {
		case 401, 402, 403, 404, 408, 429:
			return router.Failure
		default:
			return router.Neutral
		}
	}
	return router.Failure
}
