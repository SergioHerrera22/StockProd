// Matriz de permisos por rol. El frontend usa una copia identica para la UX,
// pero SIEMPRE se valida en el backend.

export type Role = 'ADMIN' | 'ENCARGADO' | 'EMPLEADO' | 'TRANSPORTE';

export type Permission =
  | 'products.read'
  | 'products.write'
  | 'products.import'
  | 'products.barcode.write'
  | 'suppliers.manage'
  | 'categories.write'
  | 'stock.read'
  | 'stock.adjust'
  | 'deliveries.read'
  | 'deliveries.write'
  | 'deliveries.void'
  | 'deliveries.confirm'
  | 'deliveries.approve'
  | 'entries.read'
  | 'entries.write'
  | 'entries.confirm'
  | 'entries.void'
  | 'entries.approve'
  | 'transfers.read'
  | 'transfers.write'
  | 'transfers.receive'
  | 'transfers.dispatch'
  | 'transfers.verify'
  | 'transfers.void'
  | 'transfers.approve'
  | 'counts.read'
  | 'counts.write'
  | 'counts.apply'
  | 'counts.void'
  | 'counts.approve'
  | 'movements.read'
  | 'dashboard.read'
  | 'reports.read'
  | 'locations.read'
  | 'locations.manage'
  | 'tracking.read'
  | 'tracking.write'
  | 'tracking.gps'
  | 'users.read'
  | 'users.manage'
  | 'audit.read'
  /** Configuración global (reglas de aprobación, reglas de negocio, umbrales) */
  | 'settings.write'
  | 'approvals.read'
  | 'approvals.approve'
  | 'merchandise_requests.use'
  | 'merchandise_requests.manage'
  | 'alerts.read'
  | 'alerts.manage';

const ENCARGADO: Permission[] = [
  'products.read',
  'stock.read', 'stock.adjust',
  'deliveries.read', 'deliveries.confirm',
  'entries.read', 'entries.write', 'entries.confirm',
  'merchandise_requests.use', 'merchandise_requests.manage',
  'transfers.read', 'transfers.write', 'transfers.dispatch', 'transfers.receive', 'transfers.verify', 'transfers.approve',
  'counts.read', 'counts.write', 'counts.apply',
  'movements.read',
];

const EMPLEADO: Permission[] = [
  'products.read', 'products.barcode.write',
  'stock.read',
  'deliveries.read', 'deliveries.write', 'deliveries.confirm',
  'transfers.read', 'transfers.write',
];

export const PERMISSIONS: Record<Role, Permission[]> = {
  ADMIN: [
    ...ENCARGADO, ...EMPLEADO, 'products.write', 'products.import', 'categories.write', 'suppliers.manage',
    'deliveries.void', 'deliveries.approve', 'entries.void', 'entries.approve',
    'transfers.verify', 'transfers.void', 'transfers.approve', 'counts.void', 'counts.approve',
    'dashboard.read', 'reports.read', 'locations.read', 'locations.manage',
    'tracking.read', 'tracking.write', 'tracking.gps', 'users.manage', 'users.read', 'audit.read',
    'approvals.read', 'approvals.approve', 'alerts.read', 'alerts.manage', 'settings.write',
  ],
  ENCARGADO,
  EMPLEADO,
  // Chofer de transporte: ve sus viajes y opera el GPS (compartir ubicación,
  // salió, parada entregada). NO arma Ni edita viajes (tracking.write).
  TRANSPORTE: ['locations.read', 'tracking.read', 'tracking.gps', 'deliveries.read', 'stock.read'],
};

export function hasPermission(role: Role, permission: Permission, custom?: Permission[] | null): boolean {
  // ADMIN es el único perfil con acceso global incondicional.
  if (role === 'ADMIN') return true;
  // Una lista personalizada es autoritativa; null significa heredar el rol.
  if (custom !== undefined && custom !== null) return custom.includes(permission);
  return PERMISSIONS[role]?.includes(permission) ?? false;
}