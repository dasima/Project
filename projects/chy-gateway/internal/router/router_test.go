package router

import (
	"sync"
	"testing"
	"time"
)

func testRouter(t *testing.T, c Config) (*Router, *time.Time) {
	t.Helper()
	r, err := New(c)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1700000000, 0)
	r.now = func() time.Time { return now }
	return r, &now
}

func pool() []Candidate {
	return []Candidate{
		{ID: "0", Channel: "backup", Provider: "openai", Upstream: "model", Priority: 2},
		{ID: "b", Channel: "second", Provider: "openai", Upstream: "model", Priority: 1, Weight: 3, BuyIn: 1, BuyOut: 6},
		{ID: "a", Channel: "first", Provider: "openai", Upstream: "model", Priority: 1, BuyIn: 3, BuyOut: 2},
	}
}

func choose(t *testing.T, r *Router, cs []Candidate, want int) *Selection {
	t.Helper()
	i, s := r.Select(cs, 10, 10)
	if i != want || (s == nil) != (want < 0) {
		t.Fatalf("selected %d, want %d", i, want)
	}
	return s
}

func TestPriorityAndLegacy(t *testing.T) {
	r, _ := testRouter(t, Config{})
	choose(t, r, nil, -1)
	for range 10 {
		choose(t, r, pool(), 2).Report(Failure, 0)
	}
	choose(t, r, pool(), 2).Cancel()
}

func TestWeightedBoundaries(t *testing.T) {
	r, _ := testRouter(t, Config{Strategy: "weighted"})
	for ticket, want := range []int{1, 1, 1, 2} {
		r.draw = func(total int64) int64 {
			if total != 4 {
				t.Fatalf("weight sum %d", total)
			}
			return int64(ticket)
		}
		choose(t, r, pool(), want).Cancel()
	}
}

func TestCostInputOutputAndOverflow(t *testing.T) {
	r, _ := testRouter(t, Config{Strategy: "cost"})
	cs := pool()
	choose(t, r, cs, 2).Cancel()
	if i, _ := r.Select(cs, 20, 1); i != 1 {
		t.Fatalf("input-heavy estimate selected %d", i)
	}
	cs[1].BuyIn = 1<<53 - 1
	cs[2].BuyIn = 1
	if i, _ := r.Select(cs, 1048576, 1); i != 2 {
		t.Fatalf("overflow selected %d", i)
	}
	cs[2].BuyIn, cs[2].BuyOut = cs[1].BuyIn, cs[1].BuyOut
	choose(t, r, cs, 2).Cancel()
}

func TestLatencySamplingAndExpiry(t *testing.T) {
	r, now := testRouter(t, Config{Strategy: "latency"})
	cs := pool()
	choose(t, r, cs, 2).Report(Success, 200*time.Millisecond)
	choose(t, r, cs, 1).Report(Success, 100*time.Millisecond)
	choose(t, r, cs, 1).Report(Success, 300*time.Millisecond)
	choose(t, r, cs, 1).Report(Success, 500*time.Millisecond)
	choose(t, r, cs, 2).Report(Success, 300*time.Millisecond)
	choose(t, r, cs, 2).Report(Success, time.Second)
	choose(t, r, cs, 1).Cancel()
	*now = now.Add(sampleTTL)
	choose(t, r, cs, 2).Cancel()
}

func TestCircuitLifecycleAndLateCompletions(t *testing.T) {
	r, now := testRouter(t, Config{FailureThreshold: 2, CooldownSeconds: 15})
	cs := pool()
	choose(t, r, cs, 2).Report(Failure, 0)
	choose(t, r, cs, 2).Report(Success, time.Second)
	late := choose(t, r, cs, 2)
	first := choose(t, r, cs, 2)
	first.Report(Failure, 0)
	first.Report(Failure, 0)
	choose(t, r, cs, 2).Cancel()
	choose(t, r, cs, 2).Report(Failure, 0)
	late.Report(Success, time.Second)
	choose(t, r, cs, 1).Report(Failure, 0)
	choose(t, r, cs, 1).Report(Failure, 0)
	choose(t, r, cs, 0).Cancel()
	choose(t, r, cs[1:], -1)
	*now = now.Add(15 * time.Second)
	probe := choose(t, r, cs, 2)
	choose(t, r, cs, 1).Cancel()
	probe.Cancel()
	choose(t, r, cs, 2).Report(Failure, 0)
	choose(t, r, cs, 1).Report(Success, time.Second)
	*now = now.Add(15 * time.Second)
	choose(t, r, cs, 2).Report(Success, time.Second)
	choose(t, r, cs, 2).Cancel()
}

func TestIsolationAndConcurrentHalfOpen(t *testing.T) {
	r, now := testRouter(t, Config{FailureThreshold: 1, CooldownSeconds: 10})
	cs := pool()[2:]
	choose(t, r, cs, 0).Report(Failure, 0)
	changed := cs[0]
	changed.ID = "another-alias"
	choose(t, r, []Candidate{changed}, -1)
	for _, mutate := range []func(*Candidate){
		func(c *Candidate) { c.Channel = "other" },
		func(c *Candidate) { c.Upstream = "other" },
		func(c *Candidate) { c.Provider = "other" },
	} {
		other := changed
		mutate(&other)
		choose(t, r, []Candidate{other}, 0).Cancel()
	}
	*now = now.Add(10 * time.Second)
	var wg sync.WaitGroup
	probes := make(chan *Selection, 32)
	for range cap(probes) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, s := r.Select(cs, 1, 1); s != nil {
				probes <- s
			}
		}()
	}
	wg.Wait()
	if len(probes) != 1 {
		t.Fatalf("half-open probe count: %d", len(probes))
	}
	(<-probes).Report(Success, time.Millisecond)
	choose(t, r, cs, 0).Cancel()
}

func TestLatencyFailedFirstSample(t *testing.T) {
	r, now := testRouter(t, Config{Strategy: "latency"})
	cs := pool()
	choose(t, r, cs, 2).Report(Failure, 0)
	*now = now.Add(time.Second)
	choose(t, r, cs, 1).Report(Failure, 0)
	*now = now.Add(time.Second)
	choose(t, r, cs, 2).Report(Success, time.Second)
	choose(t, r, cs, 2).Cancel()
	*now = now.Add(4 * time.Minute)
	choose(t, r, cs, 2).Report(Success, time.Second)
	*now = now.Add(time.Minute)
	choose(t, r, cs, 1).Cancel()
}
