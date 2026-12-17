package router

import "time"

// Backup tiers enter consideration only when no preferred channel is usable.
func (r *Router) availableTier(routes []Candidate, now time.Time) []int {
	var tier []int
	for i, c := range routes {
		if !r.states[c.endpoint()].available(now) {
			continue
		}
		if len(tier) == 0 || c.Priority < routes[tier[0]].Priority {
			tier = tier[:0]
		}
		if len(tier) == 0 || c.Priority == routes[tier[0]].Priority {
			tier = append(tier, i)
		}
	}
	return tier
}

func first(routes []Candidate, tier []int) int {
	best := tier[0]
	for _, i := range tier[1:] {
		if routes[i].ID < routes[best].ID {
			best = i
		}
	}
	return best
}
