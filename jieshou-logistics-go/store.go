package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
)

type orderInput struct {
	ID             string `json:"id"`
	Revision       int64  `json:"revision"`
	Product        string `json:"product"`
	FormulaVersion string `json:"formula_version"`
	Formula        string `json:"formula"`
	TotalKG        int64  `json:"total_kg"`
}

func importOrder(ctx context.Context, tx pgx.Tx, a actor, _ *http.Request, body []byte) (any, error) {
	if a.Role != "erp" && a.Role != "dispatch" {
		return nil, problem(http.StatusForbidden, "仅 ERP 和调度可以写入订单")
	}
	var in orderInput
	if err := decode(body, &in); err != nil {
		return nil, err
	}
	if !validID(in.ID) || !validID(in.FormulaVersion) || strings.TrimSpace(in.Product) == "" || strings.TrimSpace(in.Formula) == "" || in.TotalKG <= 0 || in.TotalKG > 1_000_000_000 || in.Revision < 1 {
		return nil, problem(http.StatusBadRequest, "订单、来源版本、品项、配方及运量均为必填项")
	}
	source := "erp"
	if a.Role == "dispatch" {
		source = "manual"
	}
	result, err := tx.Exec(ctx, `INSERT INTO orders (id,source,source_revision,product,formula_version,formula,total_kg)
		VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET source_revision=EXCLUDED.source_revision,
		product=EXCLUDED.product,formula_version=EXCLUDED.formula_version,formula=EXCLUDED.formula,total_kg=EXCLUDED.total_kg
		WHERE orders.source=EXCLUDED.source AND EXCLUDED.source_revision>orders.source_revision AND
		EXCLUDED.total_kg>=orders.reserved_kg+orders.shipped_kg`, in.ID, source, in.Revision, in.Product, in.FormulaVersion, in.Formula, in.TotalKG)
	if err != nil {
		return nil, err
	}
	if result.RowsAffected() == 0 {
		var same bool
		err = tx.QueryRow(ctx, `SELECT source=$2 AND source_revision=$3 AND product=$4 AND formula_version=$5 AND formula=$6 AND total_kg=$7
			FROM orders WHERE id=$1`, in.ID, source, in.Revision, in.Product, in.FormulaVersion, in.Formula, in.TotalKG).Scan(&same)
		if err != nil {
			return nil, err
		}
		if !same {
			return nil, problem(http.StatusConflict, "订单来源、版本或数量冲突，需人工对账")
		}
	}
	return map[string]any{"id": in.ID, "revision": in.Revision}, nil
}

type driverInput struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Plate       string `json:"plate"`
	Approved    bool   `json:"approved"`
	Blacklisted bool   `json:"blacklisted"`
	Reason      string `json:"reason"`
}

func saveDriver(ctx context.Context, tx pgx.Tx, a actor, _ *http.Request, body []byte) (any, error) {
	if a.Role != "registry" {
		return nil, problem(http.StatusForbidden, "仅登记岗位可审核司机和车辆")
	}
	var in driverInput
	if err := decode(body, &in); err != nil {
		return nil, err
	}
	if !validID(in.ID) || !validID(in.Plate) || strings.TrimSpace(in.Name) == "" || strings.TrimSpace(in.Reason) == "" {
		return nil, problem(http.StatusBadRequest, "司机、车辆和审核原因均为必填项")
	}
	var role string
	if err := tx.QueryRow(ctx, `SELECT role FROM accounts WHERE id=$1 AND enabled`, in.ID).Scan(&role); err != nil {
		return nil, err
	}
	if role != "driver" {
		return nil, problem(http.StatusBadRequest, "账号须绑定司机岗位")
	}
	if _, err := tx.Exec(ctx, `INSERT INTO drivers(id,name,blacklisted,approved) VALUES($1,$2,$3,$4)
		ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,blacklisted=EXCLUDED.blacklisted,approved=EXCLUDED.approved`, in.ID, in.Name, in.Blacklisted, in.Approved); err != nil {
		return nil, err
	}
	vehicle, err := tx.Exec(ctx, `INSERT INTO vehicles(plate,driver_id,approved) VALUES($1,$2,$3)
		ON CONFLICT(plate) DO UPDATE SET approved=EXCLUDED.approved WHERE vehicles.driver_id=EXCLUDED.driver_id`, in.Plate, in.ID, in.Approved)
	if err != nil {
		return nil, err
	}
	if vehicle.RowsAffected() == 0 {
		return nil, problem(http.StatusConflict, "车辆已绑定其他司机")
	}
	if _, err := tx.Exec(ctx, `INSERT INTO driver_events(actor,driver_id,detail) VALUES($1,$2,$3)`, a.ID, in.ID, body); err != nil {
		return nil, err
	}
	return in, nil
}

type allocation struct {
	OrderID   string `json:"order_id"`
	DriverID  string `json:"driver_id"`
	Plate     string `json:"plate"`
	PlannedKG int64  `json:"planned_kg"`
}

const waybillFields = `id,order_id,driver_id,plate,planned_kg,product,formula_version,formula,state,version,
	coalesce(ticket_id,''),tare_kg,gross_kg,net_kg,coalesce(shipper_id,''),coalesce(checker_id,'')`

func scanWaybill(row pgx.Row) (waybill, error) {
	var w waybill
	err := row.Scan(&w.ID, &w.OrderID, &w.DriverID, &w.Plate, &w.PlannedKG, &w.Product, &w.FormulaVersion, &w.Formula,
		&w.State, &w.Version, &w.TicketID, &w.TareKG, &w.GrossKG, &w.NetKG, &w.Shipper, &w.Checker)
	return w, err
}

func allocate(ctx context.Context, tx pgx.Tx, a actor, _ *http.Request, body []byte) (any, error) {
	if a.Role != "dispatch" {
		return nil, problem(http.StatusForbidden, "仅调度可以配载")
	}
	var in allocation
	if err := decode(body, &in); err != nil {
		return nil, err
	}
	if !validID(in.OrderID) || !validID(in.DriverID) || !validID(in.Plate) || in.PlannedKG < 1 || in.PlannedKG > 1_000_000 {
		return nil, problem(http.StatusBadRequest, "请选择订单、司机、车牌及有效配载量")
	}
	var blacklisted bool
	err := tx.QueryRow(ctx, `SELECT d.blacklisted FROM drivers d JOIN vehicles v ON v.driver_id=d.id
		WHERE d.id=$1 AND v.plate=$2 AND d.approved AND v.approved FOR SHARE OF d,v`, in.DriverID, in.Plate).Scan(&blacklisted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, problem(http.StatusConflict, "司机或车辆未通过审核")
	}
	if err != nil {
		return nil, err
	}
	var product, version, formula string
	err = tx.QueryRow(ctx, `UPDATE orders SET reserved_kg=reserved_kg+$2 WHERE id=$1 AND total_kg-reserved_kg-shipped_kg>=$2
		RETURNING product,formula_version,formula`, in.OrderID, in.PlannedKG).Scan(&product, &version, &formula)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, problem(http.StatusConflict, "订单不存在或可配数量不足")
	}
	if err != nil {
		return nil, err
	}
	w, err := scanWaybill(tx.QueryRow(ctx, `INSERT INTO waybills(id,order_id,driver_id,plate,planned_kg,product,formula_version,formula,state)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,'allocated') RETURNING `+waybillFields,
		newID(10), in.OrderID, in.DriverID, in.Plate, in.PlannedKG, product, version, formula))
	if err != nil {
		return nil, err
	}
	detail, err := json.Marshal(map[string]any{"planned_kg": in.PlannedKG, "blacklist_warning": blacklisted})
	if err != nil {
		return nil, err
	}
	if err = recordEvent(ctx, tx, w, a, "allocate", "", detail); err != nil {
		return nil, err
	}
	return struct {
		waybill
		BlacklistWarning bool `json:"blacklist_warning"`
	}{w, blacklisted}, nil
}

func applyAction(ctx context.Context, tx pgx.Tx, a actor, r *http.Request, body []byte) (any, error) {
	var in actionInput
	if err := decode(body, &in); err != nil {
		return nil, err
	}
	in.Reason = strings.TrimSpace(in.Reason)
	w, err := scanWaybill(tx.QueryRow(ctx, `SELECT `+waybillFields+` FROM waybills WHERE id=$1 FOR UPDATE`, r.PathValue("id")))
	if err != nil {
		return nil, err
	}
	var blacklisted bool
	if in.Action == "accept" || in.Action == "enter" {
		err = tx.QueryRow(ctx, `SELECT blacklisted FROM drivers WHERE id=$1 FOR SHARE`, w.DriverID).Scan(&blacklisted)
		if err != nil {
			return nil, err
		}
	}
	next, err := transitionTo(a, w, in, blacklisted)
	if err != nil {
		return nil, err
	}
	if in.Action == "depart" || in.Action == "cancel" {
		var shipped int64
		if in.Action == "depart" {
			shipped = w.PlannedKG
		}
		if _, err = tx.Exec(ctx, `UPDATE orders SET reserved_kg=reserved_kg-$2,shipped_kg=shipped_kg+$3 WHERE id=$1`, w.OrderID, w.PlannedKG, shipped); err != nil {
			return nil, err
		}
	}
	previous := w.State
	w, err = scanWaybill(tx.QueryRow(ctx, `UPDATE waybills SET state=$2,version=version+1,updated_at=now(),
		tare_kg=CASE WHEN $3='tare' THEN $4 ELSE tare_kg END,
		gross_kg=CASE WHEN $3='weigh' THEN $4 ELSE gross_kg END,
		ticket_id=CASE WHEN $3='call' THEN 'T-' || id ELSE ticket_id END,
		shipper_id=CASE WHEN $3='shipper_sign' THEN $5 ELSE shipper_id END,
		checker_id=CASE WHEN $3='verify' THEN $5 WHEN $3='weigh' THEN NULL ELSE checker_id END
		WHERE id=$1 RETURNING `+waybillFields, w.ID, next, in.Action, in.WeightKG, a.ID))
	if err != nil {
		return nil, err
	}
	detail, err := json.Marshal(struct {
		actionInput
		BlacklistHit bool `json:"blacklist_hit,omitempty"`
	}{in, blacklisted})
	if err != nil {
		return nil, err
	}
	if err := recordEvent(ctx, tx, w, a, in.Action, previous, detail); err != nil {
		return nil, err
	}
	if a.Role == "driver" {
		w.Formula, w.FormulaVersion = "", ""
	}
	return w, nil
}

func recordEvent(ctx context.Context, tx pgx.Tx, w waybill, a actor, action, previous string, detail []byte) error {
	_, err := tx.Exec(ctx, `INSERT INTO waybill_events(waybill_id,version,action,actor,from_state,to_state,detail)
		VALUES($1,$2,$3,$4,$5,$6,$7)`, w.ID, w.Version, action, a.ID, previous, w.State, detail)
	return err
}

func (s service) orders(ctx context.Context, a actor, r *http.Request) (any, error) {
	if a.Role != "dispatch" && a.Role != "erp" {
		return nil, problem(http.StatusForbidden, "当前岗位无法查询订单")
	}
	return s.queryJSON(ctx, `SELECT to_jsonb(t) FROM (SELECT id,source,source_revision,product,formula_version,formula,total_kg,
		reserved_kg,shipped_kg,total_kg-reserved_kg-shipped_kg AS available_kg FROM orders WHERE ($1='' OR id=$1)
		AND id>$2 ORDER BY id LIMIT 100) t`, r.URL.Query().Get("id"), r.URL.Query().Get("after"))
}

func (s service) drivers(ctx context.Context, a actor, r *http.Request) (any, error) {
	if a.Role != "registry" && a.Role != "dispatch" {
		return nil, problem(http.StatusForbidden, "当前岗位无法查询登记资料")
	}
	return s.queryJSON(ctx, `SELECT to_jsonb(t) FROM (SELECT d.id,d.name,d.blacklisted,d.approved,v.plate,v.approved AS vehicle_approved
		FROM drivers d JOIN vehicles v ON v.driver_id=d.id WHERE ($1='' OR d.id=$1) AND v.plate>$2 ORDER BY v.plate LIMIT 100) t`,
		r.URL.Query().Get("id"), r.URL.Query().Get("after"))
}

func (s service) waybills(ctx context.Context, a actor, r *http.Request) (any, error) {
	if a.Role == "erp" || a.Role == "registry" {
		return nil, problem(http.StatusForbidden, "当前岗位无法查询运单")
	}
	rows, err := s.db.Query(ctx, `SELECT `+waybillFields+` FROM waybills WHERE ($1<>'driver' OR driver_id=$2)
		AND ($3='' OR id=$3) AND ($4='' OR state=$4) AND id>$5 ORDER BY id LIMIT 100`, a.Role, a.ID,
		r.URL.Query().Get("id"), r.URL.Query().Get("state"), r.URL.Query().Get("after"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]waybill, 0)
	for rows.Next() {
		w, err := scanWaybill(rows)
		if err != nil {
			return nil, err
		}
		if a.Role == "driver" {
			w.Formula, w.FormulaVersion = "", ""
		}
		result = append(result, w)
	}
	return result, rows.Err()
}

func (s service) events(ctx context.Context, a actor, r *http.Request) (any, error) {
	if contains([]string{"driver", "erp", "registry"}, a.Role) {
		return nil, problem(http.StatusForbidden, "当前岗位无法查看作业日志")
	}
	return s.queryJSON(ctx, `SELECT to_jsonb(t) FROM (SELECT action,actor,version,from_state,to_state,detail,created_at
		FROM waybill_events WHERE waybill_id=$1 ORDER BY version) t`, r.PathValue("id"))
}

func (s service) tickets(ctx context.Context, a actor, r *http.Request) (any, error) {
	if !contains([]string{"dispatch", "yard", "print"}, a.Role) {
		return nil, problem(http.StatusForbidden, "当前岗位无法查看装车票")
	}
	return s.queryJSON(ctx, `SELECT to_jsonb(t) FROM (SELECT w.ticket_id,w.id AS waybill_id,w.plate,w.state,c.actor AS called_by,
		c.created_at AS called_at,l.actor AS loaded_by,l.created_at AS loaded_at FROM waybills w
		JOIN waybill_events c ON c.waybill_id=w.id AND c.action='call'
		LEFT JOIN waybill_events l ON l.waybill_id=w.id AND l.action='load'
		WHERE w.ticket_id>$1 ORDER BY w.ticket_id LIMIT 100) t`, r.URL.Query().Get("after"))
}

func (s service) queryJSON(ctx context.Context, query string, args ...any) (any, error) {
	rows, err := s.db.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]json.RawMessage, 0)
	for rows.Next() {
		var value json.RawMessage
		if err := rows.Scan(&value); err != nil {
			return nil, err
		}
		result = append(result, value)
	}
	return result, rows.Err()
}
