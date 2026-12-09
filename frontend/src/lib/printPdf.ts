/**
 * Abre el contenido imprimible en una pestaña independiente.
 * El navegador genera el PDF mediante "Guardar como PDF"; no depende de CDN
 * ni de librerías descargadas en tiempo de ejecución.
 */
export async function openPrintPdf(
  filename: string,
  selector = '.print-area',
): Promise<void> {
  const printWindow = window.open('', '_blank');
  if (!printWindow) {
    window.alert('El navegador bloqueó la pestaña del documento. Permití las ventanas emergentes para StockProd.');
    return;
  }

  const source = document.querySelector<HTMLElement>(selector);
  if (!source) {
    printWindow.document.write('<!doctype html><html lang="es"><meta charset="utf-8"><title>Error</title><body><p>No se encontró el contenido que se debe imprimir.</p></body></html>');
    printWindow.document.close();
    return;
  }

  const clone = source.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.no-print, [data-html2canvas-ignore="true"]').forEach((node) => node.remove());
  clone.classList.remove('hidden');
  clone.querySelectorAll<HTMLElement>('.hidden').forEach((node) => {
    node.classList.remove('hidden');
    node.style.display = '';
  });
  clone.querySelectorAll<HTMLElement>('[style*="display: none"]').forEach((node) => {
    node.style.display = '';
  });

  const stylesheetLinks = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
    .map((link) => `<link rel="stylesheet" href="${link.href}">`)
    .join('');
  const inlineStyles = Array.from(document.querySelectorAll<HTMLStyleElement>('style'))
    .map((style) => style.outerHTML)
    .join('');

  printWindow.document.open();
  printWindow.document.write(`<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(filename)}</title>
${stylesheetLinks}
${inlineStyles}
<style>
@page { size: A4 portrait; margin: 8mm; }
html, body { background: #fff !important; margin: 0 !important; padding: 0 !important; }
body { color: #0f172a; }
#stock-print-root { width: 100%; max-width: 100%; margin: 0; padding: 0; }
#stock-print-root > * { max-width: 100%; }
.no-print, [data-html2canvas-ignore="true"] { display: none !important; }
@media print {
  html, body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  tr, .print-item { break-inside: avoid; page-break-inside: avoid; }
  thead { display: table-header-group; }
}
</style>
</head>
<body><main id="stock-print-root"></main></body>
</html>`);
  const root = printWindow.document.getElementById('stock-print-root');
  if (root) root.appendChild(clone);
  printWindow.document.close();

  const printWhenReady = async () => {
    try {
      await Promise.all(Array.from(printWindow.document.images).map((image) => {
        if (image.complete) return Promise.resolve();
        return new Promise<void>((resolve) => {
          image.addEventListener('load', () => resolve(), { once: true });
          image.addEventListener('error', () => resolve(), { once: true });
        });
      }));
      if ('fonts' in printWindow.document) await printWindow.document.fonts.ready;
    } catch {
      // Una imagen o fuente externa fallida no debe impedir abrir la impresión.
    }
    printWindow.focus();
    printWindow.print();
  };

  printWindow.addEventListener('load', () => { void printWhenReady(); }, { once: true });
  if (printWindow.document.readyState === 'complete') {
    window.setTimeout(() => { void printWhenReady(); }, 250);
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] ?? char);
}
