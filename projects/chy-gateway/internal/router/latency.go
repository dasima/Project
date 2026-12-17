package router

import "time"

const sampleTTL = 5 * time.Minute

// Prefer unmeasured channels, then the fastest recent success. A failing
// channel cannot monopolize cold starts even with the circuit disabled.
// If all have failed, retry the oldest failure on the next real request.
func (r *Router) fastest(routes []Candidate, tier []int, now time.Time) int {
	score := func(i int) (time.Duration, time.Time) {
		h := r.states[routes[i].endpoint()]
		if h == nil {
			return 0, time.Time{}
		}
		if !h.failed.IsZero() && now.Sub(h.failed) < sampleTTL {
			return 0, h.failed
		}
		if now.Sub(h.sampled) >= sampleTTL {
			return 0, time.Time{}
		}
		return h.latency, time.Time{}
	}
	best := tier[0]
	for _, i := range tier[1:] {
		a, af := score(i)
		b, bf := score(best)
		if af.Before(bf) || af.Equal(bf) && (a < b || a == b && routes[i].ID < routes[best].ID) {
			best = i
		}
	}
	return best
}
