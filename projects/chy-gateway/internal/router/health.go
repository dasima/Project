package router

import (
	"sync"
	"time"
)

// Public aliases of an upstream share passive health observations.
type endpoint struct{ provider, channel, upstream string }

func (c Candidate) endpoint() endpoint { return endpoint{c.Provider, c.Channel, c.Upstream} }

type health struct {
	breaker
	latency time.Duration
	sampled time.Time
	failed  time.Time
}

type Result uint8

const (
	Neutral Result = iota
	Success
	Failure
)

// Selection ties an observation to the breaker generation that authorized it.
type Selection struct {
	once   sync.Once
	router *Router
	health *health
	epoch  uint64
}

func (s *Selection) Cancel() { s.Report(Neutral, 0) }

func (s *Selection) Report(result Result, elapsed time.Duration) {
	s.once.Do(func() {
		r, h := s.router, s.health
		r.mu.Lock()
		defer r.mu.Unlock()
		if s.epoch != h.epoch {
			return
		}
		now := r.now()
		h.record(result, r.config, now)
		if result == Failure {
			h.failed = now
		}
		if result == Success && elapsed > 0 {
			h.failed = time.Time{}
			if h.sampled.IsZero() || now.Sub(h.sampled) >= sampleTTL {
				h.latency = elapsed
			} else {
				h.latency += (elapsed - h.latency) / 4
			}
			h.sampled = now
		}
	})
}
