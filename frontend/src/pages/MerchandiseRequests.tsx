import { useCallback,useEffect,useState } from 'react';
import { api,qs } from '../lib/api';
import { useAuth } from '../store/auth';
import { fmtDateTime,fmtQty } from '../lib/format';
import { ScanInput } from '../components/ScanInput';
import { Badge,Button,Card,Field,Input,PageHeader,Textarea } from '../components/ui';
import { useToast } from '../components/Toast';

type Req={id:number;number:string;status:string;notes:string|null;created_at:string;destination_name:string;created_by_name:string;item_count:number};
type ProductOption={id:number;code:string;barcode:string|null;name:string;brand:string|null;unit:string};
type Item={productId:number;code:string;name:string;quantity:number;unit:string};
type Detail=Req & {preparations?:Array<{id:number;prepared_at:string;prepared_by_name:string;items:Array<{product_name:string;code:string;quantity_prepared:string;quantity_missing:string}>}>;origin_name:string;warehouse_observation:string|null;warehouse_observation_by_name:string|null;warehouse_observation_at:string|null;items:Array<{id:number;product_id:number;quantity_requested:string;quantity_missing:string;quantity_prepared:string;quantity_to_prepare:string;code:string;name:string;unit:string}>};
function displayUnit(unit:string,quantity:string|number){const normalized=unit.trim().toLocaleUpperCase('es-AR');if(normalized==='UNIDAD'||normalized==='UNIDADES')return Number(quantity)===1?'unidad':'unidades';return unit;}
const stateLabel:Record<string,string>={PENDIENTE:'Pendiente',VISTO:'Visto',EN_PREPARACION:'Preparado / Por enviar',ENTREGA_PARCIAL:'Entrega parcial',ATENDIDO:'Atendido',RECHAZADO:'Rechazado'};
export default function MerchandiseRequests(){
 const {user,can}=useAuth(); const toast=useToast();
 const [q,setQ]=useState(''); const [results,setResults]=useState<ProductOption[]>([]); const [selectedProducts,setSelectedProducts]=useState<Record<number,ProductOption>>({}); const [cart,setCart]=useState<Item[]>([]);
 const [notes,setNotes]=useState(''); const [rows,setRows]=useState<Req[]>([]); const [detail,setDetail]=useState<Detail|null>(null);
 const [busy,setBusy]=useState(false); const [warehouseObservation,setWarehouseObservation]=useState(''); const [missingValues,setMissingValues]=useState<Record<number,string>>({});
 const [requestSearch,setRequestSearch]=useState(''); const [appliedSearch,setAppliedSearch]=useState(''); const [branchFilter,setBranchFilter]=useState(''); const [statusFilter,setStatusFilter]=useState(''); const [page,setPage]=useState(1); const [pagination,setPagination]=useState({page:1,pageSize:25,total:0,totalPages:1});
 const manager=can('merchandise_requests.manage');
 const totalUnits=cart.reduce((total,item)=>total+item.quantity,0);
 const hasMinimumUnits=totalUnits>=3;
 useEffect(()=>{const timer=window.setTimeout(()=>{setAppliedSearch(requestSearch.trim());setPage(1);},250);return ()=>window.clearTimeout(timer);},[requestSearch]);
 const load=useCallback(async()=>{try{const r=await api<{requests:Req[];pagination:{page:number;pageSize:number;total:number;totalPages:number}}>(`/merchandise-requests${qs({search:appliedSearch,branch:branchFilter,status:statusFilter,page,pageSize:25})}`);setRows(r.requests);setPagination(r.pagination);}catch(e){toast.error((e as Error).message);}},[appliedSearch,branchFilter,statusFilter,page,toast]);
 useEffect(()=>{void load();},[load]);
 const search=useCallback(async(term:string)=>{const v=term.trim();if(!v)return [];try{const r=await api<{products:ProductOption[]}>(`/merchandise-requests/products${qs({q:v})}`);setResults(r.products);return r.products;}catch(e){toast.error((e as Error).message);return []; }},[]);
 useEffect(()=>{
  const term=q.trim();
  if(!term){setResults([]);return;}
  const timer=window.setTimeout(()=>{void search(term);},80);
  return ()=>window.clearTimeout(timer);
 },[q,search]);
 async function addByCode(code:string){const term=code.trim();setQ(term);const products=await search(term);const normalized=(value:string)=>/^\d+$/.test(value)?value.replace(/^0+(?=\d)/,''):value.toLocaleLowerCase();const exact=products.filter(p=>p.code.toLocaleLowerCase()===term.toLocaleLowerCase()||(p.barcode||'').toLocaleLowerCase()===term.toLocaleLowerCase());if(exact.length===1){add(exact[0]);return;}if(exact.length>1)return;const normalizedMatches=products.filter(p=>normalized(p.code)===normalized(term)||(p.barcode&&normalized(p.barcode)===normalized(term)));if(normalizedMatches.length===1)add(normalizedMatches[0]);}
 function add(p:ProductOption){setCart(old=>old.some(x=>x.productId===p.id)?old:[...old,{productId:p.id,code:p.code,name:p.name,quantity:1,unit:p.unit}]);setResults([]);setQ('');}
 function addSelected(){const products=Object.values(selectedProducts);if(!products.length)return;setCart(old=>{const next=[...old];for(const p of products)if(!next.some(x=>x.productId===p.id))next.push({productId:p.id,code:p.code,name:p.name,quantity:1,unit:p.unit});return next;});setSelectedProducts({});setResults([]);setQ('');}
 async function submit(){if(cart.length<2){toast.error('Agregá al menos 2 productos diferentes para armar el pedido.');return;}if(!hasMinimumUnits){toast.error(`Al pedido le faltan ${fmtQty(3-totalUnits)} unidades para llegar al mínimo de 3.`);return;}for(const x of cart)if(!Number.isFinite(x.quantity)||x.quantity<=0||Math.abs(x.quantity*1000-Math.round(x.quantity*1000))>1e-7){toast.error('Cada producto debe tener una cantidad mayor a cero y admite hasta 3 decimales.');return;}setBusy(true);try{const r=await api<{number:string}>('/merchandise-requests',{method:'POST',body:{items:cart.map(x=>({productId:x.productId,quantity:x.quantity})),notes}});toast.success(`Pedido ${r.number} enviado`);setCart([]);setNotes('');void load();}catch(e){toast.error((e as Error).message);}finally{setBusy(false);}}
 async function openDetail(r:Req){try{const d=await api<{request:Detail}>(`/merchandise-requests/${r.id}`);setDetail(d.request);setWarehouseObservation(d.request.warehouse_observation||'');setMissingValues(Object.fromEntries(d.request.items.map(i=>[i.id,String(i.quantity_missing??0)])));}catch(e){toast.error((e as Error).message);}}
 async function saveMissing(itemId:number){
  if(!detail)return;
  const raw=missingValues[itemId]??'0';
  const quantityMissing=Number(raw);
  const item=detail.items.find(i=>i.id===itemId);
  if(!item||!Number.isFinite(quantityMissing)||quantityMissing<0||quantityMissing>Number(item.quantity_requested)){
   toast.error('La cantidad faltante debe estar entre cero y la cantidad solicitada.');return;
  }
  setBusy(true);
  try{
   await api('/merchandise-requests/'+detail.id+'/items/'+itemId+'/missing-quantity',{method:'PATCH',body:{quantityMissing}});
   toast.success('Cantidad faltante guardada');
   await openDetail({id:detail.id} as Req);
  }catch(e){toast.error((e as Error).message);}finally{setBusy(false);}
 }
 async function saveObservation(){
  if(!detail)return;
  setBusy(true);
  try{
   await api('/merchandise-requests/'+detail.id+'/warehouse-observation',{method:'PATCH',body:{observation:warehouseObservation}});
   toast.success('Observación del depósito guardada');
   await openDetail({id:detail.id} as Req);
   void load();
  }catch(e){toast.error((e as Error).message);}finally{setBusy(false);}
 }
 async function action(path:string,body?:unknown){if(!detail)return;setBusy(true);try{await api(path,{method:'POST',body});toast.success('Pedido actualizado');setDetail(null);void load();}catch(e){toast.error((e as Error).message);}finally{setBusy(false);}}
 function reject(){if(!detail)return;const reason=window.prompt('Motivo del rechazo (mínimo 5 caracteres):');if(!reason||reason.trim().length<5)return;void action(`/merchandise-requests/${detail.id}/reject`,{reason});}
 return <div className="space-y-4">
 <PageHeader title="Pedir Mercadería" subtitle={manager?'Bandeja general de pedidos de las sucursales':'Buscá, escaneá y enviá tu pedido al Depósito Central'}/>
 {!manager&&<Card className="space-y-3 p-4">
  <div className="grid gap-2 sm:grid-cols-2"><div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-slate-500">Origen</div><strong>Depósito Central</strong></div><div className="rounded-lg bg-slate-50 p-3"><div className="text-xs text-slate-500">Destino</div><strong>{user?.locationId?'Sucursal asignada a tu usuario':'Sin sucursal asignada'}</strong></div></div>
  <Field label="Buscar o escanear producto"><ScanInput autoFocus onScan={addByCode} onValueChange={setQ} placeholder="Escaneá el código de barras o escribí el código/nombre…"/></Field>
  {q&&<Button size="sm" variant="secondary" onClick={()=>void search(q)}>Buscar</Button>}
   {results.length>0&&<div className="max-h-64 divide-y overflow-y-auto rounded-lg border">{results.map(p=><label key={p.id} className="flex w-full cursor-pointer items-center justify-between gap-3 p-3 text-left hover:bg-slate-50"><span><b>{p.name}</b><small className="block text-slate-500">{p.code}{p.brand?' · '+p.brand:''}</small></span><input type="checkbox" checked={Boolean(selectedProducts[p.id])} onChange={e=>setSelectedProducts(old=>{const next={...old};if(e.target.checked)next[p.id]=p;else delete next[p.id];return next;})}/></label>)}</div>}
   {Object.keys(selectedProducts).length>0&&<div className="flex items-center justify-between"><small className="text-slate-500">{Object.keys(selectedProducts).length} producto(s) seleccionados</small><Button size="sm" onClick={addSelected}>Agregar seleccionados</Button></div>}
  <h3 className="font-semibold">Productos del pedido ({cart.length})</h3>
  <p className="text-xs text-slate-500">El pedido requiere al menos 2 productos diferentes y 3 unidades en total. Podés repartir las unidades entre los productos.</p>
  <p className="text-sm font-medium">Unidades del pedido: {fmtQty(totalUnits)} de 3 mínimas</p>
  {cart.length>=2&&!hasMinimumUnits&&<p role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">Todavía no podés enviar el pedido: agregá {fmtQty(3-totalUnits)} {3-totalUnits===1?'unidad más':'unidades más'} para alcanzar el mínimo de 3.</p>}
  {cart.length>=2&&hasMinimumUnits&&<p className="rounded-lg bg-emerald-50 p-2 text-sm text-emerald-800">Cantidad mínima cumplida. Ya podés enviar el pedido.</p>}
  {cart.length === 0 ? (
    <p className="rounded-lg bg-slate-50 p-5 text-center text-sm text-slate-500">
      Escaneá o buscá al menos 2 productos diferentes para completar el pedido.
    </p>
  ) : (
    <div className="divide-y rounded-lg border">
      {cart.map((x) => (
        <div key={x.productId} className="flex flex-wrap items-center justify-between gap-2 p-3">
          <div>
            <b>{x.name}</b>
            <small className="block text-slate-500">{x.code}</small>
          </div>
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min="0.001"
              step="0.001"
              className="w-24"
              value={x.quantity}
              onChange={(e) =>
                setCart((old) =>
                  old.map((y) =>
                    y.productId === x.productId
                      ? { ...y, quantity: Number(e.target.value) }
                      : y
                  )
                )
              }
            />
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setCart((old) => old.filter((y) => y.productId !== x.productId))}
            >
              Quitar
            </Button>
          </div>
          <small className="w-full text-slate-500">
            Cantidad en {x.unit} · admite hasta 3 decimales
          </small>
        </div>
      ))}
    </div>
  )}
  <Field label="Observaciones (opcional)"><Textarea rows={2} value={notes} onChange={e=>setNotes(e.target.value)} placeholder="Aclaraciones para el depósito…"/></Field>
  <Button className="w-full" disabled={cart.length<2||!hasMinimumUnits||busy} loading={busy} onClick={()=>void submit()}>Enviar pedido al Depósito Central</Button>
 </Card>}
 <Card className="space-y-3 p-3"><div className="flex items-center justify-between gap-2"><h3 className="font-semibold">{manager?'Todos los pedidos':'Mis pedidos'}</h3><Button size="sm" variant="secondary" onClick={()=>void load()}>Actualizar</Button></div>
 <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
  <Field label="Buscar por número o solicitante"><Input value={requestSearch} onChange={e=>setRequestSearch(e.target.value)} placeholder="Ej. PED-0000123 o nombre…"/></Field>
  {manager&&<Field label="Sucursal"><Input value={branchFilter} onChange={e=>{setBranchFilter(e.target.value);setPage(1);}} placeholder="Todas las sucursales"/></Field>}
  <Field label="Estado"><select className="h-10 w-full rounded-md border border-slate-300 bg-white px-3 text-sm" value={statusFilter} onChange={e=>{setStatusFilter(e.target.value);setPage(1);}}><option value="">Todos los estados</option>{Object.entries(stateLabel).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></Field>
 </div>
 <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500"><span>{pagination.total} pedidos encontrados · Página {pagination.page} de {pagination.totalPages}</span><span>Se muestran hasta {pagination.pageSize} por página</span></div>
 {rows.length===0?<p className="p-6 text-center text-sm text-slate-500">No hay pedidos que coincidan con los filtros.</p>:(()=>{const statusOrder=['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL','ATENDIDO','RECHAZADO'];const statusGroups=(list:Req[])=>statusOrder.map(status=>({status,items:list.filter(r=>r.status===status)})).filter(group=>group.items.length>0);const branchGroups=manager?Array.from(new Map(rows.map(r=>[r.destination_name,rows.filter(x=>x.destination_name===r.destination_name)])).entries()):[['Mis pedidos',rows] as [string,Req[]]];return <div className="space-y-3">{branchGroups.map(([branchName,branchRows])=><details key={branchName} open={!manager} className="overflow-hidden rounded-lg border"><summary className="flex cursor-pointer list-none items-center justify-between gap-2 bg-slate-50 px-3 py-3 font-semibold"><span>{branchName}</span><span className="text-xs font-normal text-slate-500">{branchRows.length} en esta página</span></summary><div className="space-y-2 p-2">{statusGroups(branchRows).map(group=><details key={group.status} open={group.status==='PENDIENTE'||group.status==='VISTO'||group.status==='EN_PREPARACION'||group.status==='ENTREGA_PARCIAL'} className="rounded-lg border"><summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2"><span className="flex items-center gap-2"><Badge color={group.status==='ATENDIDO'?'green':group.status==='RECHAZADO'?'red':group.status==='PENDIENTE'?'amber':'blue'}>{stateLabel[group.status]||group.status}</Badge></span><small className="text-slate-500">{group.items.length} pedidos</small></summary><div className="divide-y px-3">{group.items.map(r=><button key={r.id} onClick={()=>void openDetail(r)} className="flex w-full flex-wrap items-center justify-between gap-2 py-3 text-left hover:bg-slate-50"><span className="min-w-0"><b>{r.number}</b><small className="block text-slate-500">{r.created_by_name} · {fmtDateTime(r.created_at)}</small></span><span className="shrink-0 text-right"><small className="block text-slate-500">{r.item_count} artículos</small></span></button>)}</div></details>)}</div></details>)}</div>;})()}
 <div className="flex items-center justify-between gap-3 border-t pt-3"><Button size="sm" variant="secondary" disabled={page<=1} onClick={()=>setPage(value=>Math.max(1,value-1))}>Anterior</Button><span className="text-sm tabular-nums">{pagination.page} / {pagination.totalPages}</span><Button size="sm" variant="secondary" disabled={page>=pagination.totalPages} onClick={()=>setPage(value=>Math.min(pagination.totalPages,value+1))}>Siguiente</Button></div>
 </Card>
 {detail&&<div className="print-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3"><Card className="print-area max-h-[90vh] w-full max-w-2xl space-y-3 overflow-y-auto p-4"><div className="no-print flex justify-between"><h3 className="text-lg font-bold">{detail.number}</h3><div className="flex gap-2"><Button variant="secondary" onClick={()=>window.print()}>🖨 Imprimir</Button><Button variant="ghost" onClick={()=>setDetail(null)}>Cerrar</Button></div></div><h2 className="hidden text-lg font-bold print:block">ROBLES PINTURERÍAS · Pedido de mercadería</h2><div className="grid grid-cols-2 gap-2 text-sm"><div><small className="block text-slate-500">Origen</small>{detail.origin_name}</div><div><small className="block text-slate-500">Destino</small>{detail.destination_name}</div><div><small className="block text-slate-500">Solicitó</small>{detail.created_by_name}</div><div><small className="block text-slate-500">Estado</small>{stateLabel[detail.status]}</div></div>
 <section className="space-y-2">
  <h4 className="text-sm font-semibold text-slate-700">Detalle de productos ({detail.items.length})</h4>
  <div className="space-y-2">{detail.items.map(i=><div key={i.id} className="print-item rounded-lg border border-slate-200 p-3">
   <div className="font-semibold text-slate-800">{i.name}</div>
   <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-500">
    <span>Código: {i.code}</span>
    <span className="font-semibold text-slate-800">Solicitado: {fmtQty(i.quantity_requested)} {displayUnit(i.unit,i.quantity_requested)}</span>
    <span className="font-semibold text-emerald-700">Preparado: {fmtQty(i.quantity_prepared ?? '0')} {displayUnit(i.unit,i.quantity_prepared ?? '0')}</span>
    <span className="font-semibold text-amber-700">Por preparar: {fmtQty(i.quantity_to_prepare ?? i.quantity_requested)} {displayUnit(i.unit,i.quantity_to_prepare ?? i.quantity_requested)}</span>
    <span className="font-semibold text-orange-700">Faltante para esta tanda: {fmtQty(i.quantity_missing ?? '0')} {displayUnit(i.unit,i.quantity_missing ?? '0')}</span>
   </div>
   {manager&&['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(detail.status)&&<div className="mt-3 flex items-end gap-2">
    <Field label="Cantidad faltante"><Input type="number" min="0" max={i.quantity_requested} step="0.001" value={missingValues[i.id]??'0'} onChange={e=>setMissingValues(old=>({...old,[i.id]:e.target.value}))}/></Field>
    <Button size="sm" variant="secondary" disabled={busy} onClick={()=>void saveMissing(i.id)}>Guardar</Button>
   </div>}
  </div>)}</div>
 </section>
 {detail.preparations&&detail.preparations.length>0&&<section className="space-y-2 rounded-lg border p-3">
  <h4 className="font-semibold">Historial de preparación</h4>
  {detail.preparations.map(batch=><div key={batch.id} className="border-b pb-2 last:border-0">
   <div className="text-sm font-medium">{fmtDateTime(batch.prepared_at)} · {batch.prepared_by_name}</div>
   {batch.items.map((item,index)=><div key={index} className="text-sm text-slate-600">{item.product_name} ({item.code}): {fmtQty(item.quantity_prepared)} preparados · {fmtQty(item.quantity_missing)} faltantes en esa tanda</div>)}
  </div>)}
 </section>}
 {detail.notes&&<div className="rounded-lg bg-slate-50 p-3 text-sm"><b>Observación de la sucursal</b><p className="mt-1 whitespace-pre-wrap">{detail.notes}</p></div>}
 {detail.warehouse_observation&&<div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
  <b>Observación del depósito</b><p className="mt-1 whitespace-pre-wrap">{detail.warehouse_observation}</p>
  <small className="mt-2 block text-slate-500">{detail.warehouse_observation_by_name||'Encargado'}{detail.warehouse_observation_at?' · '+fmtDateTime(detail.warehouse_observation_at):''}</small>
 </div>}
 {manager&&['PENDIENTE','VISTO','EN_PREPARACION','ENTREGA_PARCIAL'].includes(detail.status)&&<div className="space-y-2 rounded-lg border border-slate-200 p-3">
  <Field label="Observación del depósito"><Textarea rows={3} maxLength={1000} value={warehouseObservation} onChange={e=>setWarehouseObservation(e.target.value)} placeholder="Agregá una aclaración para este pedido…"/></Field>
  <div className="flex justify-end"><Button size="sm" variant="secondary" disabled={busy} onClick={()=>void saveObservation()}>Guardar observación</Button></div>
 </div>}

 {manager&&['PENDIENTE','VISTO','EN_PREPARACION'].includes(detail.status)&&<div className="flex flex-wrap justify-end gap-2">{detail.status==='PENDIENTE'&&<Button variant="secondary" disabled={busy} onClick={()=>void action('/merchandise-requests/'+detail.id+'/seen')}>Marcar visto</Button>}<Button variant="secondary" disabled={busy} onClick={()=>void action('/merchandise-requests/'+detail.id+'/prepare')}>{detail.status==='ENTREGA_PARCIAL'?'Preparar faltantes':'Confirmar preparación / por enviar'}</Button><Button variant="danger" disabled={busy} onClick={reject}>Rechazar</Button>{detail.status==='EN_PREPARACION'&&<Button loading={busy} disabled={busy} onClick={()=>void action('/merchandise-requests/'+detail.id+'/attended')}>Marcar atendido</Button>}</div>}
 </Card></div>}
 </div>;
}
