import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { query, withTx } from '../../db/pool';
import { ApiError } from '../../lib/errors';
import { asyncH } from '../../middleware/errorHandler';
import { authRequired, requirePerm } from '../../middleware/auth';
import { writeAudit } from '../../services/audit.service';
import { pathId } from '../../lib/pagination';

const router = Router();
router.use(authRequired);

const userSchema = z.object({
  username: z.string().min(3).max(60).regex(/^[a-zA-Z0-9._-]+$/, 'Solo letras, numeros, punto, guion y guion bajo'),
  fullName: z.string().min(3).max(120),
  role: z.enum(['ADMIN', 'ENCARGADO', 'EMPLEADO', 'TRANSPORTE']),
  defaultLocationId: z.number().int().positive().nullable().optional(),
  allowedLocationIds: z.array(z.number().int().positive()).max(100).optional(),
  password: z.string().min(6).max(100).optional(),
  isActive: z.boolean().optional(),
  restrictToLocation: z.boolean().optional(),
  permissions: z.array(z.string()).max(100).nullable().optional(),
});

function validateRestriction(data: { restrictToLocation?: boolean; defaultLocationId?: number | null }) {
  if (data.restrictToLocation && !data.defaultLocationId) {
    throw ApiError.badRequest('Para restringir por ubicación primero asigná la ubicación habitual');
  }
}

function validateLocationScope(data: { defaultLocationId?: number | null; allowedLocationIds?: number[] }) {
  if (data.allowedLocationIds?.length && data.defaultLocationId && !data.allowedLocationIds.includes(data.defaultLocationId)) {
    throw ApiError.badRequest('La ubicación habitual debe estar incluida entre las ubicaciones autorizadas.');
  }
}

async function validateAllowedLocations(c: PoolClient, ids?: number[]) {
  if (!ids?.length) return;
  const unique = [...new Set(ids)];
  const result = await c.query('SELECT id FROM locations WHERE id = ANY($1::int[]) AND is_active = true', [unique]);
  if (result.rows.length !== unique.length) {
    throw ApiError.badRequest('Una o más ubicaciones autorizadas no existen o están inactivas.');
  }
}

router.get(
  '/',
  requirePerm('users.manage'),
  asyncH(async (_req, res) => {
    const r = await query(
      `SELECT u.id, u.username, u.full_name, u.role_code, u.default_location_id,
              l.name AS location_name, u.is_active, u.restrict_to_location, u.allowed_location_ids, u.permissions, u.last_login_at, u.created_at
       FROM users u
       LEFT JOIN locations l ON l.id = u.default_location_id
       ORDER BY u.username`
    );
    res.json({ users: r.rows });
  })
);

router.post(
  '/',
  requirePerm('users.manage'),
  asyncH(async (req, res) => {
    const data = userSchema.parse(req.body);
    if (!data.password) throw ApiError.badRequest('La contraseña inicial es obligatoria');
    const hash = await bcrypt.hash(data.password, 10);

    const created = await withTx(async (c) => {
      validateRestriction(data);
      validateLocationScope(data);
      await validateAllowedLocations(c, data.allowedLocationIds);
      const r = await c.query<{ id: number }>(
        `INSERT INTO users (username, password_hash, full_name, role_code, default_location_id, restrict_to_location, allowed_location_ids, permissions)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [data.username, hash, data.fullName, data.role, data.defaultLocationId ?? null, data.restrictToLocation ?? false, data.allowedLocationIds ?? [], data.permissions == null ? null : JSON.stringify(data.permissions)]
      );
      await writeAudit(c, {
        userId: req.user!.id, action: 'USER_CREATE', entity: 'user',
        entityId: r.rows[0].id, details: { username: data.username, role: data.role }, ip: req.ip,
      });
      return r.rows[0].id;
    });

    res.status(201).json({ id: created });
  })
);

router.put(
  '/:id',
  requirePerm('users.manage'),
  asyncH(async (req, res) => {
    const id = pathId(req.params.id);
    const data = userSchema.partial().parse(req.body);
    if (data.password) throw ApiError.badRequest('Usa la opcion de restablecer contraseña');

    const current = await query<{ id: number; default_location_id: number | null; restrict_to_location: boolean; allowed_location_ids: number[] }>(
      'SELECT id, default_location_id, restrict_to_location, allowed_location_ids FROM users WHERE id = $1', [id]
    );
    const existing = current.rows[0];
    if (!existing) throw ApiError.notFound('Usuario no encontrado');

    const nextDefaultLocationId = data.defaultLocationId === undefined ? existing.default_location_id : data.defaultLocationId;
    const nextRestriction = data.restrictToLocation === undefined ? existing.restrict_to_location : data.restrictToLocation;
    validateRestriction({ restrictToLocation: nextRestriction, defaultLocationId: nextDefaultLocationId });
    const nextAllowedLocationIds = data.allowedLocationIds ?? existing.allowed_location_ids ?? [];
    validateLocationScope({ defaultLocationId: nextDefaultLocationId, allowedLocationIds: nextAllowedLocationIds });

    await withTx(async (c) => {
      await validateAllowedLocations(c, data.allowedLocationIds);
      await c.query(
        `UPDATE users SET
           username = COALESCE($1, username),
           full_name = COALESCE($2, full_name),
           role_code = COALESCE($3, role_code),
           default_location_id = $4,
           is_active = COALESCE($5, is_active),
           restrict_to_location = COALESCE($6, restrict_to_location),
           allowed_location_ids = COALESCE($7::integer[], allowed_location_ids),
           permissions = CASE WHEN $8::boolean THEN $9::jsonb ELSE permissions END
         WHERE id = $10`,
        [
          data.username ?? null,
          data.fullName ?? null,
          data.role ?? null,
          nextDefaultLocationId,
          data.isActive ?? null,
          data.restrictToLocation ?? null,
          data.allowedLocationIds ?? null,
          data.permissions !== undefined,
          data.permissions === null ? null : JSON.stringify(data.permissions ?? []),
          id,
        ]
      );
      await writeAudit(c, {
        userId: req.user!.id, action: 'USER_UPDATE', entity: 'user', entityId: id,
        details: data, ip: req.ip,
      });
    });

    res.json({ ok: true });
  })
);

router.post(
  '/:id/reset-password',
  requirePerm('users.manage'),
  asyncH(async (req, res) => {
    const id = pathId(req.params.id);
    const { password } = z.object({ password: z.string().min(6).max(100) }).parse(req.body);
    const hash = await bcrypt.hash(password, 10);
    const r = await query('UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING id', [hash, id]);
    if (!r.rows[0]) throw ApiError.notFound('Usuario no encontrado');
    await withTx((c) =>
      writeAudit(c, {
        userId: req.user!.id, action: 'USER_RESET_PASSWORD', entity: 'user', entityId: id, ip: req.ip,
      })
    );
    res.json({ ok: true });
  })
);

export default router;
