import { AppError } from '../lib/errors.js';
import { supabaseAdmin } from '../lib/supabase.js';

function tokenFromHeader(header = '') {
  if (!header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

export async function requireAuth(req, res, next) {
  try {
    const token = tokenFromHeader(req.headers.authorization);
    if (!token) throw new AppError(401, 'Falta el token de acceso');

    const { data: userData, error: userError } = await supabaseAdmin.auth.getUser(token);
    if (userError || !userData.user) throw new AppError(401, 'Token inválido o expirado');

    const { data: profile, error: profileError } = await supabaseAdmin
      .from('profiles')
      .select('id, username, display_name, role, is_active, avatar_emoji')
      .eq('id', userData.user.id)
      .maybeSingle();

    if (profileError) throw new AppError(400, profileError.message);
    if (!profile || !profile.is_active) throw new AppError(403, 'Usuario inactivo');

    req.accessToken = token;
    req.user = userData.user;
    req.profile = profile;
    next();
  } catch (error) {
    next(error);
  }
}

export function requireRole(...roles) {
  return function roleGuard(req, res, next) {
    if (!req.profile) return next(new AppError(401, 'Usuario no autenticado'));
    if (!roles.includes(req.profile.role)) {
      return next(new AppError(403, 'No tienes permiso para esta acción'));
    }
    return next();
  };
}
