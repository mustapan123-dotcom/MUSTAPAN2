import { AppError } from './errors.js';

export async function maybeSingle(query, notFoundMessage) {
  const { data, error } = await query.maybeSingle();
  if (error) throw new AppError(400, error.message);
  if (!data) throw new AppError(404, notFoundMessage);
  return data;
}

export async function many(query) {
  const { data, error } = await query;
  if (error) throw new AppError(400, error.message);
  return data ?? [];
}

export async function mutate(query, notFoundMessage = null) {
  const { data, error } = await query;
  if (error) throw new AppError(400, error.message);
  if (notFoundMessage && (!data || (Array.isArray(data) && data.length === 0))) {
    throw new AppError(404, notFoundMessage);
  }
  return data;
}
