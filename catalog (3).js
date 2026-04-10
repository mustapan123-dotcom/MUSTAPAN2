import { Router } from 'express';
import { asyncHandler } from '../lib/async-handler.js';
import { created, ok, parseBody } from '../lib/http.js';
import { maybeSingle, many, mutate } from '../lib/query.js';
import { supabaseAdmin } from '../lib/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { categorySchema, productSchema } from '../schemas/catalog.js';
import { paginationQuerySchema } from '../schemas/common.js';
import { settingsUpdateSchema } from '../schemas/settings.js';

const router = Router();

router.use(requireAuth);

router.get('/settings', asyncHandler(async (req, res) => {
  const settings = await maybeSingle(
    supabaseAdmin.from('settings').select('*'),
    'No hay configuración cargada'
  );
  return ok(res, settings);
}));

router.patch('/settings', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(settingsUpdateSchema, req.body);
  const settings = await maybeSingle(
    supabaseAdmin.from('settings').select('id'),
    'No hay configuración cargada'
  );

  const rows = await mutate(
    supabaseAdmin
      .from('settings')
      .update({ ...payload, updated_by: req.profile.id })
      .eq('id', settings.id)
      .select()
  );

  return ok(res, rows[0]);
}));

router.get('/categories', asyncHandler(async (req, res) => {
  const categories = await many(
    supabaseAdmin
      .from('product_categories')
      .select('*')
      .order('sort_order', { ascending: true })
      .order('label', { ascending: true })
  );
  return ok(res, categories);
}));

router.post('/categories', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(categorySchema, req.body);
  const rows = await mutate(
    supabaseAdmin.from('product_categories').insert(payload).select()
  );
  return created(res, rows[0]);
}));

router.patch('/categories/:id', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(categorySchema.partial(), req.body);
  const rows = await mutate(
    supabaseAdmin.from('product_categories').update(payload).eq('id', req.params.id).select(),
    'Categoría no encontrada'
  );
  return ok(res, rows[0]);
}));

router.get('/products', asyncHandler(async (req, res) => {
  const query = paginationQuerySchema.parse(req.query);
  let builder = supabaseAdmin
    .from('products')
    .select('*, category:product_categories(id, slug, label, icon)', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(query.offset, query.offset + query.limit - 1);

  if (query.search) builder = builder.ilike('name', `%${query.search}%`);

  const { data, count, error } = await builder;
  if (error) throw error;
  return ok(res, data ?? [], { count: count ?? 0, limit: query.limit, offset: query.offset });
}));

router.post('/products', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(productSchema, req.body);
  const rows = await mutate(
    supabaseAdmin.from('products').insert({
      ...payload,
      variants: payload.variants,
      created_by: req.profile.id
    }).select()
  );
  return created(res, rows[0]);
}));

router.patch('/products/:id', requireRole('admin', 'superadmin'), asyncHandler(async (req, res) => {
  const payload = parseBody(productSchema.partial(), req.body);
  const rows = await mutate(
    supabaseAdmin.from('products').update(payload).eq('id', req.params.id).select(),
    'Producto no encontrado'
  );
  return ok(res, rows[0]);
}));

export default router;
