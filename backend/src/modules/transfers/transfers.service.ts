import { PoolClient } from 'pg';
import { pool, query, withTx } from '../../db/pool';
import { ApiError } from '../../lib/errors';
import { applyStockChange } from '../../services/stockEngine';
import { nextDocNumber } from '../../services/numbering';
import { writeAudit } from '../../services/audit.service';
import { assertLocationAccess, assertTransferAccess } from '../../lib/locationGuard';
import { AuthUser } from '../../middleware/auth';
import { 
  reserveStockBatch, 
  consumeReservation, 
  releaseAllReservationsForReference 
} from '../../services/reservation.service';
import { evaluateBusinessRules } from '../../services/businessRules.service';
import { createApprovalRequest } from '../../services/approval.service';
import { createAlert } from '../../services/alerts.service';
import { getConfirmationSetting } from '../../services/confirmationSettings.service';

export interface TransferDraftInput {
  originLocationId: number;
  destinationLocationId: number;
  notes?: string | null;
  items: { productId: number; quantity: number }[];
  driverUserId?: number | null;
  driverId?: number | null;
  deliveryAddress?: string | null;
  deliveryLat?: number | null;
  deliveryLng?: number | null;
  dueAt?: string | null;
  deliveryObservations?: string | null;
}

async function validateTransferItems(c: PoolClient, items: TransferDraftInput['items']) {
  if (!items.length) throw ApiError.badRequest('La transferencia debe tener al menos un producto');
  const ids = items.map((i) => i.productId);
  if (new Set(ids).size !== ids.length) throw ApiError.badRequest('No repitas productos: agrupá las cantidades en una sola línea.');
  const r = await c.query<{ id: number; name: string; is_active: boolean }>(
    'SELECT id, name, is_active FROM products WHERE id = ANY($1)', [ids]
  );
  const map = new Map(r.rows.map((p) => [p.id, p]));
  for (const it of items) {
    if (!Number.isFinite(it.quantity) || it.quantity <= 0) {
      throw ApiError.badRequest('Todas las cantidades deben ser mayores a cero');
    }
    const p = map.get(it.productId);
    if (!p) throw ApiError.badRequest(`Producto inexistente (id ${it.productId})`);
    if (!p.is_active) throw ApiError.badRequest(`El producto "${p.name}" esta inactivo`);
  }
}

/**
 * Crea una solicitud de transferencia sin modificar stock. El depósito de origen
 * descuenta existencias únicamente cuando registra el despacho físico.
 * Ahora con: evaluación de reglas, solicitud de aprobación si corresponde, segregación de funciones.
 */
export async function createTransferInTransaction(c: PoolClient, user: AuthUser, ip: string | undefined, input: TransferDraftInput) {
  assertTransferAccess(user, input.originLocationId, input.destinationLocationId);
  if (input.originLocationId === input.destinationLocationId) {
    throw ApiError.badRequest('El origen y el destino deben ser distintos');
  }
  await validateTransferItems(c, input.items);
  const locs = await c.query<{ id: number; name: string; is_active: boolean }>(
    'SELECT id, name, is_active FROM locations WHERE id = ANY($1)',
    [[input.originLocationId, input.destinationLocationId]]
  );
  if (locs.rows.length !== 2 || locs.rows.some((l) => !l.is_active)) {
    throw ApiError.badRequest('Ubicación de origen o destino inválida');
  }

  const qtySum = input.items.reduce((sum, item) => sum + item.quantity, 0);
  const context = { qty_sum: qtySum, location_id: input.originLocationId, user_role: user.role };
  const rules = await evaluateBusinessRules('TRANSFER', 'BEFORE_CREATE', context);
  const requiresApproval = rules.some((rule) => rule.action.require_approval);
  const status: 'BORRADOR' | 'PENDIENTE_DESPACHO' = requiresApproval ? 'BORRADOR' : 'PENDIENTE_DESPACHO';

  const number = await nextDocNumber(c, 'transfer');
  const driverUserId = input.driverUserId ?? input.driverId ?? null;
  const inserted = await c.query<{ id: number }>(
    `INSERT INTO transfers (number, origin_location_id, destination_location_id, notes, created_by, status,
                            driver_user_id, driver_assigned_at, delivery_address, delivery_lat, delivery_lng, due_at, delivery_observations)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [
      number, input.originLocationId, input.destinationLocationId, input.notes?.trim() || null,
      user.id, status, driverUserId, driverUserId ? new Date() : null,
      input.deliveryAddress?.trim() || null, input.deliveryLat ?? null, input.deliveryLng ?? null,
      input.dueAt ? new Date(input.dueAt) : null, input.deliveryObservations?.trim() || null,
    ]
  );
  const transferId = inserted.rows[0].id;

  await c.query(
    `INSERT INTO transfer_items (transfer_id, product_id, quantity_sent)
     SELECT $1, p, q FROM unnest($2::int[], $3::numeric[]) AS t(p, q)`,
    [transferId, input.items.map((item) => item.productId), input.items.map((item) => item.quantity)]
  );

  if (requiresApproval) {
    const rule = rules.find((item) => item.action.require_approval)!;
    await createApprovalRequest({
      ruleId: rule.ruleId,
      entityType: 'TRANSFER',
      entityId: transferId,
      entityNumber: number,
      requestedBy: user.id,
      context: {
        ...context,
        items: input.items,
        origin: locs.rows.find((location) => location.id === input.originLocationId)?.name,
        destination: locs.rows.find((location) => location.id === input.destinationLocationId)?.name,
      },
    }, c);
  }

  await writeAudit(c, {
    userId: user.id,
    action: requiresApproval ? 'TRANSFER_CREATE_PENDING_APPROVAL' : 'TRANSFER_CREATE_PENDING_DISPATCH',
    entity: 'transfer',
    entityId: transferId,
    details: {
      number,
      origin: input.originLocationId,
      destination: input.destinationLocationId,
      requiresApproval,
      stockChanged: false,
    },
    ip,
  });
  return { id: transferId, number, status, requiresApproval };
}

export async function createTransfer(user: AuthUser, ip: string | undefined, input: TransferDraftInput) {
  return withTx((c) => createTransferInTransaction(c, user, ip, input));
}

/**
 * Aprobar solicitud: no modifica stock; deja la transferencia pendiente de despacho físico.
 */
export async function approveTransfer(user: AuthUser, ip: string | undefined, id: number) {
  return withTx(async (c) => {
    const result = await c.query<{
      id: number; number: string; status: string; origin_location_id: number;
      destination_location_id: number; created_by: number;
    }>(
      'SELECT id, number, status, origin_location_id, destination_location_id, created_by FROM transfers WHERE id = $1 FOR UPDATE',
      [id]
    );
    const transfer = result.rows[0];
    if (!transfer) throw ApiError.notFound('Transferencia no encontrada');
    if (transfer.status !== 'BORRADOR') throw ApiError.conflict('Solo se pueden aprobar transferencias pendientes de aprobación');
    assertTransferAccess(user, transfer.origin_location_id, transfer.destination_location_id);

    if (transfer.created_by === user.id) {
      throw ApiError.forbidden('La aprobación debe realizarla una persona distinta de quien creó la transferencia.');
    }

    const items = await c.query<{ product_id: number; quantity: string }>(
      'SELECT product_id, quantity_sent AS quantity FROM transfer_items WHERE transfer_id = $1',
      [id]
    );
    const qtySum = items.rows.reduce((sum, item) => sum + Number(item.quantity), 0);
    const rules = await evaluateBusinessRules('TRANSFER', 'BEFORE_CONFIRM', {
      qty_sum: qtySum, location_id: transfer.origin_location_id, user_role: user.role,
    });
    if (rules.some((rule) => rule.action.require_approval) && !['ENCARGADO', 'ADMIN'].includes(user.role)) {
      throw ApiError.forbidden('Esta transferencia requiere aprobación de un encargado o administrador.');
    }

    // Aprobar NO modifica stock. El depósito debe despacharla en una acción separada.
    await c.query(
      "UPDATE transfers SET status = 'PENDIENTE_DESPACHO' WHERE id = $1",
      [id]
    );
    const resolved = await c.query<{ id: number }>(
      `UPDATE approval_requests SET status = 'APROBADO', resolved_by = $1, resolved_at = now()
       WHERE entity_type = 'TRANSFER' AND entity_id = $2 AND status = 'PENDIENTE'
       RETURNING id`,
      [user.id, id]
    );
    for (const approval of resolved.rows) {
      await c.query(
        `INSERT INTO approval_history (approval_request_id, action, performed_by, previous_status, new_status, notes)
         VALUES ($1, 'APPROVED', $2, 'PENDIENTE', 'APROBADO', 'Aprobada; pendiente de despacho físico')`,
        [approval.id, user.id]
      );
    }
    await writeAudit(c, {
      userId: user.id, action: 'TRANSFER_APPROVE', entity: 'transfer', entityId: id,
      details: { number: transfer.number, approvedBy: user.id, stockChanged: false }, ip,
    });
    return { ok: true, status: 'PENDIENTE_DESPACHO' };
  });
}

/** Despacho físico: solo el depósito de origen puede preparar y descontar stock. */
export async function dispatchTransfer(user: AuthUser, ip: string | undefined, id: number) {
  return withTx(async (c) => {
    const result = await c.query<{
      id: number; number: string; status: string; origin_location_id: number; created_by: number;
    }>(
      'SELECT id, number, status, origin_location_id, created_by FROM transfers WHERE id = $1 FOR UPDATE',
      [id]
    );
    const transfer = result.rows[0];
    if (!transfer) throw ApiError.notFound('Transferencia no encontrada');
    if (transfer.status !== 'PENDIENTE_DESPACHO') {
      throw ApiError.conflict('La transferencia no está pendiente de despacho.');
    }
    assertLocationAccess(user, transfer.origin_location_id);
    if (transfer.created_by === user.id) {
      throw ApiError.forbidden('El despacho debe realizarlo un encargado distinto de quien creó la solicitud.');
    }

    const items = await c.query<{ product_id: number; quantity: string }>(
      'SELECT product_id, quantity_sent AS quantity FROM transfer_items WHERE transfer_id = $1 ORDER BY product_id',
      [id]
    );
    if (!items.rows.length) throw ApiError.conflict('La transferencia no tiene productos para despachar.');

    const reservations = await reserveStockBatch(c, items.rows.map((item) => ({
      referenceType: 'TRANSFER' as const,
      referenceId: id,
      productId: item.product_id,
      sourceLocationId: transfer.origin_location_id,
      quantity: Number(item.quantity),
      reservedBy: user.id,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    })));

    for (let index = 0; index < items.rows.length; index++) {
      const item = items.rows[index];
      const consumed = await consumeReservation(c, {
        reservationId: reservations[index].reservationId,
        quantity: Number(item.quantity),
        consumedBy: user.id,
        movementType: 'TRANS_SALIDA',
        reason: `Despacho de transferencia ${transfer.number}`,
      });
      if (!consumed.success) {
        throw ApiError.conflict(`No se pudo despachar ${transfer.number}: ${consumed.message}`);
      }
    }

    await c.query(
      "UPDATE transfers SET status = 'EN_TRANSITO', dispatched_by = $1, dispatched_at = now() WHERE id = $2",
      [user.id, id]
    );
    await writeAudit(c, {
      userId: user.id, action: 'TRANSFER_DISPATCH', entity: 'transfer', entityId: id,
      details: { number: transfer.number, dispatchedBy: user.id, stockChanged: true }, ip,
    });
    return { ok: true, status: 'EN_TRANSITO' };
  });
}

/**
 * Rechazar transferencia en borrador
 */
export async function rejectTransfer(user: AuthUser, ip: string | undefined, id: number, reason: string) {
  return withTx(async (c) => {
    const t = await c.query<{ id: number; number: string; status: string; origin_location_id: number; destination_location_id: number; created_by: number }>(
      'SELECT id, number, status, origin_location_id, destination_location_id, created_by FROM transfers WHERE id = $1 FOR UPDATE', [id]
    );
    if (!t.rows[0]) throw ApiError.notFound('Transferencia no encontrada');
    assertTransferAccess(user, t.rows[0].origin_location_id, t.rows[0].destination_location_id);
    if (t.rows[0].created_by === user.id) throw ApiError.forbidden('No podés rechazar una solicitud que vos mismo creaste.');
    if (!['ENCARGADO', 'ADMIN'].includes(user.role)) throw ApiError.forbidden('Solo un encargado o administrador puede rechazar una transferencia.');
    if (t.rows[0].status !== 'BORRADOR') throw ApiError.conflict('Solo se pueden rechazar transferencias en borrador');

    await c.query(`UPDATE transfers SET status = 'ANULADO', voided_by = $1, voided_at = now(), void_reason = $2 WHERE id = $3`, [user.id, `Rechazada: ${reason}`, id]);
    const rejected = await c.query<{ id: number }>(
      `UPDATE approval_requests SET status = 'RECHAZADO', resolved_by = $1, resolved_at = now(), resolution_notes = $2
       WHERE entity_type = 'TRANSFER' AND entity_id = $3 AND status = 'PENDIENTE' RETURNING id`,
      [user.id, reason, id]
    );
    for (const approval of rejected.rows) {
      await c.query(
        `INSERT INTO approval_history (approval_request_id, action, performed_by, previous_status, new_status, notes)
         VALUES ($1, 'REJECTED', $2, 'PENDIENTE', 'RECHAZADO', $3)`,
        [approval.id, user.id, reason]
      );
    }
    await writeAudit(c, { userId: user.id, action: 'TRANSFER_REJECT', entity: 'transfer', entityId: id, details: { reason }, ip });
    return { ok: true };
  });
}

export async function receiveTransfer(
  user: AuthUser, ip: string | undefined, id: number,
  items: { itemId: number; quantityReceived: number }[]
) {
  return withTx(async (c) => {
    const t = await c.query<{ id: number; number: string; status: string; destination_location_id: number; origin_location_id: number; created_by: number; dispatched_by: number | null }>(
      'SELECT id, number, status, destination_location_id, origin_location_id, created_by, dispatched_by FROM transfers WHERE id = $1 FOR UPDATE',
      [id]
    );
    const transfer = t.rows[0];
    if (!transfer) throw ApiError.notFound('Transferencia no encontrada');
    assertLocationAccess(user, transfer.destination_location_id);
    if (!['EN_TRANSITO', 'RECIBIDO_CON_DIF'].includes(transfer.status)) {
      throw ApiError.conflict(`La transferencia ${transfer.number} no admite nuevas recepciones (estado: ${transfer.status})`);
    }

    // Invariante de base de datos: el receptor nunca puede ser el despachante.
    // También separamos creador y receptor para conservar trazabilidad del circuito.
    if (transfer.dispatched_by === user.id) {
      throw ApiError.forbidden('La recepción debe confirmarla una persona distinta de quien despachó la transferencia.');
    }
    if (transfer.created_by === user.id) {
      throw ApiError.forbidden('La recepción debe confirmarla una persona distinta de quien creó la solicitud.');
    }

    const dbItems = await c.query<{
      id: number; product_id: number; quantity_sent: string; quantity_received: string | null
    }>(
      'SELECT id, product_id, quantity_sent, quantity_received FROM transfer_items WHERE transfer_id = $1 ORDER BY product_id, id',
      [id]
    );
    const byId = new Map(dbItems.rows.map((item) => [item.id, item]));

    // quantityReceived representa SOLO las unidades de esta recepción.
    // La acumulación se realiza contra lo ya registrado, nunca se sobrescribe.
    const receivedThisCall = new Map<number, number>();
    for (const item of items) {
      const dbItem = byId.get(item.itemId);
      if (!dbItem) throw ApiError.badRequest('Item de transferencia invalido');
      if (!Number.isFinite(item.quantityReceived) || item.quantityReceived < 0) {
        throw ApiError.badRequest('Cantidades recibidas invalidas');
      }
      if (Math.abs(item.quantityReceived * 1000 - Math.round(item.quantityReceived * 1000)) > 1e-7) {
        throw ApiError.badRequest('Las cantidades recibidas admiten hasta 3 decimales');
      }
      receivedThisCall.set(item.itemId, (receivedThisCall.get(item.itemId) ?? 0) + item.quantityReceived);
    }

    const deltas = [...receivedThisCall.entries()]
      .filter(([, quantity]) => quantity > 0)
      .map(([itemId, quantity]) => ({ itemId, quantity }));
    if (!deltas.length) {
      throw ApiError.badRequest('Debes indicar cantidades recibidas mayores a cero');
    }

    for (const delta of deltas) {
      const dbItem = byId.get(delta.itemId)!;
      const alreadyReceived = Number(dbItem.quantity_received ?? 0);
      const remaining = Number(dbItem.quantity_sent) - alreadyReceived;
      if (delta.quantity - remaining > 0.0005) {
        throw ApiError.conflict(
          `La cantidad recibida supera el pendiente del producto (enviado: ${dbItem.quantity_sent}, recibido: ${alreadyReceived}, pendiente: ${Math.max(0, remaining)})`
        );
      }
    }

    // El lock FOR UPDATE de la transferencia serializa las recepciones.
    // Bloqueamos stock en orden estable y aplicamos únicamente el delta nuevo.
    const sortedDeltas = [...deltas].sort((a, b) =>
      byId.get(a.itemId)!.product_id - byId.get(b.itemId)!.product_id
    );
    for (const delta of sortedDeltas) {
      const dbItem = byId.get(delta.itemId)!;
      await applyStockChange(c, {
        productId: dbItem.product_id,
        locationId: transfer.destination_location_id,
        delta: delta.quantity,
        type: 'TRANS_ENTRADA',
        referenceType: 'TRANSFER',
        referenceId: transfer.id,
        referenceNumber: transfer.number,
        userId: user.id,
        reason: `Recepcion parcial de transferencia ${transfer.number}`,
      });
    }

    // Sumar cantidades por línea; no tocar las líneas omitidas del request.
    await c.query(
      `UPDATE transfer_items ti
       SET quantity_received = COALESCE(ti.quantity_received, 0) + v.qty
       FROM unnest($2::int[], $3::numeric[]) AS v(iid, qty)
       WHERE ti.id = v.iid AND ti.transfer_id = $1`,
      [id, deltas.map((item) => item.itemId), deltas.map((item) => item.quantity)]
    );

    const allComplete = dbItems.rows.every((dbItem) => {
      const previous = Number(dbItem.quantity_received ?? 0);
      const additional = receivedThisCall.get(dbItem.id) ?? 0;
      return previous + additional >= Number(dbItem.quantity_sent) - 0.0005;
    });
    const status = allComplete ? 'RECIBIDO' : 'RECIBIDO_CON_DIF';
    await c.query(
      `UPDATE transfers SET status = $1, received_by = $2, received_at = now() WHERE id = $3`,
      [status, user.id, id]
    );

    await writeAudit(c, {
      userId: user.id, action: 'TRANSFER_RECEIVE', entity: 'transfer', entityId: id,
      details: {
        status,
        receivedThisCall: deltas,
        cumulativeReceived: dbItems.rows.map((dbItem) => ({
          itemId: dbItem.id,
          quantity: Number(dbItem.quantity_received ?? 0) + (receivedThisCall.get(dbItem.id) ?? 0),
          quantitySent: Number(dbItem.quantity_sent),
        })),
        receivedBy: user.id,
      },
      ip,
    });
    return { ok: true, status, receivedItems: deltas };
  });
}

/**
 * Verificar recepción (segunda persona) - opcional, para transferencias críticas
 */
export async function verifyTransferReceipt(user: AuthUser, ip: string | undefined, id: number) {
  return withTx(async (c) => {
    const t = await c.query<{ id: number; number: string; status: string; received_by: number; destination_location_id: number }>(
      'SELECT id, number, status, received_by, destination_location_id FROM transfers WHERE id = $1 FOR UPDATE', [id]
    );
    if (!t.rows[0]) throw ApiError.notFound('Transferencia no encontrada');
    assertLocationAccess(user, t.rows[0].destination_location_id);
    if (!['RECIBIDO', 'RECIBIDO_CON_DIF'].includes(t.rows[0].status)) {
      throw ApiError.conflict('Solo se pueden verificar transferencias recibidas');
    }
    const cfgVer = await getConfirmationSetting(c, 'TRANSFER', 'VERIFY');
    if (cfgVer?.enabled && cfgVer.require_different_user && !cfgVer.allow_same_user) {
      if (t.rows[0].received_by === user.id) {
        throw ApiError.forbidden('No puedes verificar una recepción que tú mismo hiciste (segregación de funciones)');
      }
    }

    await c.query(
      `UPDATE transfers SET verified_by = $1, verified_at = now() WHERE id = $2`,
      [user.id, id]
    );

    await writeAudit(c, { userId: user.id, action: 'TRANSFER_VERIFY', entity: 'transfer', entityId: id, details: { verifiedBy: user.id }, ip });
    return { ok: true };
  });
}

/** Anula una transferencia en transito y devuelve el stock al origen. Libera reservas.
 *  Requiere DOBLE AUTORIZACIÓN: voided_by != void_approved_by (rol >= ENCARGADO)
 */
export async function voidTransfer(user: AuthUser, ip: string | undefined, id: number, reason: string, voidApprovedBy?: number) {
  return withTx(async (c) => {
    const t = await c.query<{ status: string; number: string; origin_location_id: number; destination_location_id: number; void_approved_by: number | null }>(
      'SELECT status, number, origin_location_id, destination_location_id, void_approved_by FROM transfers WHERE id = $1 FOR UPDATE', [id]
    );
    const transfer = t.rows[0];
    if (!transfer) throw ApiError.notFound('Transferencia no encontrada');
    assertLocationAccess(user, transfer.origin_location_id);

    // Si ya estaba recibida, requiere doble autorización. 'CONFIRMADO' no es un
    // estado de transferencia (estados: BORRADOR/EN_TRANSITO/RECIBIDO/
    // RECIBIDO_CON_DIF/ANULADO) y figuraba en la lista por error.
    const requiresDualAuth = ['RECIBIDO', 'RECIBIDO_CON_DIF'].includes(transfer.status);
    if (requiresDualAuth) {
      if (!voidApprovedBy) throw ApiError.badRequest('Anulación de transferencia procesada requiere segundo autorizador (voidApprovedBy)');
      if (voidApprovedBy === user.id) throw ApiError.forbidden('El segundo autorizador debe ser distinto del solicitante');
      // Verificar rol del aprobador
      const approver = await c.query('SELECT role_code FROM users WHERE id = $1', [voidApprovedBy]);
      if (!approver.rows[0] || !['ENCARGADO', 'ADMIN'].includes(approver.rows[0].role_code)) {
        throw ApiError.forbidden('El segundo autorizador debe tener rol ENCARGADO o ADMIN');
      }
    }

    if (transfer.status === 'ANULADO') throw ApiError.conflict('La transferencia ya esta anulada');

    // Evaluar reglas de anulación
    const rules = await evaluateBusinessRules('VOID', 'VOID', { entity_id: id, user_role: user.role });
    const requiresApproval = rules.some(r => r.action.require_approval);
    if (requiresApproval && !voidApprovedBy) {
      throw ApiError.badRequest('Esta anulación requiere aprobación según reglas de negocio');
    }

    // Liberar reservas de la transferencia
    await releaseAllReservationsForReference(c, 'TRANSFER', id, user.id, `Anulación: ${reason}`);

    // Anular una transferencia RECIBIDA debe revertir TODO el movimiento:
    // lo no recibido vuelve a origin, y lo ya recibido sale de destino y
    // vuelve a origin (antes el stock recibido quedaba en destino amparado
    // por un documento ANULADO, sin rastro).
    if (['EN_TRANSITO', 'RECIBIDO', 'RECIBIDO_CON_DIF'].includes(transfer.status)) {
      const items = await c.query<{ product_id: number; quantity_sent: string; quantity_received: string | null }>(
        'SELECT product_id, quantity_sent, quantity_received FROM transfer_items WHERE transfer_id = $1', [id]
      );
      for (const it of items.rows) {
        const sent = Number(it.quantity_sent);
        const received = it.quantity_received ? Number(it.quantity_received) : 0;
        if (received > 0) {
          // Revertir lo ya recibido en destino
          await applyStockChange(c, {
            productId: it.product_id, locationId: transfer.destination_location_id,
            delta: -received,
            type: 'TRANS_SALIDA', referenceType: 'TRANSFER', referenceId: id,
            referenceNumber: transfer.number, userId: user.id,
            reason: `Anulacion de transferencia ${transfer.number}: retiro de lo recibido`,
          });
        }
        if (sent > 0) {
          // Recuperar el total enviado en origen
          await applyStockChange(c, {
            productId: it.product_id, locationId: transfer.origin_location_id,
            delta: sent,
            type: 'TRANS_ENTRADA', referenceType: 'TRANSFER', referenceId: id,
            referenceNumber: transfer.number, userId: user.id,
            reason: `Anulacion de transferencia ${transfer.number}: ${reason}`,
          });
        }
      }
    }

    await c.query(
      `UPDATE transfers SET status = 'ANULADO', voided_by = $1, voided_at = now(), void_reason = $2, void_approved_by = $3 WHERE id = $4`,
      [user.id, reason, voidApprovedBy ?? null, id]
    );

    // Resolver solicitudes de aprobacion pendientes del documento anulado
    await c.query(
      `UPDATE approval_requests SET status = 'RECHAZADO', resolved_by = $1, resolved_at = now() WHERE entity_type = 'TRANSFER' AND entity_id = $2 AND status = 'PENDIENTE'`,
      [user.id, id]
    );

    await writeAudit(c, {
      userId: user.id, action: 'TRANSFER_VOID', entity: 'transfer', entityId: id,
      details: { reason, voidApprovedBy, requiresDualAuth }, ip,
    });

    // Alerta si anulación inusual
    if (requiresDualAuth) {
      await createAlert({
        code: 'TRANSFER_VOID_DUAL_AUTH',
        severity: 'WARNING',
        entityType: 'TRANSFER',
        entityId: id,
        title: `Transferencia anulada con doble autorización: ${transfer.number}`,
        message: `Anulada por ${user.fullName}, autorizada por usuario ${voidApprovedBy}. Motivo: ${reason}`,
        data: { transferId: id, voidedBy: user.id, voidApprovedBy, reason },
        targetRoles: ['ADMIN'],
      });
    }

    return { ok: true };
  });
}

export async function getTransfer(id: number, user: AuthUser) {
  // Lectura pura: sin transaccion (antes withTx = BEGIN/COMMIT de regalo)
  const c = await pool.connect();
  try {
    const head = await c.query(
      `SELECT t.*, lo.name AS origin_name, ld.name AS destination_name,
              cu.full_name AS created_by_name, ru.full_name AS received_by_name,
              du.full_name AS dispatched_by_name, vu.full_name AS verified_by_name,
              vau.full_name AS void_approved_by_name,
              drv.full_name AS driver_name
       FROM transfers t
       JOIN locations lo ON lo.id = t.origin_location_id
       JOIN locations ld ON ld.id = t.destination_location_id
       JOIN users cu ON cu.id = t.created_by
       LEFT JOIN users ru ON ru.id = t.received_by
       LEFT JOIN users du ON du.id = t.dispatched_by
       LEFT JOIN users vu ON vu.id = t.verified_by
       LEFT JOIN users vau ON vau.id = t.void_approved_by
       LEFT JOIN users drv ON drv.id = t.driver_user_id
       WHERE t.id = $1`, [id]
    );
    if (!head.rows[0]) return null;
    assertTransferAccess(user, Number(head.rows[0].origin_location_id), Number(head.rows[0].destination_location_id));
    const items = await c.query(
      `SELECT ti.id, ti.product_id, ti.quantity_sent, ti.quantity_received,
              p.code, p.name, p.unit
       FROM transfer_items ti JOIN products p ON p.id = ti.product_id
       WHERE ti.transfer_id = $1 ORDER BY ti.id`, [id]
    );
    return { ...head.rows[0], items: items.rows };
  } finally {
    c.release();
  }
}

export async function listTransfers(opts: { status?: string; locationId?: number; locationIds?: number[]; page: number; pageSize: number; offset: number }) {
  const params: unknown[] = [];
  const where: string[] = [];
  if (opts.status) { params.push(opts.status); where.push(`t.status = $${params.length}`); }
  if (opts.locationId) { params.push(opts.locationId); where.push(`(t.origin_location_id = ${params.length} OR t.destination_location_id = ${params.length})`); }
  if (opts.locationIds?.length) { params.push(opts.locationIds); where.push(`(t.origin_location_id = ANY(${params.length}::int[]) OR t.destination_location_id = ANY(${params.length}::int[]))`); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  // Un solo round-trip: el total viene en cada fila con COUNT(*) OVER()
  const rows = await query<{ total?: string }>(
    `SELECT t.id, t.number, t.status, t.origin_location_id, t.destination_location_id,
            lo.name AS origin_name, ld.name AS destination_name,
            t.created_at, t.dispatched_at, t.received_at, t.verified_at,
            t.driver_user_id, t.driver_assigned_at, t.delivery_address, t.delivered_at, t.delivery_started_at, t.due_at,
            drv.full_name AS driver_name,
            cu.full_name AS created_by_name,
            (SELECT COUNT(*) FROM transfer_items WHERE transfer_id = t.id) AS line_count,
            COUNT(*) OVER() AS total
     FROM transfers t
     JOIN locations lo ON lo.id = t.origin_location_id
     JOIN locations ld ON ld.id = t.destination_location_id
     JOIN users cu ON cu.id = t.created_by
     LEFT JOIN users drv ON drv.id = t.driver_user_id
     ${whereSql} ORDER BY t.created_at DESC
     LIMIT ${opts.pageSize} OFFSET ${opts.offset}`,
    params
  );
  const total = rows.rows.length > 0 && rows.rows[0].total != null ? Number(rows.rows[0].total) : 0;
  return { transfers: rows.rows.map(({ total: _t, ...rest }) => rest), total };
}