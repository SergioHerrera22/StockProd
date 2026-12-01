import { useMemo, useState } from 'react';
import { Button, Card, Textarea } from './ui';

export interface DeliveryImageRow {
  code: string;
  description: string;
  quantity: number;
  confidence: number;
}

interface Props {
  onImport: (rows: DeliveryImageRow[]) => Promise<void> | void;
  disabled?: boolean;
}

/**
 * Importador manual de texto copiado desde Tiempo Gestión.
 * La primera palabra de cada línea es el código; el resto es descripción.
 * No intenta inferir cantidades a partir de números que formen parte del texto.
 */
export function DeliveryImageImport({ onImport, disabled = false }: Props) {
  const [source, setSource] = useState('');
  const [adding, setAdding] = useState(false);
  const rows = useMemo<DeliveryImageRow[]>(() => source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const separator = line.search(/\s/);
      const code = separator < 0 ? line : line.slice(0, separator);
      const description = separator < 0 ? '' : line.slice(separator).trim();
      return { code, description, quantity: 1, confidence: 100 };
    })
    .filter((row) => row.code.length > 0), [source]);

  async function confirmImport() {
    if (!rows.length || disabled) return;
    setAdding(true);
    try {
      await onImport(rows);
      setSource('');
    } finally {
      setAdding(false);
    }
  }

  return (
    <Card className="mb-4 border-dashed border-indigo-200 bg-indigo-50/40 p-4">
      <div className="mb-3">
        <h3 className="text-sm font-semibold text-slate-800">Importar productos desde texto</h3>
        <p className="mt-1 text-xs text-slate-500">
          Pegá el texto copiado desde Tiempo Gestión. Se toma la primera palabra como código y todo lo que sigue como descripción. La cantidad inicial será 1 y podrás modificarla en la entrega.
        </p>
      </div>
      <Textarea
        rows={5}
        value={source}
        onChange={(event) => setSource(event.target.value)}
        placeholder={'67755-1 {ROBERLO 02136 2:1 HS TL\n543.860-0.75 FARBEN BARNIZ PU BICOMP 5:\n66254430968-1 TEKBOND CINTA DE EMBALAR 4'}
        disabled={disabled || adding}
      />
      {rows.length > 0 && (
        <div className="mt-3 overflow-hidden rounded-lg border border-slate-200 bg-white">
          <div className="border-b border-slate-100 px-3 py-2 text-sm font-semibold text-slate-700">
            Revisión manual · {rows.length} línea(s)
          </div>
          <div className="max-h-56 overflow-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-50 text-left text-slate-500">
                <tr>
                  <th className="px-3 py-2">Código</th>
                  <th className="px-3 py-2">Descripción</th>
                  <th className="px-3 py-2 text-right">Cantidad inicial</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={index} className="border-t border-slate-100">
                    <td className="px-3 py-2 font-mono font-semibold">{row.code}</td>
                    <td className="px-3 py-2">{row.description || '—'}</td>
                    <td className="px-3 py-2 text-right font-semibold">1</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="secondary" disabled={!source || adding} onClick={() => setSource('')}>Limpiar</Button>
        <Button size="sm" disabled={!rows.length || disabled} loading={adding} onClick={() => void confirmImport()}>
          Revisar e incorporar ({rows.length})
        </Button>
      </div>
    </Card>
  );
}
