package observe

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
)

var (
	registerQueue sync.Once
	events        = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "chy_outbox_events", Help: "Settlement events in the shared database by status.",
	}, []string{"status"})
	review = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "chy_requests_in_review", Help: "Requests awaiting manual settlement review in the shared database.",
	})
	oldest = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "chy_outbox_oldest_seconds", Help: "Age of the oldest ready or leased settlement event, zero when empty.",
	})
	lastSuccess = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "chy_queue_last_success_timestamp_seconds", Help: "Unix time of the last successful queue snapshot.",
	})
	refreshErrors = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "chy_queue_refresh_errors_total", Help: "Failed queue snapshot queries.",
	})
)

// Queue runs on workers until cancellation. Scraping never blocks on database calls.
func Queue(ctx context.Context, db *pgxpool.Pool) {
	registerQueue.Do(func() {
		prometheus.MustRegister(events, review, oldest, lastSuccess, refreshErrors)
	})
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		refresh(ctx, db)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

type queryer interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

func refresh(parent context.Context, db queryer) {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	var ready, dead, pendingReview int64
	var age float64
	err := db.QueryRow(ctx, `SELECT
		count(*) FILTER (WHERE status = 'ready'),
		count(*) FILTER (WHERE status = 'dead'),
		(SELECT count(*) FROM chy.requests WHERE settlement_status = 'review'),
		greatest(0, extract(epoch FROM now() - min(created_at) FILTER (WHERE status IN ('ready','leased'))))::float8
		FROM chy.outbox WHERE event_type = 'settle' AND status IN ('ready','leased','dead')`).
		Scan(&ready, &dead, &pendingReview, &age)
	if err != nil {
		if parent.Err() == nil {
			refreshErrors.Inc()
		}
		return
	}
	events.WithLabelValues("ready").Set(float64(ready))
	events.WithLabelValues("dead").Set(float64(dead))
	review.Set(float64(pendingReview))
	oldest.Set(age)
	lastSuccess.SetToCurrentTime()
}
