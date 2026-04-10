import { createClient } from '@supabase/supabase-js';
import { env } from '../config/env.js';

const options = {
  auth: {
    autoRefreshToken: false,
    persistSession: false
  }
};

export const supabaseAdmin = createClient(
  env.SUPABASE_URL,
  env.SUPABASE_SERVICE_ROLE_KEY,
  options
);

export const supabaseAnon = createClient(
  env.SUPABASE_URL,
  env.SUPABASE_ANON_KEY,
  options
);

export function createUserSupabaseClient(accessToken) {
  return createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    ...options,
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    }
  });
}

export function buildSupabaseUserEmail(username) {
  return `${String(username || '').trim().toLowerCase()}@${env.SUPABASE_EMAIL_DOMAIN}`;
}

export function buildSupabaseUserPassword(pin) {
  return `${String(pin || '').trim()}${env.SUPABASE_PIN_SUFFIX}`;
}
