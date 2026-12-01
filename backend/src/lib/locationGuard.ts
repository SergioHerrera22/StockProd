import { ApiError } from '../lib/errors';
import type { AuthUser } from '../middleware/auth';

/** Resuelve el alcance explícito; si no hay lista, conserva compatibilidad legacy. */
function allowedLocations(user: AuthUser): number[] | null {
  if (user.role === 'ADMIN') return null;
  if (user.allowedLocationIds?.length) return user.allowedLocationIds.map(Number);
  if (!user.restrictToLocation) return null;
  if (!user.locationId) {
    throw ApiError.forbidden('Tu usuario está restringido pero no tiene ubicación habitual. Avisá al administrador.');
  }
  return [Number(user.locationId)];
}

export function assertLocationAccess(user: AuthUser, locationId: number): void {
  const allowed = allowedLocations(user);
  if (allowed && !allowed.includes(Number(locationId))) {
    throw ApiError.forbidden('No tenés autorización para operar en esta ubicación.');
  }
}

/** Transferencias: basta con tener alcance sobre el depósito que se opera.
 * La recepción se valida contra destino y el despacho contra origen.
 */
export function assertTransferAccess(user: AuthUser, originLocationId: number, destinationLocationId: number): void {
  const allowed = allowedLocations(user);
  if (allowed && !allowed.includes(Number(originLocationId)) && !allowed.includes(Number(destinationLocationId))) {
    throw ApiError.forbidden('La transferencia no involucra ninguna de tus ubicaciones autorizadas.');
  }
}

export function assertTransferOriginAccess(user: AuthUser, originLocationId: number): void {
  assertLocationAccess(user, originLocationId);
}

export function assertTransferDestinationAccess(user: AuthUser, destinationLocationId: number): void {
  assertLocationAccess(user, destinationLocationId);
}
