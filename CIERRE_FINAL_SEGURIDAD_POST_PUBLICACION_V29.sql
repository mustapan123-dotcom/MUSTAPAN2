-- MUSTAPAN V29 — ÚLTIMO CANDADO DESPUÉS DE PUBLICAR V29
-- NO ejecutar antes de sustituir completamente la versión anterior.
REVOKE EXECUTE ON FUNCTION public.get_login_profiles() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.get_login_profiles() FROM anon;
REVOKE EXECUTE ON FUNCTION public.get_login_profiles() FROM authenticated;
