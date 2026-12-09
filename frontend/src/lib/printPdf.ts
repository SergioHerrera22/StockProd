type Html2PdfWorker = {
  set(options: Record<string, unknown>): Html2PdfWorker;
  from(element: HTMLElement): Html2PdfWorker;
  outputPdf(type: 'blob'): Promise<Blob>;
};

type Html2PdfFactory = () => Html2PdfWorker;

declare global {
  interface Window {
    html2pdf?: Html2PdfFactory;
  }
}

let libraryPromise: Promise<Html2PdfFactory> | null = null;

function loadHtml2Pdf(): Promise<Html2PdfFactory> {
  if (window.html2pdf) return Promise.resolve(window.html2pdf);
  if (libraryPromise) return libraryPromise;

  libraryPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-html2pdf]');
    const script = existing ?? document.createElement('script');
    const fail = () => {
      libraryPromise = null;
      reject(new Error('No se pudo cargar el generador PDF. Revisá la conexión e intentá nuevamente.'));
    };
    script.addEventListener('load', () => {
      if (window.html2pdf) resolve(window.html2pdf);
      else fail();
    }, { once: true });
    script.addEventListener('error', fail, { once: true });
    if (!existing) {
      script.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.3/html2pdf.bundle.min.js';
      script.async = true;
      script.dataset.html2pdf = 'true';
      document.head.appendChild(script);
    }
  });

  return libraryPromise;
}

/**
 * Convierte exclusivamente el bloque .print-area en un PDF real y lo abre
 * en una pestaña nueva. No utiliza window.print() ni imprime la interfaz.
 */
export async function openPrintPdf(
  filename: string,
  selector = '.print-area',
): Promise<void> {
  const pdfWindow = window.open('', '_blank');
  if (!pdfWindow) {
    throw new Error('El navegador bloqueó la pestaña del PDF. Permití las ventanas emergentes para StockProd.');
  }

  pdfWindow.document.open();
  pdfWindow.document.write(
    '<!doctype html><html lang="es"><meta charset="utf-8"><title>Generando PDF…</title><body style="font:14px Arial,sans-serif;padding:32px;color:#334155"><h2>Generando PDF…</h2><p>Preparando el documento para abrirlo.</p></body></html>',
  );
  pdfWindow.document.close();

  let staging: HTMLDivElement | null = null;
  try {
    const source = document.querySelector<HTMLElement>(selector);
    if (!source) throw new Error('No se encontró el contenido que se debe convertir a PDF.');

    const html2pdf = await loadHtml2Pdf();
    const clone = source.cloneNode(true) as HTMLElement;

    clone.querySelectorAll('.no-print, [data-html2canvas-ignore="true"]').forEach((node) => node.remove());
    clone.classList.remove('hidden');
    clone.style.display = 'block';
    clone.style.visibility = 'visible';
    clone.style.position = 'static';
    clone.style.width = '190mm';
    clone.style.maxWidth = '190mm';
    clone.style.maxHeight = 'none';
    clone.style.height = 'auto';
    clone.style.overflow = 'visible';
    clone.style.transform = 'none';
    clone.style.margin = '0';
    clone.style.background = '#ffffff';
    clone.style.color = '#0f172a';
    clone.style.boxSizing = 'border-box';

    clone.querySelectorAll<HTMLElement>('.hidden').forEach((node) => {
      node.classList.remove('hidden');
      node.style.display = '';
    });
    clone.querySelectorAll<HTMLElement>('[style*="display: none"]').forEach((node) => {
      node.style.display = '';
    });

    staging = document.createElement('div');
    staging.setAttribute('aria-hidden', 'true');
    staging.style.position = 'fixed';
    staging.style.top = '0';
    staging.style.left = '0';
    staging.style.width = '190mm';
    staging.style.padding = '0';
    staging.style.margin = '0';
    staging.style.background = '#ffffff';
    staging.style.zIndex = '2147483647';
    staging.style.pointerEvents = 'none';
    staging.appendChild(clone);
    document.body.appendChild(staging);

    const blob = await html2pdf()
      .set({
        filename,
        margin: [8, 8, 10, 8],
        image: { type: 'jpeg', quality: 0.96 },
        html2canvas: {
          scale: 1.5,
          useCORS: true,
          backgroundColor: '#ffffff',
          logging: false,
          scrollX: 0,
          scrollY: 0,
          windowWidth: Math.max(clone.scrollWidth, 794),
        },
        jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait', compress: true },
        pagebreak: {
          mode: ['css', 'legacy'],
          avoid: ['tr', '.print-item', 'thead'],
        },
      })
      .from(clone)
      .outputPdf('blob');

    if (!(blob instanceof Blob) || blob.size < 500) {
      throw new Error('El PDF generado está vacío. No se abrió el documento.');
    }

    const pdfUrl = URL.createObjectURL(blob);
    pdfWindow.document.title = filename;
    pdfWindow.addEventListener('pagehide', () => URL.revokeObjectURL(pdfUrl), { once: true });
    pdfWindow.location.replace(pdfUrl);
  } catch (error) {
    pdfWindow.document.open();
    pdfWindow.document.write(
      '<!doctype html><html lang="es"><meta charset="utf-8"><title>Error al generar PDF</title><body style="font:14px Arial,sans-serif;padding:32px;color:#991b1b"><h2>No se pudo generar el PDF</h2><p>' +
        String(error instanceof Error ? error.message : error).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c)) +
        '</p><p>Cerrá esta pestaña y volvé a intentarlo.</p></body></html>',
    );
    pdfWindow.document.close();
    throw error;
  } finally {
    staging?.remove();
  }
}
