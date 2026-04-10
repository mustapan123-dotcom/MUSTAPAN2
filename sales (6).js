import { Router } from 'express';
import { asyncHandler } from '../lib/async-handler.js';
import { AppError } from '../lib/errors.js';
import { created, ok, parseBody } from '../lib/http.js';
import { many } from '../lib/query.js';
import { createUserSupabaseClient, supabaseAdmin } from '../lib/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { createSaleSchema } from '../schemas/sales.js';

const router = Router();

router.use(requireAuth);

router.get('/', asyncHandler(async (req, res) => {
  const limit = Math.min(Number(req.query.limit || 50), 100);
  const sales = await many(
    supabaseAdmin
      .from('sales')
      .select(`
        *,
        items:sale_items(*),
        payments:sale_payments(*)
      `)
      .order('created_at', { ascending: false })
      .limit(limit)
  );
  return ok(res, sales);
}));

router.post('/', requireRole('empleado', 'admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(createSaleSchema, req.body);
  const userDb = createUserSupabaseClient(req.accessToken);
  const { data, error } = await userDb.rpc('create_sale', {
    p_session_id: payload.session_id,
    p_total_usd: payload.total_usd,
    p_total_bs: payload.total_bs,
    p_exchange_rate: payload.exchange_rate,
    p_discount_usd: payload.discount_usd,
    p_note: payload.note ?? null,
    p_table_ref: payload.table_ref ?? null,
    p_membership_id: payload.membership_id ?? null,
    p_items: payload.items,
    p_payments: payload.payments
  });

  if (error) throw new AppError(400, error.message);

  const { data: sale, error: saleError } = await supabaseAdmin
    .from('sales')
    .select('*, items:sale_items(*), payments:sale_payments(*)')
    .eq('id', data)
    .maybeSingle();

  if (saleError) throw new AppError(400, saleError.message);
  return created(res, sale ?? { id: data });
}));

router.get('/summary/today', asyncHandler(async (req, res) => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);

  const sales = await many(
    supabaseAdmin
      .from('sales')
      .select('total_usd, total_bs, discount_usd, created_at')
      .gte('created_at', start.toISOString())
  );

  const summary = sales.reduce((acc, sale) => {
    acc.count += 1;
    acc.total_usd += Number(sale.total_usd || 0);
    acc.total_bs += Number(sale.total_bs || 0);
    acc.discount_usd += Number(sale.discount_usd || 0);
    return acc;
  }, { count: 0, total_usd: 0, total_bs: 0, discount_usd: 0 });

  return ok(res, summary);
}));

export default router;
