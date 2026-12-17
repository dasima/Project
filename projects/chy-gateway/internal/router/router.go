// Package router selects one authorized channel without seeing credentials,
// prompts or customer identities. One Router is shared by an API process.
package router

import (
	"errors"
	"math/rand/v2"
	"sync"
	"time"
)

type Config struct {
	Strategy         string `json:"strategy,omitempty"`
	FailureThreshold int    `json:"failure_threshold,omitempty"`
	CooldownSeconds  int    `json:"cooldown_seconds,omitempty"`
}

func (c Config) Validate() error {
	switch c.Strategy {
	case "", "priority", "weighted", "cost", "latency":
	default:
		return errors.New("unknown routing strategy")
	}
	if c.FailureThreshold < 0 || c.FailureThreshold > 1000 || c.CooldownSeconds < 0 || c.CooldownSeconds > 86400 ||
		(c.FailureThreshold == 0) != (c.CooldownSeconds == 0) {
		return errors.New("failure_threshold and cooldown_seconds must both be zero or in 1..1000 and 1..86400 respectively")
	}
	return nil
}

// Candidate is projected from a trusted catalog for a single public model.
// ID breaks ties, while health follows the actual account and upstream model.
type Candidate struct {
	ID, Provider, Channel, Upstream string
	Priority                        int32
	Weight                          int
	BuyIn, BuyOut                   int64
}

type Router struct {
	config Config
	mu     sync.Mutex
	states map[endpoint]*health
	now    func() time.Time
	draw   func(int64) int64
}

func New(c Config) (*Router, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return &Router{config: c, states: make(map[endpoint]*health), now: time.Now, draw: rand.Int64N}, nil
}

// Select returns the index in the original slice and a single-use observation.
// Defer Cancel immediately, even if admission, reservation or dispatch may fail.
func (r *Router) Select(routes []Candidate, input, output int64) (int, *Selection) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	tier := r.availableTier(routes, now)
	if len(tier) == 0 {
		return -1, nil
	}
	var i int
	switch r.config.Strategy {
	case "weighted":
		i = weighted(routes, tier, r.draw)
	case "cost":
		i = cheapest(routes, tier, input, output)
	case "latency":
		i = r.fastest(routes, tier, now)
	default:
		i = first(routes, tier)
	}
	key := routes[i].endpoint()
	h := r.states[key]
	if h == nil {
		h = &health{}
		r.states[key] = h
	}
	if !h.until.IsZero() {
		h.probing = true
	}
	return i, &Selection{router: r, health: h, epoch: h.epoch}
}
