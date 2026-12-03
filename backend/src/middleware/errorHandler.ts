import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { ApiError } from '../lib/errors';
import { logger } from '../lib/logger';
import { config } from '../config/env';

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
    }));
    const firstMessage = err.issues[0]?.message;
    return res.status(400).json({
      error: firstMessage ? `Revisá los datos ingresados: ${firstMessage}` : 'Revisá los datos ingresados e intentá nuevamente.',
      details,
    });
  }

  const anyErr = err as {
    code?: string; detail?: string; constraint?: string; column?: string; table?: string;
    message?: string; type?: string; status?: number; statusCode?: number;
  };

  // Un cuerpo demasiado grande es un error del cliente, no un fallo interno.
  if (anyErr?.type === 'entity.too.large' || anyErr?.status === 413 || anyErr?.statusCode === 413) {
    return res.status(413).json({ error: 'El archivo o lote es demasiado grande. Dividí la carga e intentá nuevamente.' });
  }

  // Las restricciones de PostgreSQL se traducen a mensajes funcionales.
  // Los nombres de tablas, columnas y constraints quedan únicamente en los logs.
  if (anyErr?.code === '23505') {
    return res.status(409).json({
      error: 'Ya existe un registro con esos datos. Revisá la información e intentá nuevamente.',
    });
  }
  if (anyErr?.code === '23503') {
    return res.status(409).json({
      error: 'No se pudo guardar porque falta un dato relacionado o ya no está disponible. Actualizá la pantalla e intentá nuevamente.',
    });
  }
  if (anyErr?.code === '23514') {
    const message = anyErr.constraint === 'merchandise_request_items_quantity_requested_check'
      ? 'El pedido debe sumar al menos 3 unidades en total. Revisá las cantidades de los productos e intentá nuevamente.'
      : 'Una de las cantidades o los datos ingresados no cumple las condiciones permitidas. Revisá el formulario e intentá nuevamente.';
    logger.warn(`Validación de base de datos rechazada en ${req.method} ${req.originalUrl} [constraint=${anyErr.constraint ?? 'desconocida'}]`);
    return res.status(400).json({ error: message });
  }
  if (anyErr?.code === '23P01') {
    return res.status(409).json({ error: 'Operacion excluyente: el registro ya fue procesado' });
  }
  if (anyErr?.code === '23502') {
    const campo = anyErr.column ? ` de "${anyErr.column}"` : '';
    const tabla = anyErr.table ? ` en "${anyErr.table}"` : '';
    return res.status(400).json({
      error: 'Falta completar un dato obligatorio. Revisá el formulario e intentá nuevamente.',
    });
  }

  const dbg = [
    anyErr?.code ? `code=${anyErr.code}` : null,
    anyErr?.constraint ? `constraint=${anyErr.constraint}` : null,
    anyErr?.table ? `table=${anyErr.table}` : null,
    anyErr?.column ? `column=${anyErr.column}` : null,
    anyErr?.detail ? `detail=${anyErr.detail}` : null,
  ].filter(Boolean).join(' ');
  logger.error(
    `Error no manejado en ${req.method} ${req.originalUrl}: ${anyErr?.message ?? err}` +
      (dbg ? ` [${dbg}]` : ''),
    err instanceof Error ? err.stack : undefined
  );
  return res.status(500).json({
    error: 'Error interno del servidor',
    ...(config.isProd ? {} : { detail: anyErr?.message }),
  });
}

/** Envuelve handlers async para que los errores lleguen al errorHandler. */
export function asyncH(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };
}
