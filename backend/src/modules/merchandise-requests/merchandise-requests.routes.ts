import { Router } from 'express';
import { z } from 'zod';
import { authRequired, requirePerm, requireAnyPerm } from '../../middleware/auth';
import { asyncH } from '../../middleware/errorHandler';
import { idempotent } from '../../middleware/idempotency';
import { pathId, strParam } from '../../lib/pagination';
import { query } from '../../db/pool';
import { createMerchandiseRequest, getMerchandiseRequest, listMerchandiseRequests, saveMissingQuantity, saveWarehouseObservation, setMerchandiseRequestStatus, prepareMerchandiseRequest } from './merchandise-requests.service';
const router=Router(); router.use(authRequired);
const quantitySchema=z.number().finite().positive().max(99999999999.999).refine(value=>Math.abs(value*1000-Math.round(value*1000))<1e-7,'La cantidad admite hasta 3 decimales.');
const itemsSchema=z.array(z.object({productId:z.number().int().positive(),quantity:quantitySchema})).min(2,'El pedido debe incluir al menos 2 artículos diferentes.').max(300).refine(items=>items.reduce((total,item)=>total+item.quantity,0)>=3,'El pedido debe sumar al menos 3 unidades en total.');
router.get('/products',requireAnyPerm(['merchandise_requests.use', 'merchandise_requests.manage']),asyncH(async(req,res)=>{
 const term=strParam(req.query.q)?.trim(); if(!term || term.length<2) return res.json({products:[]});
 const pattern='%' + term.replace(/[\\%_]/g, '\\\\$&') + '%';
 const result=await query(`SELECT id,code,barcode,name,brand,unit FROM products
  WHERE is_active=true AND (code ILIKE $1 OR barcode ILIKE $1 OR name ILIKE $1 OR brand ILIKE $1)
  ORDER BY CASE WHEN lower(code)=lower($2) OR lower(coalesce(barcode,''))=lower($2) THEN 0 WHEN code ILIKE $1 OR barcode ILIKE $1 THEN 1 WHEN name ILIKE $1 THEN 2 ELSE 3 END,name
  LIMIT 25`,[pattern,term]);
 res.json({products:result.rows});
}));
router.get('/',requireAnyPerm(['merchandise_requests.use', 'merchandise_requests.manage']),asyncH(async(req,res)=>{const filters={status:strParam(req.query.status),search:strParam(req.query.search),branch:strParam(req.query.branch),page:Number(req.query.page)||1,pageSize:Number(req.query.pageSize)||25};res.json(await listMerchandiseRequests(req.user!,filters));}));
router.get('/:id',requireAnyPerm(['merchandise_requests.use', 'merchandise_requests.manage']),asyncH(async(req,res)=>res.json({request:await getMerchandiseRequest(req.user!,pathId(req.params.id))})));
router.post('/',requirePerm('merchandise_requests.use'),idempotent(asyncH(async(req,res)=>{const d=z.object({items:itemsSchema,notes:z.string().max(1000).optional()}).parse(req.body);res.status(201).json(await createMerchandiseRequest(req.user!,d.items,d.notes,req.ip));})));
router.patch('/:id/items/:itemId/missing-quantity',requirePerm('merchandise_requests.manage'),asyncH(async(req,res)=>{
 const d=z.object({quantityMissing:z.number().finite().min(0).max(99999999999.999).refine(value=>Math.abs(value*1000-Math.round(value*1000))<1e-7)}).parse(req.body);
 res.json(await saveMissingQuantity(req.user!,pathId(req.params.id),pathId(req.params.itemId),d.quantityMissing,req.ip));
}));
router.patch('/:id/warehouse-observation',requirePerm('merchandise_requests.manage'),asyncH(async(req,res)=>{
 const d=z.object({observation:z.string().max(1000)}).parse(req.body);
 res.json(await saveWarehouseObservation(req.user!,pathId(req.params.id),d.observation,req.ip));
}));
router.post('/:id/prepare',requirePerm('merchandise_requests.manage'),asyncH(async(req,res)=>res.json(await prepareMerchandiseRequest(req.user!,pathId(req.params.id),req.ip))));
router.post('/:id/seen',requirePerm('merchandise_requests.manage'),asyncH(async(req,res)=>res.json(await setMerchandiseRequestStatus(req.user!,pathId(req.params.id),'VISTO',undefined,req.ip))));
router.post('/:id/preparing',requirePerm('merchandise_requests.manage'),asyncH(async(req,res)=>res.json(await setMerchandiseRequestStatus(req.user!,pathId(req.params.id),'EN_PREPARACION',undefined,req.ip))));
router.post('/:id/attended',requirePerm('merchandise_requests.manage'),asyncH(async(req,res)=>res.json(await setMerchandiseRequestStatus(req.user!,pathId(req.params.id),'ATENDIDO',undefined,req.ip))));
router.post('/:id/reject',requirePerm('merchandise_requests.manage'),asyncH(async(req,res)=>{const d=z.object({reason:z.string().min(5).max(255)}).parse(req.body);res.json(await setMerchandiseRequestStatus(req.user!,pathId(req.params.id),'RECHAZADO',d.reason,req.ip));}));
export default router;
