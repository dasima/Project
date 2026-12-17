package router

import "time"

// An open circuit admits exactly one real request after cooldown. An old
// in-flight completion cannot undo a newer transition to open or closed.
type breaker struct {
	failures int
	until    time.Time
	probing  bool
	epoch    uint64
}

func (h *health) available(now time.Time) bool {
	return h == nil || !h.probing && !now.Before(h.until)
}

func (b *breaker) record(result Result, c Config, now time.Time) {
	if c.FailureThreshold == 0 {
		return
	}
	probe := b.probing
	b.probing = false
	switch result {
	case Success:
		b.failures = 0
		if probe {
			b.until = time.Time{}
			b.epoch++
		}
	case Failure:
		b.failures++
		if probe || b.failures >= c.FailureThreshold {
			b.epoch++
			b.until = now.Add(time.Duration(c.CooldownSeconds) * time.Second)
		}
	case Neutral:
		// A cancelled probe can be claimed by the next request immediately.
		return
	}
}
