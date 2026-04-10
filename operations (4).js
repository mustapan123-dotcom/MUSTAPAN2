import { Router } from 'express';
import { asyncHandler } from '../lib/async-handler.js';
import { AppError } from '../lib/errors.js';
import { created, ok, parseBody } from '../lib/http.js';
import { maybeSingle, many, mutate } from '../lib/query.js';
import { createUserSupabaseClient, supabaseAdmin } from '../lib/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { paginationQuerySchema } from '../schemas/common.js';
import {
  clientSchema,
  closeCashSessionSchema,
  expenseSchema,
  membershipSchema,
  openCashSessionSchema
} from '../schemas/operations.js';

const router = Router();

router.use(requireAuth);

router.get('/clients', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const query = paginationQuerySchema.parse(req.query);
  let builder = supabaseAdmin
    .from('clients')
    .select('*', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(query.offset, query.offset + query.limit - 1);

  if (query.search) builder = builder.or(`full_name.ilike.%${query.search}%,phone.ilike.%${query.search}%`);

  const { data, error, count } = await builder;
  if (error) throw new AppError(400, error.message);
  return ok(res, data ?? [], { count: count ?? 0, limit: query.limit, offset: query.offset });
}));

router.post('/clients', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(clientSchema, req.body);
  const rows = await mutate(supabaseAdmin.from('clients').insert({
    ...payload,
    created_by: req.profile.id
  }).select());
  return created(res, rows[0]);
}));

router.patch('/clients/:id', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(clientSchema.partial(), req.body);
  const rows = await mutate(
    supabaseAdmin.from('clients').update(payload).eq('id', req.params.id).select(),
    'Cliente no encontrado'
  );
  return ok(res, rows[0]);
}));

router.get('/memberships', asyncHandler(async (req, res) => {
  const memberships = await many(
    supabaseAdmin
      .from('memberships')
      .select('*')
      .order('created_at', { ascending: false })
  );
  return ok(res, memberships);
}));

router.post('/memberships', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(membershipSchema, req.body);
  const rows = await mutate(supabaseAdmin.from('memberships').insert({
    ...payload,
    created_by: req.profile.id
  }).select());
  return created(res, rows[0]);
}));

router.patch('/memberships/:id', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(membershipSchema.partial(), req.body);
  const rows = await mutate(
    supabaseAdmin.from('memberships').update(payload).eq('id', req.params.id).select(),
    'Membresía no encontrada'
  );
  return ok(res, rows[0]);
}));

router.get('/expenses', asyncHandler(async (req, res) => {
  const expenses = await many(
    supabaseAdmin
      .from('expenses')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100)
  );
  return ok(res, expenses);
}));

router.post('/expenses', requireRole('empleado', 'admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(expenseSchema, req.body);
  const rows = await mutate(supabaseAdmin.from('expenses').insert({
    ...payload,
    cashier_id: req.profile.id
  }).select());
  return created(res, rows[0]);
}));

router.patch('/expenses/:id', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(expenseSchema.partial(), req.body);
  const rows = await mutate(
    supabaseAdmin.from('expenses').update(payload).eq('id', req.params.id).select(),
    'Gasto no encontrado'
  );
  return ok(res, rows[0]);
}));

router.get('/cash-sessions', asyncHandler(async (req, res) => {
  const sessions = await many(
    supabaseAdmin
      .from('cash_register_sessions')
      .select('*')
      .order('opened_at', { ascending: false })
      .limit(50)
  );
  return ok(res, sessions);
}));

router.post('/cash-sessions', requireRole('empleado', 'admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(openCashSessionSchema, req.body);
  const rows = await mutate(
    supabaseAdmin.from('cash_register_sessions').insert({
      opened_by: req.profile.id,
      opening_fund_usd: payload.opening_usd,
      opening_fund_bs: payload.opening_bs,
      opening_note: payload.note ?? null,
      status: 'open'
    }).select()
  );
  return created(res, rows[0]);
}));

router.post('/cash-sessions/:id/close', requireRole('empleado', 'admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(closeCashSessionSchema, req.body);
  const userDb = createUserSupabaseClient(req.accessToken);
  const { data, error } = await userDb.rpc('close_cash_session', {
    p_session_id: req.params.id,
    p_counted_cash_usd: payload.cash_usd,
    p_counted_cash_bs: payload.cash_bs,
    p_transfer_usd: payload.transfer_usd,
    p_card_usd: payload.card_usd,
    p_note: payload.note ?? null
  });

  if (error) throw new AppError(400, error.message);

  const session = await maybeSingle(
    supabaseAdmin.from('cash_register_sessions').select('*').eq('id', req.params.id),
    'Sesión no encontrada'
  );

  return ok(res, { closed_session_id: data, session });
}));

export default router;
