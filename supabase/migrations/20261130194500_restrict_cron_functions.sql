-- Only the database owner (pg_cron) may run scheduled-task functions
REVOKE EXECUTE ON FUNCTION public.trigger_fetch_all_feeds() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.trigger_purge_articles() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.purge_old_articles() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_old_articles() TO service_role;
