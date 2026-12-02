import { PoolClient } from 'pg';
import { withTx, query } from '../../db/pool';
import { ApiError } from '../../lib/errors';
import { writeAudit } from '../../services/audit.service';
import { AuthUser } from '../../middleware/auth';
import { hasPermission } from '../../lib/permissions';
import { logger } from '../../lib/logger';
import { createAlert } from '../../services/alerts.service';

type RequestItem = { productId: number; quantity: number };
async function assertWarehouseManager(user: AuthUser, c?: PoolClient) { if(user.role==='ADMIN') return; if(!hasPermission(user.role,'merchandise_requests.manage',user.permissions)) throw ApiError.forbidden(); const rows=c ? await c.query("SELECT id FROM locations WHERE type='DEPOSITO' AND is_active=true") : await query("SELECT id FROM locations WHERE type='DEPOSITO' AND is_active=true"); if(rows.rows.length!==1 || Number(user.locationId)!==Number(rows.rows[0].id)) throw ApiError.forbidden('Solo el encargado del Depósito Central puede gestionar todos los pedidos.'); }
async function centralWarehouseId(c: PoolClient): Promise<number> {
  const r = await c.query<{id:number}>("SELECT id FROM locations WHERE type='DEPOSITO' AND is_active=true ORDER BY id");
  if (r.rows.length !== 1) throw ApiError.conflict('Debe existir exactamente un Depósito Central activo para gestionar pedidos.');
  return r.rows[0].id;
}
export async function listMerchandiseRequests(user: AuthUser, filters: { status?: string; search?: string; branch?: string; page?: number; pageSize?: number } = {}) {
  const params: unknown[] = [];
  const conditions: string[] = [];
  if (hasPermission(user.role,'merchandise_requests.manage',user.permissions)) await assertWarehouseManager(user);
  const manager = hasPermission(user.role,'merchandise_requests.manage',user.permissions);
  if (!manager) { params.push(user.locationId); conditions.push(`r.destination_location_id=$${params.length}`); }
  if (filters.status) { params.push(filters.status); conditions.push(`r.status=$${params.length}`); }
  if (filters.branch?.trim() && manager) { params.push(`%${filters.branch.trim()}%`); conditions.push(`dst.name ILIKE $${params.length}`); }
  if (filters.search?.trim()) {
    params.push(`%${filters.search.trim()}%`);
    conditions.push(`(r.number ILIKE $${params.length} OR u.full_name ILIKE $${params.length} OR u.username ILIKE $${params.length})`);
  }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const count = await query(`SELECT count(*)::int total FROM merchandise_requests r JOIN locations dst ON dst.id=r.destination_location_id JOIN users u ON u.id=r.created_by ${where}`, params);
  const pageSize = Math.min(100, Math.max(1, Number(filters.pageSize) || 25));
  const total = Number(count.rows[0]?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(filters.page) || 1));
  const offset = (page - 1) * pageSize;
  const listParams = [...params, pageSize, offset];
  const limitPlaceholder = params.length + 1;
  const offsetPlaceholder = params.length + 2;
  const result = await query(
    `SELECT r.id,r.number,r.status,r.notes,r.created_at,r.destination_location_id,
      dst.name destination_name,u.full_name created_by_name,u.username,
      (SELECT count(*)::int FROM merchandise_request_items i WHERE i.request_id=r.id) item_count
     FROM merchandise_requests r
     JOIN locations dst ON dst.id=r.destination_location_id
     JOIN users u ON u.id=r.created_by
     ${where} ORDER BY r.created_at DESC,r.id DESC LIMIT $ ${limitPlaceholder} OFFSET $ ${offsetPlaceholder}`.replace(/\$\s+/g, '
  return { requests: result.rows, pagination: { page, pageSize, total, totalPages } };
}
export async function getMerchandiseRequest(user: AuthUser, id: number) {
  return withTx(async c => {
    const r=await c.query(`SELECT r.*, src.name origin_name,dst.name destination_name,u.full_name created_by_name,
      hu.full_name warehouse_observation_by_name
      FROM merchandise_requests r JOIN locations src ON src.id=r.origin_location_id
      JOIN locations dst ON dst.id=r.destination_location_id JOIN users u ON u.id=r.created_by
      LEFT JOIN users hu ON hu.id=r.warehouse_observation_by
      WHERE r.id=$1`,[id]);
    const row=r.rows[0]; if(!row) throw ApiError.notFound('Pedido no encontrado');
    const manager=hasPermission(user.role,'merchandise_requests.manage',user.permissions);
    if(manager) await assertWarehouseManager(user,c);
    if(!manager && Number(row.destination_location_id)!==Number(user.locationId)) throw ApiError.forbidden();
    const items=await c.query(`SELECT i.*,p.code,p.barcode,p.name,p.unit,
      COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0)::text AS quantity_prepared,
      (i.quantity_requested-COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0))::text AS quantity_to_prepare
      FROM merchandise_request_items i JOIN products p ON p.id=i.product_id
      WHERE i.request_id=$1 ORDER BY p.name`,[id]);
    const preparations=await c.query(`SELECT pr.id,pr.prepared_at,u.full_name AS prepared_by_name,
      COALESCE(json_agg(json_build_object('product_name',p.name,'code',p.code,'quantity_prepared',pi.quantity_prepared,'quantity_missing',pi.quantity_missing) ORDER BY p.name)
      FILTER (WHERE pi.id IS NOT NULL),'[]'::json) AS items
      FROM merchandise_request_preparations pr JOIN users u ON u.id=pr.prepared_by
      LEFT JOIN merchandise_request_preparation_items pi ON pi.preparation_id=pr.id
      LEFT JOIN merchandise_request_items ri ON ri.id=pi.request_item_id
      LEFT JOIN products p ON p.id=ri.product_id
      WHERE pr.request_id=$1 GROUP BY pr.id,u.full_name ORDER BY pr.prepared_at DESC`,[id]);
    return { ...row, items:items.rows, preparations:preparations.rows };
  });
}
export async function createMerchandiseRequest(user: AuthUser, items: RequestItem[], notes?: string, ip?:string) {
  if(!user.locationId) throw ApiError.forbidden('Tu usuario no tiene una sucursal asignada.');
  if(user.role==='TRANSPORTE') throw ApiError.forbidden();
  const merged=new Map<number,number>();
  for(const it of items){
    const scaled=it.quantity*1000;
    if(!Number.isInteger(it.productId)||it.productId<=0||!Number.isFinite(it.quantity)||it.quantity<=0||it.quantity>99999999999.999||Math.abs(scaled-Math.round(scaled))>1e-7)
      throw ApiError.badRequest('Cada producto debe tener una cantidad mayor a cero y con un máximo de 3 decimales.');
    const total=(merged.get(it.productId)||0)+it.quantity;
    if(!Number.isFinite(total)||Math.abs(total*1000-Math.round(total*1000))>1e-7)
      throw ApiError.badRequest('La cantidad acumulada supera la precisión permitida.');
    merged.set(it.productId,total);
  }
  if(merged.size<2) throw ApiError.badRequest('El pedido debe incluir al menos 2 artículos diferentes. Agregá otro producto.');
  const totalUnits=[...merged.values()].reduce((total,quantity)=>total+quantity,0);
  if(totalUnits<3) throw ApiError.badRequest('El pedido debe sumar al menos 3 unidades en total.');
  return withTx(async c=>{
    const origin=await centralWarehouseId(c);
    if(origin===user.locationId) throw ApiError.badRequest('El pedido debe realizarse desde una sucursal.');
    const loc=await c.query("SELECT id FROM locations WHERE id=$1 AND type='SUCURSAL' AND is_active=true",[user.locationId]);
    if(!loc.rows[0]) throw ApiError.forbidden('Tu usuario debe tener una sucursal activa asignada.');
    const ids=[...merged.keys()];
    const products=await c.query("SELECT id,name,is_active FROM products WHERE id=ANY($1::int[])",[ids]);
    if(products.rows.length!==ids.length||products.rows.some(p=>!p.is_active)) throw ApiError.badRequest('Hay productos inexistentes o inactivos en el pedido.');
    const ins=await c.query(`INSERT INTO merchandise_requests(number,origin_location_id,destination_location_id,created_by,notes)
      VALUES ('PENDIENTE',$1,$2,$3,$4) RETURNING id`,[origin,user.locationId,user.id,notes?.trim()||null]);
    const id=ins.rows[0].id, number='PED-'+String(id).padStart(7,'0');
    await c.query('UPDATE merchandise_requests SET number=$1 WHERE id=$2',[number,id]);
    await c.query(`INSERT INTO merchandise_request_items(request_id,product_id,quantity_requested)
      SELECT $1,p,q FROM unnest($2::int[],$3::numeric[]) AS x(p,q)`,[id,ids,[...merged.values()]]);
    await createAlert({
      code: 'NEW_MERCHANDISE_REQUEST',
      severity: 'INFO',
      entityType: 'MERCHANDISE_REQUEST',
      entityId: id,
      title: 'Nuevo pedido de mercadería',
      message: `Nuevo pedido ${number} creado desde ${user.locationId}. ${ids.length} productos.`,
      data: { requestId: id, number, itemsCount: ids.length, origin: user.locationId },
      targetRoles: ['ENCARGADO'],
      targetLocationId: origin,
    });
    await writeAudit(c,{userId:user.id,action:'MERCHANDISE_REQUEST_CREATE',entity:'merchandise_request',entityId:id,details:{number,items:ids.length,destination:user.locationId},ip});
    return {id,number,status:'PENDIENTE'};
  });
}
export async function saveWarehouseObservation(user: AuthUser, id: number, observation: string, ip?: string) {
  await assertWarehouseManager(user);
  return withTx(async c => {
    const current = await c.query<{ status: string; warehouse_observation: string | null }>(
      'SELECT status, warehouse_observation FROM merchandise_requests WHERE id=$1 FOR UPDATE', [id]
    );
    if (!current.rows[0]) throw ApiError.notFound('Pedido no encontrado');
    if (!['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(current.rows[0].status)) {
      throw ApiError.conflict('No se puede modificar la observación de un pedido resuelto.');
    }
    const clean = observation.trim();
    await c.query(
      'UPDATE merchandise_requests SET warehouse_observation=$1, warehouse_observation_by=$2, warehouse_observation_at=now(), updated_at=now() WHERE id=$3',
      [clean || null, user.id, id]
    );
    await writeAudit(c, {
      userId: user.id, action: 'MERCHANDISE_REQUEST_WAREHOUSE_OBSERVATION',
      entity: 'merchandise_request', entityId: id,
      details: { previous: current.rows[0].warehouse_observation, observation: clean || null }, ip
    });
    return { ok: true, warehouseObservation: clean || null };
  });
}

export async function saveMissingQuantity(user: AuthUser, requestId: number, itemId: number, missingQuantity: number, ip?: string) {
  await assertWarehouseManager(user);
  if (!Number.isFinite(missingQuantity) || missingQuantity < 0 || missingQuantity > 99999999999.999 ||
      Math.abs(missingQuantity * 1000 - Math.round(missingQuantity * 1000)) > 1e-7) {
    throw ApiError.badRequest('La cantidad faltante debe ser mayor o igual a cero y admitir hasta 3 decimales.');
  }
  return withTx(async c => {
    const request = await c.query<{status:string}>(
      'SELECT status FROM merchandise_requests WHERE id=$1 FOR UPDATE', [requestId]
    );
    if (!request.rows[0]) throw ApiError.notFound('Pedido no encontrado');
    if (!['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(request.rows[0].status)) {
      throw ApiError.conflict('No se puede modificar un pedido resuelto.');
    }
    const item = await c.query<{quantity_requested:string;quantity_missing:string;quantity_remaining:string}>(
      `SELECT i.quantity_requested, i.quantity_missing, i.quantity_requested - COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0) AS quantity_remaining FROM merchandise_request_items i WHERE i.id=$1 AND i.request_id=$2 FOR UPDATE`,
      [itemId, requestId]
    );
    if (!item.rows[0]) throw ApiError.notFound('Producto del pedido no encontrado');
    if (missingQuantity > Number(item.rows[0].quantity_remaining)) {
      throw ApiError.badRequest('La cantidad faltante no puede superar la cantidad solicitada.');
    }
    await c.query(
      'UPDATE merchandise_request_items SET quantity_missing=$1 WHERE id=$2 AND request_id=$3',
      [missingQuantity, itemId, requestId]
    );
    await writeAudit(c, {
      userId:user.id, action:'MERCHANDISE_REQUEST_MISSING_QUANTITY',
      entity:'merchandise_request_item', entityId:itemId,
      details:{requestId, previous:item.rows[0].quantity_missing, quantityMissing:missingQuantity}, ip
    });
    return {ok:true, quantityMissing:missingQuantity};
  });
}

export async function setMerchandiseRequestStatus(user: AuthUser,id:number,status:'VISTO'|'EN_PREPARACION'|'ATENDIDO'|'RECHAZADO',reason?:string,ip?:string){
 let stage='validar encargado de depósito';
  try {
   await assertWarehouseManager(user);
   return await withTx(async c=>{
    stage='bloquear pedido';
    const r=await c.query('SELECT id,status FROM merchandise_requests WHERE id=$1 FOR UPDATE',[id]);
    if(!r.rows[0])throw ApiError.notFound('Pedido no encontrado');
    if(status==='ATENDIDO' && r.rows[0].status!=='EN_PREPARACION') throw ApiError.conflict('Solo se puede marcar atendido un pedido completamente preparado.');
    if(status==='RECHAZADO' && !['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(r.rows[0].status)) throw ApiError.conflict('El pedido ya fue resuelto.');
    if(status==='ATENDIDO') {
      const totals=await c.query(`SELECT COUNT(*) FILTER (WHERE COALESCE(prepared.total,0)<i.quantity_requested)::int AS incomplete
        FROM merchandise_request_items i LEFT JOIN LATERAL
        (SELECT SUM(quantity_prepared) AS total FROM merchandise_request_preparation_items WHERE request_item_id=i.id) prepared ON true
        WHERE i.request_id=$1`,[id]);
      if(Number(totals.rows[0]?.incomplete)>0) throw ApiError.conflict('No se puede marcar atendido: todavía hay cantidades sin preparar.');
    }
    if(status==='RECHAZADO'&&(!reason||reason.trim().length<5))throw ApiError.badRequest('Indicá el motivo del rechazo.');
    stage='actualizar estado del pedido';
    // El parámetro $1 es un ENUM en la asignación; tiparlo explícitamente
    // evita que PostgreSQL lo infiera como text en la condición CASE.
    await c.query("UPDATE merchandise_requests SET status=$1::merchandise_request_status,rejection_reason=$2,handled_by=$3,handled_at=CASE WHEN $1::merchandise_request_status IN ('ATENDIDO'::merchandise_request_status,'RECHAZADO'::merchandise_request_status) THEN now() ELSE handled_at END,updated_at=now() WHERE id=$4",[status,status==='RECHAZADO'?reason!.trim():null,user.id,id]);
    stage='notificar al solicitante';
    // Obtener información del solicitante para notificar el cambio de estado
    const reqRow = await c.query('SELECT created_by FROM merchandise_requests WHERE id=$1',[id]);
    const createdBy = reqRow.rows[0]?.created_by;
    if (createdBy && createdBy !== user.id) {
      await createAlert({
        code: 'MERCHANDISE_REQUEST_STATUS_CHANGED',
        severity: 'INFO',
        entityType: 'MERCHANDISE_REQUEST',
        entityId: id,
        title: `Pedido actualizado a ${status}`,
        message: `El estado de tu pedido ha cambiado a ${status}.`,
        data: { requestId: id, status, newStatus: status, changedBy: user.id },
        targetRoles: [user.role],
        targetLocationId: user.locationId,
      });
    }
    stage='registrar auditoría';
    await writeAudit(c,{userId:user.id,action:'MERCHANDISE_REQUEST_STATUS',entity:'merchandise_request',entityId:id,details:{status,reason},ip});
    return {ok:true,status};
   });
  } catch(err) {
   const e=err as {message?:string;code?:string;constraint?:string;detail?:string};
   logger.error(`No se pudo cambiar el estado del pedido ${id} a ${status}; usuario=${user.id}; etapa=${stage}; code=${e?.code||'N/A'}; constraint=${e?.constraint||'N/A'}; detail=${e?.detail||'N/A'}; error=${e?.message||String(err)}`, err instanceof Error ? err.stack : undefined);
   throw err;
  }
}

export async function prepareMerchandiseRequest(user: AuthUser, id: number, ip?: string) {
  await assertWarehouseManager(user);
  return withTx(async c => {
    const locked = await c.query<{status:string}>('SELECT status FROM merchandise_requests WHERE id=$1 FOR UPDATE', [id]);
    if (!locked.rows[0]) throw ApiError.notFound('Pedido no encontrado');
    if (!['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(locked.rows[0].status)) throw ApiError.conflict('El pedido no está disponible para preparar.');
    const items = await c.query<{id:number;quantity_requested:string;quantity_missing:string;remaining:string}>(`
      SELECT i.id,i.quantity_requested,i.quantity_missing,
        (i.quantity_requested-COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0))::text AS remaining
      FROM merchandise_request_items i WHERE i.request_id=$1 ORDER BY i.id FOR UPDATE OF i
    `, [id]);
    if (!items.rows.length) throw ApiError.conflict('El pedido no tiene productos.');
    const batch = await c.query('INSERT INTO merchandise_request_preparations(request_id,prepared_by) VALUES ($1,$2) RETURNING id',[id,user.id]);
    let preparedThisBatch=0, totalRemaining=0;
    for (const item of items.rows) {
      const remaining=Number(item.remaining), missing=Number(item.quantity_missing);
      if (missing<0 || missing>remaining) throw ApiError.conflict('El faltante guardado supera el saldo pendiente. Actualizá las cantidades antes de confirmar.');
      const quantityPrepared=Number((remaining-missing).toFixed(3));
      if (quantityPrepared>0) {
        await c.query('INSERT INTO merchandise_request_preparation_items(preparation_id,request_item_id,quantity_prepared,quantity_missing) VALUES ($1,$2,$3,$4)',[batch.rows[0].id,item.id,quantityPrepared,missing]);
        preparedThisBatch+=quantityPrepared;
      }
      else {
        await c.query('INSERT INTO merchandise_request_preparation_items(preparation_id,request_item_id,quantity_prepared,quantity_missing) VALUES ($1,$2,0,$3)',[batch.rows[0].id,item.id,missing]);
      }
      await c.query('UPDATE merchandise_request_items SET quantity_missing=0 WHERE id=$1',[item.id]);
      totalRemaining+=missing;
    }
    if (preparedThisBatch<=0) throw ApiError.badRequest('No hay cantidades nuevas preparadas para confirmar.');
    const nextStatus=totalRemaining>0?'ENTREGA_PARCIAL':'EN_PREPARACION';
    await c.query('UPDATE merchandise_requests SET status=$1::merchandise_request_status,handled_by=$2,handled_at=now(),updated_at=now() WHERE id=$3',[nextStatus,user.id,id]);
    await writeAudit(c,{userId:user.id,action:'MERCHANDISE_REQUEST_PREPARED',entity:'merchandise_request',entityId:id,details:{preparationId:batch.rows[0].id,preparedThisBatch,remaining:totalRemaining,status:nextStatus},ip});
    return {ok:true,status:nextStatus,preparationId:batch.rows[0].id,preparedThisBatch,remaining:totalRemaining};
  });
}
), listParams);
  return { requests: result.rows, pagination: { page, pageSize, total, totalPages } };
}
export async function getMerchandiseRequest(user: AuthUser, id: number) {
  return withTx(async c => {
    const r=await c.query(`SELECT r.*, src.name origin_name,dst.name destination_name,u.full_name created_by_name,
      hu.full_name warehouse_observation_by_name
      FROM merchandise_requests r JOIN locations src ON src.id=r.origin_location_id
      JOIN locations dst ON dst.id=r.destination_location_id JOIN users u ON u.id=r.created_by
      LEFT JOIN users hu ON hu.id=r.warehouse_observation_by
      WHERE r.id=$1`,[id]);
    const row=r.rows[0]; if(!row) throw ApiError.notFound('Pedido no encontrado');
    const manager=hasPermission(user.role,'merchandise_requests.manage',user.permissions);
    if(manager) await assertWarehouseManager(user,c);
    if(!manager && Number(row.destination_location_id)!==Number(user.locationId)) throw ApiError.forbidden();
    const items=await c.query(`SELECT i.*,p.code,p.barcode,p.name,p.unit,
      COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0)::text AS quantity_prepared,
      (i.quantity_requested-COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0))::text AS quantity_to_prepare
      FROM merchandise_request_items i JOIN products p ON p.id=i.product_id
      WHERE i.request_id=$1 ORDER BY p.name`,[id]);
    const preparations=await c.query(`SELECT pr.id,pr.prepared_at,u.full_name AS prepared_by_name,
      COALESCE(json_agg(json_build_object('product_name',p.name,'code',p.code,'quantity_prepared',pi.quantity_prepared,'quantity_missing',pi.quantity_missing) ORDER BY p.name)
      FILTER (WHERE pi.id IS NOT NULL),'[]'::json) AS items
      FROM merchandise_request_preparations pr JOIN users u ON u.id=pr.prepared_by
      LEFT JOIN merchandise_request_preparation_items pi ON pi.preparation_id=pr.id
      LEFT JOIN merchandise_request_items ri ON ri.id=pi.request_item_id
      LEFT JOIN products p ON p.id=ri.product_id
      WHERE pr.request_id=$1 GROUP BY pr.id,u.full_name ORDER BY pr.prepared_at DESC`,[id]);
    return { ...row, items:items.rows, preparations:preparations.rows };
  });
}
export async function createMerchandiseRequest(user: AuthUser, items: RequestItem[], notes?: string, ip?:string) {
  if(!user.locationId) throw ApiError.forbidden('Tu usuario no tiene una sucursal asignada.');
  if(user.role==='TRANSPORTE') throw ApiError.forbidden();
  const merged=new Map<number,number>();
  for(const it of items){
    const scaled=it.quantity*1000;
    if(!Number.isInteger(it.productId)||it.productId<=0||!Number.isFinite(it.quantity)||it.quantity<=0||it.quantity>99999999999.999||Math.abs(scaled-Math.round(scaled))>1e-7)
      throw ApiError.badRequest('Cada producto debe tener una cantidad mayor a cero y con un máximo de 3 decimales.');
    const total=(merged.get(it.productId)||0)+it.quantity;
    if(!Number.isFinite(total)||Math.abs(total*1000-Math.round(total*1000))>1e-7)
      throw ApiError.badRequest('La cantidad acumulada supera la precisión permitida.');
    merged.set(it.productId,total);
  }
  if(merged.size<2) throw ApiError.badRequest('El pedido debe incluir al menos 2 artículos diferentes. Agregá otro producto.');
  const totalUnits=[...merged.values()].reduce((total,quantity)=>total+quantity,0);
  if(totalUnits<3) throw ApiError.badRequest('El pedido debe sumar al menos 3 unidades en total.');
  return withTx(async c=>{
    const origin=await centralWarehouseId(c);
    if(origin===user.locationId) throw ApiError.badRequest('El pedido debe realizarse desde una sucursal.');
    const loc=await c.query("SELECT id FROM locations WHERE id=$1 AND type='SUCURSAL' AND is_active=true",[user.locationId]);
    if(!loc.rows[0]) throw ApiError.forbidden('Tu usuario debe tener una sucursal activa asignada.');
    const ids=[...merged.keys()];
    const products=await c.query("SELECT id,name,is_active FROM products WHERE id=ANY($1::int[])",[ids]);
    if(products.rows.length!==ids.length||products.rows.some(p=>!p.is_active)) throw ApiError.badRequest('Hay productos inexistentes o inactivos en el pedido.');
    const ins=await c.query(`INSERT INTO merchandise_requests(number,origin_location_id,destination_location_id,created_by,notes)
      VALUES ('PENDIENTE',$1,$2,$3,$4) RETURNING id`,[origin,user.locationId,user.id,notes?.trim()||null]);
    const id=ins.rows[0].id, number='PED-'+String(id).padStart(7,'0');
    await c.query('UPDATE merchandise_requests SET number=$1 WHERE id=$2',[number,id]);
    await c.query(`INSERT INTO merchandise_request_items(request_id,product_id,quantity_requested)
      SELECT $1,p,q FROM unnest($2::int[],$3::numeric[]) AS x(p,q)`,[id,ids,[...merged.values()]]);
    await createAlert({
      code: 'NEW_MERCHANDISE_REQUEST',
      severity: 'INFO',
      entityType: 'MERCHANDISE_REQUEST',
      entityId: id,
      title: 'Nuevo pedido de mercadería',
      message: `Nuevo pedido ${number} creado desde ${user.locationId}. ${ids.length} productos.`,
      data: { requestId: id, number, itemsCount: ids.length, origin: user.locationId },
      targetRoles: ['ENCARGADO'],
      targetLocationId: origin,
    });
    await writeAudit(c,{userId:user.id,action:'MERCHANDISE_REQUEST_CREATE',entity:'merchandise_request',entityId:id,details:{number,items:ids.length,destination:user.locationId},ip});
    return {id,number,status:'PENDIENTE'};
  });
}
export async function saveWarehouseObservation(user: AuthUser, id: number, observation: string, ip?: string) {
  await assertWarehouseManager(user);
  return withTx(async c => {
    const current = await c.query<{ status: string; warehouse_observation: string | null }>(
      'SELECT status, warehouse_observation FROM merchandise_requests WHERE id=$1 FOR UPDATE', [id]
    );
    if (!current.rows[0]) throw ApiError.notFound('Pedido no encontrado');
    if (!['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(current.rows[0].status)) {
      throw ApiError.conflict('No se puede modificar la observación de un pedido resuelto.');
    }
    const clean = observation.trim();
    await c.query(
      'UPDATE merchandise_requests SET warehouse_observation=$1, warehouse_observation_by=$2, warehouse_observation_at=now(), updated_at=now() WHERE id=$3',
      [clean || null, user.id, id]
    );
    await writeAudit(c, {
      userId: user.id, action: 'MERCHANDISE_REQUEST_WAREHOUSE_OBSERVATION',
      entity: 'merchandise_request', entityId: id,
      details: { previous: current.rows[0].warehouse_observation, observation: clean || null }, ip
    });
    return { ok: true, warehouseObservation: clean || null };
  });
}

export async function saveMissingQuantity(user: AuthUser, requestId: number, itemId: number, missingQuantity: number, ip?: string) {
  await assertWarehouseManager(user);
  if (!Number.isFinite(missingQuantity) || missingQuantity < 0 || missingQuantity > 99999999999.999 ||
      Math.abs(missingQuantity * 1000 - Math.round(missingQuantity * 1000)) > 1e-7) {
    throw ApiError.badRequest('La cantidad faltante debe ser mayor o igual a cero y admitir hasta 3 decimales.');
  }
  return withTx(async c => {
    const request = await c.query<{status:string}>(
      'SELECT status FROM merchandise_requests WHERE id=$1 FOR UPDATE', [requestId]
    );
    if (!request.rows[0]) throw ApiError.notFound('Pedido no encontrado');
    if (!['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(request.rows[0].status)) {
      throw ApiError.conflict('No se puede modificar un pedido resuelto.');
    }
    const item = await c.query<{quantity_requested:string;quantity_missing:string;quantity_remaining:string}>(
      `SELECT i.quantity_requested, i.quantity_missing, i.quantity_requested - COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0) AS quantity_remaining FROM merchandise_request_items i WHERE i.id=$1 AND i.request_id=$2 FOR UPDATE`,
      [itemId, requestId]
    );
    if (!item.rows[0]) throw ApiError.notFound('Producto del pedido no encontrado');
    if (missingQuantity > Number(item.rows[0].quantity_remaining)) {
      throw ApiError.badRequest('La cantidad faltante no puede superar la cantidad solicitada.');
    }
    await c.query(
      'UPDATE merchandise_request_items SET quantity_missing=$1 WHERE id=$2 AND request_id=$3',
      [missingQuantity, itemId, requestId]
    );
    await writeAudit(c, {
      userId:user.id, action:'MERCHANDISE_REQUEST_MISSING_QUANTITY',
      entity:'merchandise_request_item', entityId:itemId,
      details:{requestId, previous:item.rows[0].quantity_missing, quantityMissing:missingQuantity}, ip
    });
    return {ok:true, quantityMissing:missingQuantity};
  });
}

export async function setMerchandiseRequestStatus(user: AuthUser,id:number,status:'VISTO'|'EN_PREPARACION'|'ATENDIDO'|'RECHAZADO',reason?:string,ip?:string){
 let stage='validar encargado de depósito';
  try {
   await assertWarehouseManager(user);
   return await withTx(async c=>{
    stage='bloquear pedido';
    const r=await c.query('SELECT id,status FROM merchandise_requests WHERE id=$1 FOR UPDATE',[id]);
    if(!r.rows[0])throw ApiError.notFound('Pedido no encontrado');
    if(status==='ATENDIDO' && r.rows[0].status!=='EN_PREPARACION') throw ApiError.conflict('Solo se puede marcar atendido un pedido completamente preparado.');
    if(status==='RECHAZADO' && !['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(r.rows[0].status)) throw ApiError.conflict('El pedido ya fue resuelto.');
    if(status==='ATENDIDO') {
      const totals=await c.query(`SELECT COUNT(*) FILTER (WHERE COALESCE(prepared.total,0)<i.quantity_requested)::int AS incomplete
        FROM merchandise_request_items i LEFT JOIN LATERAL
        (SELECT SUM(quantity_prepared) AS total FROM merchandise_request_preparation_items WHERE request_item_id=i.id) prepared ON true
        WHERE i.request_id=$1`,[id]);
      if(Number(totals.rows[0]?.incomplete)>0) throw ApiError.conflict('No se puede marcar atendido: todavía hay cantidades sin preparar.');
    }
    if(status==='RECHAZADO'&&(!reason||reason.trim().length<5))throw ApiError.badRequest('Indicá el motivo del rechazo.');
    stage='actualizar estado del pedido';
    // El parámetro $1 es un ENUM en la asignación; tiparlo explícitamente
    // evita que PostgreSQL lo infiera como text en la condición CASE.
    await c.query("UPDATE merchandise_requests SET status=$1::merchandise_request_status,rejection_reason=$2,handled_by=$3,handled_at=CASE WHEN $1::merchandise_request_status IN ('ATENDIDO'::merchandise_request_status,'RECHAZADO'::merchandise_request_status) THEN now() ELSE handled_at END,updated_at=now() WHERE id=$4",[status,status==='RECHAZADO'?reason!.trim():null,user.id,id]);
    stage='notificar al solicitante';
    // Obtener información del solicitante para notificar el cambio de estado
    const reqRow = await c.query('SELECT created_by FROM merchandise_requests WHERE id=$1',[id]);
    const createdBy = reqRow.rows[0]?.created_by;
    if (createdBy && createdBy !== user.id) {
      await createAlert({
        code: 'MERCHANDISE_REQUEST_STATUS_CHANGED',
        severity: 'INFO',
        entityType: 'MERCHANDISE_REQUEST',
        entityId: id,
        title: `Pedido actualizado a ${status}`,
        message: `El estado de tu pedido ha cambiado a ${status}.`,
        data: { requestId: id, status, newStatus: status, changedBy: user.id },
        targetRoles: [user.role],
        targetLocationId: user.locationId,
      });
    }
    stage='registrar auditoría';
    await writeAudit(c,{userId:user.id,action:'MERCHANDISE_REQUEST_STATUS',entity:'merchandise_request',entityId:id,details:{status,reason},ip});
    return {ok:true,status};
   });
  } catch(err) {
   const e=err as {message?:string;code?:string;constraint?:string;detail?:string};
   logger.error(`No se pudo cambiar el estado del pedido ${id} a ${status}; usuario=${user.id}; etapa=${stage}; code=${e?.code||'N/A'}; constraint=${e?.constraint||'N/A'}; detail=${e?.detail||'N/A'}; error=${e?.message||String(err)}`, err instanceof Error ? err.stack : undefined);
   throw err;
  }
}

export async function prepareMerchandiseRequest(user: AuthUser, id: number, ip?: string) {
  await assertWarehouseManager(user);
  return withTx(async c => {
    const locked = await c.query<{status:string}>('SELECT status FROM merchandise_requests WHERE id=$1 FOR UPDATE', [id]);
    if (!locked.rows[0]) throw ApiError.notFound('Pedido no encontrado');
    if (!['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(locked.rows[0].status)) throw ApiError.conflict('El pedido no está disponible para preparar.');
    const items = await c.query<{id:number;quantity_requested:string;quantity_missing:string;remaining:string}>(`
      SELECT i.id,i.quantity_requested,i.quantity_missing,
        (i.quantity_requested-COALESCE((SELECT SUM(pi.quantity_prepared) FROM merchandise_request_preparation_items pi WHERE pi.request_item_id=i.id),0))::text AS remaining
      FROM merchandise_request_items i WHERE i.request_id=$1 ORDER BY i.id FOR UPDATE OF i
    `, [id]);
    if (!items.rows.length) throw ApiError.conflict('El pedido no tiene productos.');
    const batch = await c.query('INSERT INTO merchandise_request_preparations(request_id,prepared_by) VALUES ($1,$2) RETURNING id',[id,user.id]);
    let preparedThisBatch=0, totalRemaining=0;
    for (const item of items.rows) {
      const remaining=Number(item.remaining), missing=Number(item.quantity_missing);
      if (missing<0 || missing>remaining) throw ApiError.conflict('El faltante guardado supera el saldo pendiente. Actualizá las cantidades antes de confirmar.');
      const quantityPrepared=Number((remaining-missing).toFixed(3));
      if (quantityPrepared>0) {
        await c.query('INSERT INTO merchandise_request_preparation_items(preparation_id,request_item_id,quantity_prepared,quantity_missing) VALUES ($1,$2,$3,$4)',[batch.rows[0].id,item.id,quantityPrepared,missing]);
        preparedThisBatch+=quantityPrepared;
      }
      else {
        await c.query('INSERT INTO merchandise_request_preparation_items(preparation_id,request_item_id,quantity_prepared,quantity_missing) VALUES ($1,$2,0,$3)',[batch.rows[0].id,item.id,missing]);
      }
      await c.query('UPDATE merchandise_request_items SET quantity_missing=0 WHERE id=$1',[item.id]);
      totalRemaining+=missing;
    }
    if (preparedThisBatch<=0) throw ApiError.badRequest('No hay cantidades nuevas preparadas para confirmar.');
    const nextStatus=totalRemaining>0?'ENTREGA_PARCIAL':'EN_PREPARACION';
    await c.query('UPDATE merchandise_requests SET status=$1::merchandise_request_status,handled_by=$2,handled_at=now(),updated_at=now() WHERE id=$3',[nextStatus,user.id,id]);
    await writeAudit(c,{userId:user.id,action:'MERCHANDISE_REQUEST_PREPARED',entity:'merchandise_request',entityId:id,details:{preparationId:batch.rows[0].id,preparedThisBatch,remaining:totalRemaining,status:nextStatus},ip});
    return {ok:true,status:nextStatus,preparationId:batch.rows[0].id,preparedThisBatch,remaining:totalRemaining};
  });
}
