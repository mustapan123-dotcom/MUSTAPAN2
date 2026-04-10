import { Router } from 'express';
import { asyncHandler } from '../lib/async-handler.js';
import { AppError } from '../lib/errors.js';
import { created, ok, parseBody } from '../lib/http.js';
import { many, mutate } from '../lib/query.js';
import { createUserSupabaseClient, supabaseAdmin } from '../lib/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createOrderSchema, updateOrderStatusSchema } from '../schemas/orders.js';

const router = Router();

router.use(requireAuth);

router.get('/', asyncHandler(async (req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  let builder = supabaseAdmin
    .from('orders')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(100);

  if (status) builder = builder.eq('status', status);

  const orders = await many(builder);
  return ok(res, orders);
}));

router.post('/', requireRole('empleado', 'admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(createOrderSchema, req.body);
  const rows = await mutate(
    supabaseAdmin.from('orders').insert({
      ...payload,
      created_by: req.profile.id
    }).select()
  );
  return created(res, rows[0]);
}));

router.patch('/:id/status', requireRole('empleado', 'admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(updateOrderStatusSchema, req.body);
  const userDb = createUserSupabaseClient(req.accessToken);
  const { data, error } = await userDb.rpc('update_order_status', {
    p_order_id: req.params.id,
    p_new_status: payload.status,
    p_note: payload.note ?? null
  });

  if (error) throw new AppError(400, error.message);
  return ok(res, { order_id: data, status: payload.status });
}));

export default router;
