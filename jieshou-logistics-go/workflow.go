package main

import "net/http"

type transition struct {
	role string
	from []string
	to   string
}

var transitions = map[string]transition{
	"accept":        {"driver", []string{"allocated"}, "accepted"},
	"enter":         {"gate", []string{"accepted"}, "entered"},
	"tare":          {"scale", []string{"entered"}, "tared"},
	"call":          {"yard", []string{"tared"}, "called"},
	"formula_issue": {"yard", []string{"called", "formula_checked"}, "formula_hold"},
	"formula_check": {"yard", []string{"called", "formula_hold"}, "formula_checked"},
	"print":         {"print", []string{"formula_checked"}, "printed"},
	"reprint":       {"print", []string{"printed", "loaded", "shipper_confirmed", "weighed", "verified"}, ""},
	"load":          {"yard", []string{"printed"}, "loaded"},
	"shipper_sign":  {"shipper", []string{"loaded"}, "shipper_confirmed"},
	"weigh":         {"scale", []string{"shipper_confirmed", "weighed", "verified"}, "weighed"},
	"verify":        {"checker", []string{"weighed"}, "verified"},
	"depart":        {"gate", []string{"verified"}, "in_transit"},
	"receive":       {"driver", []string{"in_transit"}, "received"},
	"cancel":        {"dispatch", []string{"allocated", "accepted"}, "cancelled"},
}

type actor struct {
	ID   string
	Role string
}

type waybill struct {
	ID             string `json:"id"`
	OrderID        string `json:"order_id"`
	DriverID       string `json:"driver_id"`
	Plate          string `json:"plate"`
	PlannedKG      int64  `json:"planned_kg"`
	Product        string `json:"product"`
	FormulaVersion string `json:"formula_version"`
	Formula        string `json:"formula"`
	State          string `json:"state"`
	Version        int64  `json:"version"`
	TicketID       string `json:"ticket_id"`
	TareKG         *int64 `json:"tare_kg"`
	GrossKG        *int64 `json:"gross_kg"`
	NetKG          *int64 `json:"net_kg"`
	Shipper        string `json:"shipper_id"`
	Checker        string `json:"checker_id"`
}

type actionInput struct {
	Action         string `json:"action"`
	Version        int64  `json:"version"`
	WeightKG       *int64 `json:"weight_kg,omitempty"`
	FormulaVersion string `json:"formula_version,omitempty"`
	Reason         string `json:"reason,omitempty"`
	PaperConfirmed bool   `json:"paper_confirmed,omitempty"`
}

func transitionTo(a actor, w waybill, in actionInput, blacklisted bool) (string, error) {
	step, ok := transitions[in.Action]
	if !ok {
		return "", problem(http.StatusBadRequest, "未知业务动作")
	}
	if a.Role != step.role || (a.Role == "driver" && a.ID != w.DriverID) {
		return "", problem(http.StatusForbidden, "当前账号无此操作权限")
	}
	if w.Version != in.Version {
		return "", problem(http.StatusConflict, "运单已更新，请刷新后重试")
	}
	if !contains(step.from, w.State) {
		return "", problem(http.StatusConflict, "当前工序无法执行该操作")
	}
	switch in.Action {
	case "accept":
		if blacklisted {
			return "", problem(http.StatusForbidden, "司机命中黑名单")
		}
	case "enter":
		if blacklisted && in.Reason == "" {
			return "", problem(http.StatusConflict, "黑名单例外入园需要填写原因")
		}
	case "tare", "weigh":
		if in.WeightKG == nil || *in.WeightKG <= 0 || *in.WeightKG > 1_000_000 {
			return "", problem(http.StatusBadRequest, "请录入有效的整公斤重量")
		}
		if in.Action == "weigh" && (w.TareKG == nil || *in.WeightKG <= *w.TareKG) {
			return "", problem(http.StatusConflict, "重磅重量必须大于皮重")
		}
		if in.Action == "weigh" && w.GrossKG != nil && in.Reason == "" {
			return "", problem(http.StatusBadRequest, "复磅需要填写原因")
		}
	case "formula_check":
		if w.FormulaVersion != in.FormulaVersion {
			return "", problem(http.StatusConflict, "请核对运单锁定的配方版本")
		}
		if w.State == "formula_hold" && in.Reason == "" {
			return "", problem(http.StatusBadRequest, "复核需要填写处理结果")
		}
	case "formula_issue", "cancel":
		if in.Reason == "" {
			return "", problem(http.StatusBadRequest, "请填写操作原因")
		}
	case "print", "reprint":
		if !in.PaperConfirmed || (in.Action == "reprint" && in.Reason == "") {
			return "", problem(http.StatusBadRequest, "请确认实物出纸，补打需填写原因")
		}
	case "verify":
		if w.Shipper == "" || w.Shipper == a.ID {
			return "", problem(http.StatusConflict, "需要两位不同人员分别确认")
		}
	case "depart":
		if w.NetKG == nil || *w.NetKG <= 0 || w.Shipper == "" || w.Checker == "" || w.Shipper == w.Checker {
			return "", problem(http.StatusConflict, "缺少有效称重或双人确认")
		}
	}
	if step.to == "" {
		return w.State, nil
	}
	return step.to, nil
}

func contains(values []string, value string) bool {
	for _, candidate := range values {
		if value == candidate {
			return true
		}
	}
	return false
}
