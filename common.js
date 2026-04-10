import { Router } from 'express';
import { asyncHandler } from '../lib/async-handler.js';
import { ok } from '../lib/http.js';
import { many } from '../lib/query.js';
import { supabaseAdmin } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth);

router.get('/overview', asyncHandler(async (req, res) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const iso = today.toISOString();

  const [sales, expenses, orders, openSessions, products] = await Promise.all([
    many(supabaseAdmin.from('sales').select('id, total_usd, discount_usd, created_at').gte('created_at', iso)),
    many(supabaseAdmin.from('expenses').select('id, amount_usd, created_at').gte('created_at', iso)),
    many(supabaseAdmin.from('orders').select('id, status, total_usd').neq('status', 'cancelado')),
    many(supabaseAdmin.from('cash_register_sessions').select('id, status').eq('status', 'open')),
    many(supabaseAdmin.from('products').select('id, name, stock, is_active'))
  ]);

  const totalSalesUsd = sales.reduce((sum, row) => sum + Number(row.total_usd || 0), 0);
  const totalDiscountUsd = sales.reduce((sum, row) => sum + Number(row.discount_usd || 0), 0);
  const totalExpensesUsd = expenses.reduce((sum, row) => sum + Number(row.amount_usd || 0), 0);
  const lowStock = products.filter((item) => item.stock !== null && item.stock <= 5 && item.is_active);

  return ok(res, {
    today: {
      sales_count: sales.length,
      sales_usd: totalSalesUsd,
      discounts_usd: totalDiscountUsd,
      expenses_usd: totalExpensesUsd,
      net_usd: totalSalesUsd - totalExpensesUsd
    },
    orders: {
      active_count: orders.length,
      pending_count: orders.filter((row) => row.status === 'pendiente').length,
      ready_count: orders.filter((row) => row.status === 'listo').length
    },
    cash: {
      open_sessions: openSessions.length
    },
    inventory: {
      active_products: products.filter((row) => row.is_active).length,
      low_stock
    }
  });
}));

export default router;
