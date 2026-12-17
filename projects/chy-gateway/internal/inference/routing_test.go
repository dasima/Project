package inference

import (
	"context"
	"testing"

	"chy/gateway/internal/provider"
	"chy/gateway/internal/router"
)

func TestRouteResult(t *testing.T) {
	for _, tc := range []struct {
		err                   error
		confirmed, downstream bool
		want                  router.Result
	}{
		{nil, true, false, router.Success},
		{nil, false, false, router.Failure},
		{provider.ErrInvalidRequest, false, false, router.Neutral},
		{context.Canceled, false, false, router.Neutral},
		{context.DeadlineExceeded, false, false, router.Failure},
		{provider.ErrProtocol, false, false, router.Failure},
		{provider.ErrUsage, false, false, router.Failure},
		{provider.ErrUpstream, false, true, router.Neutral},
		{&provider.HTTPError{Status: 400}, false, false, router.Neutral},
		{&provider.HTTPError{Status: 422}, false, false, router.Neutral},
		{&provider.HTTPError{Status: 401}, false, false, router.Failure},
		{&provider.HTTPError{Status: 429}, false, false, router.Failure},
		{&provider.HTTPError{Status: 503}, false, false, router.Failure},
	} {
		if got := routeResult(tc.err, tc.confirmed, tc.downstream); got != tc.want {
			t.Errorf("%+v: result %d", tc, got)
		}
	}
}

func TestSelectRouteKeepsAccountAndPriceTogether(t *testing.T) {
	r, err := router.New(router.Config{Strategy: "cost"})
	if err != nil {
		t.Fatal(err)
	}
	s := New(Config{Router: r})
	routes := []route{
		{channel: "one", id: "a", buyIn: 10, account: provider.Account{Key: "first"}},
		{channel: "two", id: "b", buyIn: 2, account: provider.Account{Key: "second"}},
	}
	a, selection := s.selectRoute(routes, 123, 1)
	if selection == nil || a.id != "b" || a.account.Key != "second" || a.buyIn != 2 {
		t.Fatal("selected route lost account or price")
	}
	selection.Cancel()
}
