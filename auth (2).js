import { Router } from 'express';
import { asyncHandler } from '../lib/async-handler.js';
import { AppError } from '../lib/errors.js';
import { ok, parseBody } from '../lib/http.js';
import {
  buildSupabaseUserEmail,
  buildSupabaseUserPassword,
  supabaseAdmin,
  supabaseAnon
} from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { changePinSchema, loginSchema } from '../schemas/auth.js';

const router = Router();

function translateAuthError(message = '') {
  const text = message.toLowerCase();
  if (text.includes('invalid login credentials')) return 'Código incorrecto';
  if (text.includes('email not confirmed')) return 'Usuario no confirmado';
  if (text.includes('too many requests')) return 'Demasiados intentos. Espera un momento.';
  return 'No se pudo iniciar sesión';
}

router.post('/login', asyncHandler(async (req, res) => {
  const payload = parseBody(loginSchema, req.body);
  const email = buildSupabaseUserEmail(payload.username);
  const password = buildSupabaseUserPassword(payload.pin);

  const { data, error } = await supabaseAnon.auth.signInWithPassword({ email, password });
  if (error || !data.user || !data.session) {
    throw new AppError(401, translateAuthError(error?.message));
  }

  const { data: profile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select('id, username, display_name, role, is_active, avatar_emoji')
    .eq('id', data.user.id)
    .maybeSingle();

  if (profileError) throw new AppError(400, profileError.message);
  if (!profile || !profile.is_active) throw new AppError(403, 'Cuenta desactivada');

  return ok(res, {
    user: data.user,
    session: data.session,
    profile
  });
}));

router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  return ok(res, {
    user: req.user,
    profile: req.profile
  });
}));

router.post('/change-pin', requireAuth, asyncHandler(async (req, res) => {
  const payload = parseBody(changePinSchema, req.body);
  const { data, error } = await supabaseAdmin.auth.admin.updateUserById(req.user.id, {
    password: buildSupabaseUserPassword(payload.newPin),
    user_metadata: {
      ...(req.user.user_metadata || {}),
      needs_password_change: false
    }
  });

  if (error) throw new AppError(400, error.message);
  return ok(res, { user: data.user });
}));

export default router;
