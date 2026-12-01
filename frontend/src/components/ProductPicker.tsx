import { useEffect, useRef, useState } from 'react';
import { api, qs } from '../lib/api';
import { fmtQty } from '../lib/format';
import { availableOf, type StockRow } from '../types';
import { Badge, Button, Input, Modal, Spinner } from './ui';

/**
 * Selector compartido de productos. En modo individual conserva el contrato
 * anterior; en modo múltiple permite acumular varios resultados y confirmar juntos.
 */
export function ProductPicker({ open, onClose, locationId, onPick, multiple = false, onPickMany }: {
  open: boolean;
  onClose: () => void;
  locationId?: number | null;
  onPick: (p: StockRow) => void;
  multiple?: boolean;
  onPickMany?: (products: StockRow[]) => void;
}) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<StockRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [selected, setSelected] = useState<Record<number, StockRow>>({});
  const requestId = useRef(0);

  useEffect(() => {
    if (!open) {
      setQ('');
      setRows([]);
      setSearched(false);
      setSelected({});
      requestId.current += 1;
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const currentRequest = ++requestId.current;
    const term = q.trim();
    if (!term) {
      setRows([]);
      setSearched(false);
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        const res = await api<{ products: StockRow[] }>(`/stock${qs({ q: term, locationId, limit: 30 })}`);
        if (currentRequest !== requestId.current) return;
        setRows(res.products);
        setSearched(true);
      } catch {
        if (currentRequest === requestId.current) {
          setRows([]);
          setSearched(true);
        }
      } finally {
        if (currentRequest === requestId.current) setLoading(false);
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [q, open, locationId]);

  function toggle(product: StockRow) {
    setSelected((current) => {
      const next = { ...current };
      if (next[product.id]) delete next[product.id];
      else next[product.id] = product;
      return next;
    });
  }

  function confirmSelection() {
    const products = Object.values(selected);
    if (!products.length) return;
    if (onPickMany) onPickMany(products);
    else products.forEach(onPick);
    onClose();
  }

  return (
    <Modal open={open} onClose={onClose} title={multiple ? 'Seleccionar productos' : 'Buscar producto'} width="lg">
      <Input
        autoFocus
        placeholder="Nombre, código, marca o código de barras…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      {multiple && (
        <div className="mt-2 flex items-center justify-between text-xs text-slate-500">
          <span>Podés marcar varios productos de los resultados</span>
          <strong>{Object.keys(selected).length} seleccionado(s)</strong>
        </div>
      )}
      <div className="mt-3 max-h-[50vh] divide-y divide-slate-100 overflow-y-auto">
        {loading && <div className="flex justify-center py-6"><Spinner /></div>}
        {!loading && rows.map((p) => {
          const isSelected = Boolean(selected[p.id]);
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={multiple ? isSelected : undefined}
              className={`flex w-full items-center justify-between gap-3 px-2 py-2.5 text-left hover:bg-brand-50/60 ${isSelected ? 'bg-brand-50' : ''}`}
              onClick={() => {
                if (multiple) toggle(p);
                else { onPick(p); onClose(); }
              }}
            >
              <div className="flex min-w-0 items-center gap-2">
                {multiple && (
                  <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border text-xs ${isSelected ? 'border-brand-600 bg-brand-600 text-white' : 'border-slate-300'}`}>
                    {isSelected ? '✓' : ''}
                  </span>
                )}
                <div className="min-w-0">
                  <div className="truncate font-medium text-slate-700">{p.name}</div>
                  <div className="text-xs text-slate-400">{p.code}{p.brand ? ` · ${p.brand}` : ''}</div>
                </div>
              </div>
              <Badge color={availableOf(p) <= 0 ? 'red' : availableOf(p) <= Number(p.min_stock) ? 'amber' : 'green'}>
                {fmtQty(availableOf(p))} {p.unit?.toLowerCase()}
              </Badge>
            </button>
          );
        })}
        {!loading && searched && rows.length === 0 && (
          <p className="py-6 text-center text-sm text-slate-400">No se encontraron productos para “{q}”</p>
        )}
        {!searched && !loading && (
          <p className="py-6 text-center text-sm text-slate-400">Escribí para buscar…</p>
        )}
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>Cerrar</Button>
        {multiple && (
          <Button onClick={confirmSelection} disabled={Object.keys(selected).length === 0}>
            Agregar seleccionados ({Object.keys(selected).length})
          </Button>
        )}
      </div>
    </Modal>
  );
}
