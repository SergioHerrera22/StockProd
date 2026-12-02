ALTER TYPE merchandise_request_status ADD VALUE IF NOT EXISTS 'ENTREGA_PARCIAL';
CREATE TABLE IF NOT EXISTS merchandise_request_preparations (
 id bigserial PRIMARY KEY,
 request_id integer NOT NULL REFERENCES merchandise_requests(id) ON DELETE CASCADE,
 prepared_by integer NOT NULL REFERENCES users(id),
 prepared_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_merch_request_preparations_request ON merchandise_request_preparations(request_id,prepared_at DESC);
CREATE TABLE IF NOT EXISTS merchandise_request_preparation_items (
 id bigserial PRIMARY KEY,
 preparation_id bigint NOT NULL REFERENCES merchandise_request_preparations(id) ON DELETE CASCADE,
 request_item_id integer NOT NULL REFERENCES merchandise_request_items(id) ON DELETE CASCADE,
 quantity_prepared numeric(14,3) NOT NULL CHECK(quantity_prepared>=0),
 quantity_missing numeric(14,3) NOT NULL DEFAULT 0 CHECK(quantity_missing>=0),
 CHECK(quantity_prepared+quantity_missing>0),
 UNIQUE(preparation_id,request_item_id)
);
CREATE INDEX IF NOT EXISTS idx_merch_request_preparation_items_item ON merchandise_request_preparation_items(request_item_id);
