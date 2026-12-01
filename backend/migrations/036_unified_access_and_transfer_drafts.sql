-- 036: alcance multiubicacion y permisos operativos de StockProd.
-- Conserva compatibilidad: arreglo vacio mantiene el comportamiento legacy.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS allowed_location_ids integer[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN users.allowed_location_ids IS
  'Ubicaciones en las que el usuario puede operar. Array vacio mantiene compatibilidad con restrict_to_location/default_location_id.';

ALTER TYPE transfer_status ADD VALUE IF NOT EXISTS 'BORRADOR';
ALTER TYPE transfer_status ADD VALUE IF NOT EXISTS 'PENDIENTE_DESPACHO';
