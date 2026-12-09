package main

type product struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Category    string `json:"category"`
	Subtitle    string `json:"subtitle"`
	Price       int64  `json:"price"`
	ListPrice   int64  `json:"listPrice"`
	MemberPrice int64  `json:"memberPrice"`
	Floor       int64  `json:"floor,omitempty"`
	Stock       int64  `json:"stock"`
	Image       string `json:"image"`
	Badge       string `json:"badge"`
	Active      *int   `json:"active,omitempty"`
}

type showroom struct {
	ID       string   `json:"id"`
	City     string   `json:"city"`
	Name     string   `json:"name"`
	Address  string   `json:"address"`
	Hours    string   `json:"hours"`
	Products []string `json:"products"`
}

type liveRoom struct {
	Title    string   `json:"title"`
	Host     string   `json:"host"`
	Status   string   `json:"status"`
	Source   string   `json:"source"`
	Products []string `json:"products"`
}

type deal struct {
	Product   string `json:"product"`
	Price     int64  `json:"price"`
	Remaining int64  `json:"remaining"`
	Capacity  int64  `json:"capacity"`
}

type flash struct {
	ID    int64  `json:"id"`
	Start int64  `json:"start"`
	End   int64  `json:"end"`
	Deals []deal `json:"deals"`
}

type storefront struct {
	Now        int64      `json:"now"`
	Categories []string   `json:"categories"`
	Showrooms  []showroom `json:"showrooms"`
	Live       liveRoom   `json:"live"`
	Products   []product  `json:"products"`
	Flash      *flash     `json:"flash"`
	Commerce   any        `json:"commerce"`
}

type member struct {
	ID        int64
	Name      string
	Account   string
	Password  string
	Code      string
	Referrer  *int64
	Points    int64
	Purchased int64
}

type actor struct {
	Member   *int64
	Operator bool
}

type credentials struct {
	Name     string `json:"name"`
	Account  string `json:"account"`
	Password string `json:"password"`
	Ref      string `json:"ref"`
}

type ledgerEntry struct {
	Type    string  `json:"type"`
	Amount  int64   `json:"amount"`
	OrderID *string `json:"orderId"`
	Created int64   `json:"created"`
}

type payout struct {
	ID        string  `json:"id"`
	Amount    int64   `json:"amount"`
	Status    string  `json:"status"`
	Created   int64   `json:"created"`
	Updated   *int64  `json:"updated"`
	Reference *string `json:"reference"`
}

type operatorPayout struct {
	payout
	Member  int64  `json:"member"`
	Name    string `json:"name"`
	Account string `json:"account"`
}

type memberProfile struct {
	Name              string        `json:"name"`
	Account           string        `json:"account"`
	Points            int64         `json:"points"`
	Purchased         int64         `json:"purchased"`
	Code              string        `json:"code"`
	Commission        int64         `json:"commission"`
	CommissionBalance int64         `json:"commissionBalance"`
	Invited           int64         `json:"invited"`
	Level             string        `json:"level"`
	Payouts           []payout      `json:"payouts"`
	Ledger            []ledgerEntry `json:"ledger"`
}

type cartItem struct {
	ID       string `json:"id"`
	Quantity int64  `json:"quantity"`
	Flash    bool   `json:"flash"`
}

// Field order also matches the serialized checkout fingerprint stored by the earlier service.
type checkout struct {
	Items      []cartItem `json:"items"`
	Delivery   string     `json:"delivery"`
	Showroom   *string    `json:"showroom"`
	Channel    string     `json:"channel"`
	PointsUsed int64      `json:"pointsUsed"`
}

type checkoutInput struct {
	checkout
	Contact       string `json:"contact"`
	Phone         string `json:"phone"`
	Address       string `json:"address"`
	Request       string `json:"request"`
	ExpectedTotal *int64 `json:"expectedTotal"`
}

type quotedItem struct {
	cartItem
	Title    string `json:"title"`
	Image    string `json:"image"`
	Price    int64  `json:"price"`
	Campaign *int64 `json:"campaign"`
}

type quote struct {
	Items        []quotedItem `json:"items"`
	Subtotal     int64        `json:"subtotal"`
	Shipping     int64        `json:"shipping"`
	MaxPoints    int64        `json:"maxPoints"`
	Total        int64        `json:"total"`
	PointsEarned int64        `json:"pointsEarned"`
	Commission   int64        `json:"commission"`
}

type orderItem struct {
	OrderID  string `json:"orderId"`
	Product  string `json:"product"`
	Title    string `json:"title"`
	Image    string `json:"image"`
	Quantity int64  `json:"quantity"`
	Price    int64  `json:"price"`
	Campaign *int64 `json:"campaign"`
}

type order struct {
	ID           string      `json:"id"`
	Member       int64       `json:"member"`
	Status       string      `json:"status"`
	Created      int64       `json:"created"`
	Subtotal     int64       `json:"subtotal"`
	Shipping     int64       `json:"shipping"`
	PointsUsed   int64       `json:"pointsUsed"`
	PointsEarned int64       `json:"pointsEarned"`
	Total        int64       `json:"total"`
	Showroom     *string     `json:"showroom"`
	Channel      string      `json:"channel"`
	Delivery     string      `json:"delivery"`
	Contact      string      `json:"contact"`
	Phone        string      `json:"phone"`
	Address      string      `json:"address"`
	Tracking     *string     `json:"tracking"`
	Items        []orderItem `json:"items"`
	fingerprint  string
	referrer     *int64
	commission   int64
}

type showroomAnalytics struct {
	showroom
	Visits int64 `json:"visits"`
	Orders int64 `json:"orders"`
	Sales  int64 `json:"sales"`
}

type operatorData struct {
	storefront
	Orders    []order             `json:"orders"`
	Payouts   []operatorPayout    `json:"payouts"`
	Analytics []showroomAnalytics `json:"analytics"`
}
