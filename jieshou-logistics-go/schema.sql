CREATE TABLE IF NOT EXISTS accounts (
    id text PRIMARY KEY,
    role text NOT NULL CHECK (role IN ('dispatch','gate','yard','scale','print','shipper','checker','driver','registry','erp')),
    token_hash bytea UNIQUE NOT NULL,
    enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS drivers (
    id text PRIMARY KEY REFERENCES accounts(id),
    name text NOT NULL,
    blacklisted boolean NOT NULL DEFAULT false,
    approved boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS vehicles (
    plate text PRIMARY KEY,
    driver_id text NOT NULL REFERENCES drivers(id),
    approved boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS orders (
    id text PRIMARY KEY,
    source text NOT NULL CHECK (source IN ('erp','manual')),
    source_revision bigint NOT NULL CHECK (source_revision > 0),
    product text NOT NULL,
    formula_version text NOT NULL,
    formula text NOT NULL,
    total_kg bigint NOT NULL CHECK (total_kg > 0),
    reserved_kg bigint NOT NULL DEFAULT 0 CHECK (reserved_kg >= 0),
    shipped_kg bigint NOT NULL DEFAULT 0 CHECK (shipped_kg >= 0),
    CHECK (reserved_kg + shipped_kg <= total_kg)
);
CREATE TABLE IF NOT EXISTS waybills (
    id text PRIMARY KEY,
    order_id text NOT NULL REFERENCES orders(id),
    driver_id text NOT NULL REFERENCES drivers(id),
    plate text NOT NULL REFERENCES vehicles(plate),
    planned_kg bigint NOT NULL CHECK (planned_kg > 0),
    product text NOT NULL,
    formula_version text NOT NULL,
    formula text NOT NULL,
    state text NOT NULL,
    version bigint NOT NULL DEFAULT 1,
    ticket_id text UNIQUE,
    tare_kg bigint CHECK (tare_kg > 0),
    gross_kg bigint CHECK (gross_kg >= tare_kg),
    net_kg bigint GENERATED ALWAYS AS (gross_kg - tare_kg) STORED,
    shipper_id text REFERENCES accounts(id),
    checker_id text REFERENCES accounts(id),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (checker_id IS NULL OR (shipper_id IS NOT NULL AND shipper_id <> checker_id))
);
CREATE INDEX IF NOT EXISTS waybills_updates ON waybills(updated_at DESC, id);
CREATE INDEX IF NOT EXISTS waybills_driver_updates ON waybills(driver_id, updated_at DESC, id);
CREATE UNIQUE INDEX IF NOT EXISTS waybills_active_plate ON waybills(plate)
    WHERE state IN ('entered','tared','called','formula_hold','formula_checked','printed','loaded','shipper_confirmed','weighed','verified');
CREATE TABLE IF NOT EXISTS waybill_events (
    waybill_id text NOT NULL REFERENCES waybills(id),
    version bigint NOT NULL,
    action text NOT NULL,
    actor text NOT NULL REFERENCES accounts(id),
    from_state text NOT NULL,
    to_state text NOT NULL,
    detail jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (waybill_id, version)
);
CREATE TABLE IF NOT EXISTS driver_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor text NOT NULL REFERENCES accounts(id),
    driver_id text NOT NULL REFERENCES drivers(id),
    detail jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS request_results (
    actor text NOT NULL REFERENCES accounts(id),
    request_key text NOT NULL,
    digest bytea NOT NULL,
    response jsonb,
    PRIMARY KEY (actor, request_key)
);
