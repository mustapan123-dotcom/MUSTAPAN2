import { ZodError } from 'zod';
import { AppError } from './errors.js';

export function ok(res, data, meta = undefined, status = 200) {
  const payload = { ok: true, data };
  if (meta) payload.meta = meta;
  return res.status(status).json(payload);
}

export function created(res, data, meta = undefined) {
  return ok(res, data, meta, 201);
}

export function parseBody(schema, body) {
  return schema.parse(body);
}

export function errorMiddleware(err, req, res, next) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      ok: false,
      error: 'Datos inválidos',
      details: err.flatten()
    });
  }

  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      ok: false,
      error: err.message,
      details: err.details ?? undefined
    });
  }

  console.error(err);
  return res.status(500).json({
    ok: false,
    error: 'Error interno del servidor'
  });
}
