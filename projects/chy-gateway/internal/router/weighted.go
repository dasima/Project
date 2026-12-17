package router

// Weight is bounded by catalog validation. Unspecified weights count as one
// for old account snapshots and in-memory callers.
func weighted(routes []Candidate, tier []int, draw func(int64) int64) int {
	var total int64
	for _, i := range tier {
		total += int64(max(1, routes[i].Weight))
	}
	ticket := draw(total)
	for _, i := range tier {
		ticket -= int64(max(1, routes[i].Weight))
		if ticket < 0 {
			return i
		}
	}
	panic("router: draw outside weight range")
}
