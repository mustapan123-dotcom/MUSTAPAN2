-- MUSTAPAN: corrección permanente del error
-- "permission denied for function phase11_get_my_open_cash_session"
-- Ejecutar una vez en Supabase > SQL Editor con un usuario propietario del proyecto.

begin;

grant usage on schema public to authenticated;
grant execute on function public.phase11_get_my_open_cash_session() to authenticated;
grant execute on function public.phase11_report_cash_sync(uuid, integer, text) to authenticated;

commit;
