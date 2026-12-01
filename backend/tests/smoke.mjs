#!/usr/bin/env node
/**
 * Prueba de humo end-to-end del Sistema Robles Stock.
 * Requiere el backend corriendo en http://localhost:4000 (por defecto).
 * Uso: node tests/smoke.mjs   (o RS_BASE=http://localhost:XXXX/api node tests/smoke.mjs)
 */
const BASE = process.env.RS_BASE ?? 'http://localhost:4000/api';

let passed = 0;
let failed = 0;

function ok(cond, label) {
  if (cond) { passed++; console.log(`  ✔ ${label}`); }
  else { failed++; console.error(`  ✘ ${label}`); }
}

async function api(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* vacio */ }
  return { status: res.status, json };
}

async function main() {
  console.log(`\n== Prueba de humo contra ${BASE} ==\n`);

  // ---------- Salud ----------
  console.log('[1] Salud y login');
  const health = await api('GET', '/health');
  ok(health.status === 200 && health.json.db === 'ok', 'Health check con base de datos');

  const badLogin = await api('POST', '/auth/login', { body: { username: 'admin', password: 'incorrecta' } });
  ok(badLogin.status === 401, 'Rechaza credenciales invalidas (401)');

  const login = await api('POST', '/auth/login', { body: { username: 'admin', password: process.env.SMOKE_ADMIN_PASSWORD ?? 'robles2026' } });
  ok(login.status === 200 && login.json.token, 'Login admin OK');
  const T = login.json.token;

  // Crear usuario encargado para operaciones que requieren segregación de funciones (confirmar entradas creadas por admin)
  try {
    await api('POST', '/users', {
      token: T,
      body: { username: 'encargado_smoke', fullName: 'Encargado Smoke', role: 'ENCARGADO', password: 'encargado123' },
    });
  } catch { /* ya existe */ }
  const encargLogin = await api('POST', '/auth/login', { body: { username: 'encargado_smoke', password: 'encargado123' } });
  const TE = encargLogin.status === 200 ? encargLogin.json.token : T;
  ok(TE !== T, 'Encargado disponible para segregación de funciones');

  // Segundo encargado: debe ser una persona distinta del despachante para recibir transferencias.
  await api('POST', '/users', {
    token: T,
    body: { username: 'receptor_smoke', fullName: 'Receptor Smoke', role: 'ENCARGADO', password: 'receptor123' },
  });
  const receiverUsers = await api('GET', '/users', { token: T });
  const receiverUser = receiverUsers.json?.users?.find((u) => u.username === 'receptor_smoke');
  if (receiverUser && !receiverUser.is_active) {
    await api('PUT', `/users/${receiverUser.id}`, { token: T, body: { isActive: true } });
  }
  const receiverLogin = await api('POST', '/auth/login', { body: { username: 'receptor_smoke', password: 'receptor123' } });
  if (receiverLogin.status !== 200 || !receiverLogin.json?.token) {
    throw new Error(`No se pudo autenticar receptor_smoke para probar segregación: HTTP ${receiverLogin.status} ${JSON.stringify(receiverLogin.json)}`);
  }
  const TR = receiverLogin.json.token;
  ok(TR !== TE && TR !== T, 'Segundo encargado disponible como receptor independiente');

  const me = await api('GET', '/auth/me', { token: T });
  ok(me.json?.user?.role === 'ADMIN', 'GET /auth/me devuelve rol');

  const noAuth = await api('GET', '/products');
  ok(noAuth.status === 401, 'Bloquea acceso sin token (401)');

  // ---------- Ubicaciones ----------
  console.log('[2] Ubicaciones');
  const locs = (await api('GET', '/locations', { token: T })).json.locations;
  ok(locs.length >= 4, 'Existen al menos 4 ubicaciones');
  const dep = locs.find((l) => l.code === 'DEP');
  // Ubicaciones resilientes: no exigir codigos exactos (los nombres/codigos
  // reales cambian con el uso del sistema). Cualquier ubicacion que NO sea el
  // deposito sirve de sucursal destino.
  const suc1 = locs.find((l) => l.id !== dep?.id) ?? locs.find((l) => l.code === 'SUC1');
  const suc2 = locs.find((l) => l.id !== dep?.id && l.id !== suc1?.id) ?? locs.find((l) => l.code === 'SUC2');
  ok(dep && suc1 && suc2, 'Depósito y sucursales presentes');

  // ---------- Productos ----------
  console.log('[3] Productos');
  const stamp = Date.now();
  const prodBody = {
    code: `SMK-${stamp}`,
    barcode: `77${stamp}`.slice(0, 13),
    name: `Pintura Smoke Test ${stamp}`,
    brand: 'TestBrand',
    unit: 'UNIDAD',
    minStock: 5,
    cost: 1000,
  };
  const created = await api('POST', '/products', { token: T, body: prodBody });
  const productCreated = created.status === 201 && Number.isInteger(created.json?.id);
  ok(
    productCreated,
    `Producto creado (HTTP ${created.status}; respuesta=${JSON.stringify(created.json)})`
  );
  if (!productCreated) {
    throw new Error('Se detiene smoke: no se creó el producto; revisar la respuesta HTTP anterior antes de probar duplicados, detalle o entradas.');
  }
  const pid = created.json.id;
  const supplierCreated = await api('POST', '/suppliers', { token: T, body: { name: `Proveedor Smoke ${stamp}` } });
  const supplierId = supplierCreated.json?.id;
  ok(supplierCreated.status === 201 && supplierId, 'Proveedor maestro creado');

  const dup = await api('POST', '/products', { token: T, body: prodBody });
  ok(dup.status === 409, 'Rechaza código duplicado (409)');

  const stockBarcodeSearch = await api('GET', `/stock?q=${encodeURIComponent(prodBody.barcode)}&locationId=${suc1.id}&limit=30`, { token: T });
  const barcodeStockProduct = stockBarcodeSearch.json?.products?.find((p) => p.id === pid);
  ok(
    stockBarcodeSearch.status === 200 && barcodeStockProduct?.barcode === prodBody.barcode,
    'Stock devuelve el código de barras para la búsqueda de entregas'
  );
  const numericCode = String(stamp).slice(-7);
  const leadingZeroProduct = await api('POST', '/products', {
    token: T,
    body: {
      code: numericCode,
      barcode: `78${stamp}`.slice(0, 13),
      name: `Producto código con cero inicial Smoke ${stamp}`,
      unit: 'UNIDAD',
      minStock: 0,
    },
  });
  const leadingZeroSearch = await api('GET', `/stock?q=0${numericCode}&locationId=${suc1.id}&limit=30`, { token: T });
  ok(
    leadingZeroProduct.status === 201 &&
      leadingZeroSearch.status === 200 &&
      leadingZeroSearch.json?.products?.some((p) => p.id === leadingZeroProduct.json?.id),
    'Stock encuentra código numérico aunque falte el cero inicial'
  );

  const prodDetail = await api('GET', `/products/${pid}`, { token: T });
  const productStock = prodDetail.json?.stock;
  const productDetailOk = prodDetail.status === 200 && Array.isArray(productStock);
  ok(
    productDetailOk && productStock.length >= 4,
    `Detalle de producto muestra stock por ubicación (HTTP ${prodDetail.status}${productDetailOk ? `, ubicaciones=${productStock.length}` : `, respuesta=${JSON.stringify(prodDetail.json)}`})`
  );
  ok(
    productDetailOk && productStock.every((s) => Number(s.quantity) === 0),
    'Stock inicial en cero en todas las ubicaciones'
  );

  // ---------- Importación tolerante al formato ----------
  console.log('[3b] Importación con espacios, filas vacías y duplicados');
  const impCode = `SMKIMP-${stamp}`;
  const imp = await api('POST', '/products/import', {
    token: T,
    body: {
      updateExisting: false,
      rows: [
        { code: `  ${impCode}  `, name: `  Pintura   Importada   Test  `, brand: ' Marca X ' },   // espacios de relleno
        { code: '   ', name: '  ' },                                                              // fila vacía → ignorada
        { code: impCode, name: 'Duplicado en archivo' },                                          // duplicado → omitido
        { code: '', name: 'Producto sin código' },                                                // error
        { code: `COD3-${stamp}`, name: '' },                                                      // sin nombre → usa el código
      ],
    },
  });
  console.log('[3b] Respuesta importación:', JSON.stringify({ status: imp.status, body: imp.json }));
  ok(
    imp.status === 200 &&
      imp.json.created === 2 &&
      imp.json.skipped === 1 &&
      imp.json.duplicatesInFile === 1 &&
      imp.json.errors.length === 1,
    `Importación: creados=${imp.json.created}, ignoradas=${imp.json.skipped}, duplicados=${imp.json.duplicatesInFile}, errores=${imp.json.errors.length}`
  );
  const impCheckResponse = await api('GET', `/products?q=${encodeURIComponent(impCode)}`, { token: T });
  const impCheck = impCheckResponse.json ?? {};
  const impProd = impCheck.products?.find((p) => p.code === impCode) ?? impCheck.products?.[0];
  ok(
    impCheckResponse.status === 200 && impProd?.code === impCode,
    `Código normalizado (HTTP ${impCheckResponse.status}; producto=${JSON.stringify(impProd ?? null)})`
  );
  ok(
    impProd?.name === 'Pintura Importada Test',
    `Nombre normalizado (esperado="Pintura Importada Test"; recibido=${JSON.stringify(impProd?.name ?? null)})`
  );
  const imp2Response = await api('GET', `/products?q=${encodeURIComponent(`COD3-${stamp}`)}`, { token: T });
  const imp2 = imp2Response.json ?? {};
  const fallbackProduct = imp2.products?.find((p) => p.code === `COD3-${stamp}`) ?? imp2.products?.[0];
  ok(
    imp2Response.status === 200 && fallbackProduct?.name === `COD3-${stamp}`,
    `Fila sin nombre usa el código como nombre (HTTP ${imp2Response.status}; producto=${JSON.stringify(fallbackProduct ?? null)})`
  );

  // ---------- Entrada ----------
  console.log('[4] Entrada de mercadería');
  const entry = await api('POST', '/entries', {
    token: T,
    body: { locationId: dep.id, type: 'COMPRA', supplierId, items: [{ productId: pid, quantity: 100, unitCost: 1000 }] },
  });
  const entryCreated = entry.status === 201 && typeof entry.json?.id === 'number' && typeof entry.json?.number === 'string';
  ok(
    entryCreated,
    `Entrada borrador creada (HTTP ${entry.status}; respuesta=${JSON.stringify(entry.json)})`
  );
  if (!entryCreated) {
    throw new Error('Se detiene smoke: no se creó la entrada; no se deben ejecutar confirmación ni consultas dependientes.');
  }
  const linksBeforeConfirm = await api('GET', `/products/${pid}/suppliers`, { token: T });
  ok(linksBeforeConfirm.status === 200 && !linksBeforeConfirm.json.suppliers.some((s) => s.id === supplierId), 'La compra en borrador todavía no asocia el proveedor al producto');
  // Confirmar con el encargado (segregación de funciones: admin no puede confirmar su propia entrada)
  const entryConfirm = await api('POST', `/entries/${entry.json.id}/confirm`, { token: TE });
  ok(entryConfirm.status === 200, `Entrada confirmada por encargado`);
  const linksAfterConfirm = await api('GET', `/products/${pid}/suppliers`, { token: T });
  ok(linksAfterConfirm.status === 200 && linksAfterConfirm.json.suppliers.some((s) => s.id === supplierId), 'La compra confirmada asocia el proveedor al producto');

  const afterEntry = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  const depQty = Number(afterEntry.find((s) => s.location_id === dep.id)?.quantity ?? -1);
  ok(depQty === 100, 'Stock del depósito = 100 luego de la entrada');

  // ---------- Entrega: borrador NO descuenta ----------
  console.log('[5] Entrega de mercadería');
  const draft = await api('POST', '/deliveries', {
    token: T,
    body: { locationId: dep.id, invoiceNumber: '0001-00012345', items: [{ productId: pid, quantity: 3, requestedQuantity: 8 }] },
  });
  ok(draft.status === 201 && draft.json.number.startsWith('E-'), `Borrador ${draft.json?.number} creado`);

  let stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === dep.id)?.quantity) === 100, 'El borrador NO descuenta stock');

  const confirm = await api('POST', `/deliveries/${draft.json.id}/confirm`, { token: TE });
  ok(confirm.status === 200, `Entrega confirmada por encargado (HTTP ${confirm.status}; respuesta=${JSON.stringify(confirm.json)})`);

  stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === dep.id)?.quantity) === 97, 'Confirmación descontó 3 (de 8 facturadas, entregar 3)');

  const doubleConfirm = await api('POST', `/deliveries/${draft.json.id}/confirm`, { token: TE });
  ok(doubleConfirm.status === 409, 'Doble confirmación bloqueada (409)');

  stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === dep.id)?.quantity) === 97, 'Doble confirmación NO volvió a descontar');

  // ---------- Entrega sin stock suficiente ----------
  // Crear el borrador con ADMIN (ENCARGADO no tiene deliveries.write) y
  // confirmar con ENCARGADO (deliveries.confirm): así se prueba la regla
  // de stock y no se confunde con un rechazo de permisos al crear.
  const noStockDraft = await api('POST', '/deliveries', {
    token: T,
    body: { locationId: dep.id, invoiceNumber: '0001-99999999', items: [{ productId: pid, quantity: 99999 }] },
  });
  ok(noStockDraft.status === 201, `Borrador sin stock creado (HTTP ${noStockDraft.status}; respuesta=${JSON.stringify(noStockDraft.json)})`);
  const tooMuch = noStockDraft.status === 201
    ? await api('POST', `/deliveries/${noStockDraft.json.id}/confirm`, { token: TE })
    : { status: noStockDraft.status, json: noStockDraft.json };
  ok(tooMuch.status === 409, `Entrega sin stock devuelta como conflicto (HTTP ${tooMuch.status}; respuesta=${JSON.stringify(tooMuch.json)})`);

  // ---------- Transferencia ----------
  console.log('[6] Transferencia entre ubicaciones');
  const transfer = await api('POST', '/transfers', {
    token: T,
    body: { originLocationId: dep.id, destinationLocationId: suc1.id, items: [{ productId: pid, quantity: 20 }] },
  });
  ok(transfer.status === 201 && transfer.json.number.startsWith('T-') && transfer.json.status === 'PENDIENTE_DESPACHO', `Transferencia ${transfer.json?.number} creada pendiente de despacho (HTTP ${transfer.status}; respuesta=${JSON.stringify(transfer.json)})`);

  // Crear la solicitud no descuenta stock: el movimiento físico sucede al despachar.
  stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === dep.id)?.quantity) === 97, 'Crear transferencia NO descuenta el origen');
  ok(Number(stockNow.find((s) => s.location_id === suc1.id)?.quantity) === 0, 'Destino sin stock antes del despacho');

  const dispatch = await api('POST', `/transfers/${transfer.json.id}/dispatch`, { token: TE });
  ok(dispatch.status === 200 && dispatch.json.status === 'EN_TRANSITO', `Despacho descontó stock y pasó a tránsito (HTTP ${dispatch.status}; respuesta=${JSON.stringify(dispatch.json)})`);

  stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === dep.id)?.quantity) === 77, 'Origen descontó 20 al despachar');
  ok(Number(stockNow.find((s) => s.location_id === suc1.id)?.quantity) === 0, 'Destino NO tiene stock aún (en tránsito)');

  const tDetail = (await api('GET', `/transfers/${transfer.json.id}`, { token: T })).json.transfer;
  ok(tDetail.status === 'EN_TRANSITO', 'Estado EN_TRANSITO');

  const receive = await api('POST', `/transfers/${transfer.json.id}/receive`, {
    token: TR,
    body: { items: [{ itemId: tDetail.items[0].id, quantityReceived: 15 }] },
  });
  ok(receive.status === 200 && receive.json.status === 'RECIBIDO_CON_DIF', `Recepción parcial registrada (HTTP ${receive.status}; respuesta=${JSON.stringify(receive.json)})`);

  stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === suc1.id)?.quantity) === 15, 'Sucursal 1 recibió 15');
  ok(Number(stockNow.find((s) => s.location_id === suc2.id)?.quantity) === 0, 'Sucursal 2 sigue en cero (stocks independientes)');

  const secondReceive = await api('POST', `/transfers/${transfer.json.id}/receive`, {
    token: TR,
    body: { items: [{ itemId: tDetail.items[0].id, quantityReceived: 5 }] },
  });
  ok(secondReceive.status === 200 && secondReceive.json.status === 'RECIBIDO', `Segunda recepción acumulativa completa la transferencia (HTTP ${secondReceive.status}; respuesta=${JSON.stringify(secondReceive.json)})`);

  stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === suc1.id)?.quantity) === 20, 'Destino acumula 15 + 5 sin sobrescribir ni duplicar');

  const doubleReceive = await api('POST', `/transfers/${transfer.json.id}/receive`, {
    token: TE,
    body: { items: [{ itemId: tDetail.items[0].id, quantityReceived: 1 }] },
  });
  ok(doubleReceive.status === 409, 'Recepción posterior al cierre bloqueada (409)');

  // ---------- Inventario físico ----------
  console.log('[7] Inventario físico');
  const count = await api('POST', '/counts', { token: T, body: { locationId: suc1.id, notes: 'Recuento smoke' } });
  ok(count.status === 201 && count.json.number.startsWith('INV-'), `Inventario ${count.json?.number} creado`);
  const cDetail = (await api('GET', `/counts/${count.json.id}`, { token: T })).json.count;
  const cItem = cDetail.items.find((i) => i.product_id === pid);
  ok(Number(cItem.system_quantity) === 20, 'Snapshot del sistema correcto (20)');

  await api('POST', `/counts/${count.json.id}/items`, { token: T, body: { items: [{ itemId: cItem.id, countedQuantity: 19 }] } });
  const applied = await api('POST', `/counts/${count.json.id}/apply`, { token: TE, body: { reason: 'Diferencia de recuento físico' } });
  ok(applied.status === 200 && applied.json.adjustments === 1, 'Ajuste aplicado (1 producto)');

  stockNow = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(stockNow.find((s) => s.location_id === suc1.id)?.quantity) === 19, 'Stock ajustado a lo contado (19)');

  // ---------- Movimientos ----------
  console.log('[8] Historial de movimientos');
  const movs = (await api('GET', `/movements?productId=${pid}&pageSize=100`, { token: T })).json;
  ok(movs.total === 6, `Historial completo y consistente (${movs.total} movimientos)`);
  const last = movs.movements[0];
  ok(last.type === 'AJUSTE_NEG' && Number(last.balance_before) === 20 && Number(last.balance_after) === 19, 'Último movimiento: ajuste con saldo anterior y posterior');

  // ---------- Entrega pendiente: reserva sin descontar hasta efectivizar ----------
  console.log('[8b] Entrega pendiente');
  const pendingDraft = await api('POST', '/deliveries', {
    token: T,
    body: {
      locationId: dep.id,
      invoiceNumber: '0001-PEND-0001',
      pendingDelivery: true,
      items: [{ productId: pid, quantity: 2 }],
    },
  });
  ok(pendingDraft.status === 201, 'Entrega pendiente creada');
  const beforePendingConfirm = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  const depBeforePendingConfirm = Number(beforePendingConfirm.find((s) => s.location_id === dep.id)?.quantity);
  ok(depBeforePendingConfirm === 77, 'La reserva no descuenta stock físico antes de la entrega efectiva');
  const pendingConfirm = await api('POST', `/deliveries/${pendingDraft.json.id}/confirm`, { token: TE });
  ok(pendingConfirm.status === 200, 'Entrega pendiente efectivizada correctamente');
  const afterPendingConfirm = (await api('GET', `/products/${pid}`, { token: T })).json.stock;
  ok(Number(afterPendingConfirm.find((s) => s.location_id === dep.id)?.quantity) === 75, 'El stock se descuenta al efectivizar la entrega pendiente');
  const pendingDoubleConfirm = await api('POST', `/deliveries/${pendingDraft.json.id}/confirm`, { token: TE });
  ok(pendingDoubleConfirm.status === 409, 'La entrega pendiente no puede efectivizarse dos veces');

  // ---------- Validación de permisos ----------
  console.log('[9] Permisos');
  // Crear (o reactivar) usuario empleado para la prueba
  try {
    await api('POST', '/users', {
      token: T,
      body: { username: 'empleado_smoke', fullName: 'Empleado Smoke', role: 'EMPLEADO', password: 'empleado123' },
    });
  } catch { /* ya existe */ }
  const usersList = await api('GET', '/users', { token: T });
  const emp = usersList.json.users.find((u) => u.username === 'empleado_smoke');
  if (emp && !emp.is_active) {
    await api('PUT', `/users/${emp.id}`, { token: T, body: { isActive: true } });
  }
  const empLogin = await api('POST', '/auth/login', {
    body: { username: 'empleado_smoke', password: 'empleado123' },
  });
  if (empLogin.status === 200) {
    const empCreateUser = await api('POST', '/users', {
      token: empLogin.json.token,
      body: { username: 'x_test', fullName: 'X', role: 'ADMIN', password: '123456' },
    });
    ok(empCreateUser.status === 403, 'Empleado NO puede crear usuarios (403)');
    const empEntry = await api('POST', '/entries?confirm=true', {
      token: empLogin.json.token,
      body: { locationId: dep.id, type: 'COMPRA', items: [{ productId: pid, quantity: 1 }] },
    });
    ok(empEntry.status === 403, 'Empleado NO puede registrar entradas (403)');
    const empDelivery = await api('POST', '/deliveries', {
      token: empLogin.json.token,
      body: { locationId: dep.id, invoiceNumber: '0001-99999998', items: [{ productId: pid, quantity: 1 }] },
    });
    ok(empDelivery.status === 201, 'Empleado SÍ puede registrar entregas');
  } else {
    console.log('  (usuario empleado_smoke no existe: crealo desde la app para probar permisos)');
  }

  // ---------- Dashboard y reportes ----------
  console.log('[10] Dashboard y reportes');
  const dash = (await api('GET', '/dashboard/summary', { token: T })).json;
  ok(dash.activeProducts >= 1 && typeof dash.inventoryValue === 'number', 'Dashboard con datos reales');
  ok(Array.isArray(dash.series) && dash.series.length >= 14, 'Serie temporal de entradas/salidas');
  ok(
    dash.stockInsights &&
    Array.isArray(dash.stockInsights.lowStockItems) &&
    Array.isArray(dash.stockInsights.outOfStockItems) &&
    Array.isArray(dash.stockInsights.purchaseSuggestions) &&
    Array.isArray(dash.stockInsights.topProducts) &&
    Array.isArray(dash.stockInsights.lowRotation) &&
    Number.isFinite(dash.stockInsights.stockoutRate),
    'Dashboard devuelve todos los indicadores de inventario y rotación'
  );
  ok(
    Number.isFinite(dash.stockInsights.stockoutEvents) &&
    Number.isFinite(dash.stockInsights.requestedLines) &&
    dash.stockInsights.stockoutRate >= 0 &&
    dash.stockInsights.stockoutRate <= 100,
    'Tasa de rotura dentro de rango y con contadores numéricos'
  );
  const dashByLocation = (await api('GET', `/dashboard/summary?locationId=${dep.id}&days=30`, { token: T })).json;
  ok(
    dashByLocation.stockInsights &&
    Number.isFinite(dashByLocation.stockInsights.stockoutRate),
    'Indicadores del dashboard responden al filtro por ubicación'
  );
  const rep = (await api('GET', '/reports/stock-by-location', { token: T })).json;
  ok(Array.isArray(rep.rows) && rep.rows.length > 0, 'Reporte stock por ubicación');

  console.log(`\n== RESULTADO: ${passed} OK, ${failed} FALLIDOS ==\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error('ERROR:', e); process.exit(1); });
