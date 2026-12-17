package router

import "math/big"

// Compare unrounded estimates in millionths of a micro-unit. The product of
// a valid price and token budget can exceed int64. Settlement uses actual usage.
func cheapest(routes []Candidate, tier []int, input, output int64) int {
	best := tier[0]
	var low, cost, extra big.Int
	for n, i := range tier {
		c := routes[i]
		cost.Mul(big.NewInt(input), big.NewInt(c.BuyIn))
		extra.Mul(big.NewInt(output), big.NewInt(c.BuyOut))
		cost.Add(&cost, &extra)
		if cmp := cost.Cmp(&low); n == 0 || cmp < 0 || cmp == 0 && c.ID < routes[best].ID {
			best = i
			low.Set(&cost)
		}
	}
	return best
}
