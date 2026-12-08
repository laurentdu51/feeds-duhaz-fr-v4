-- Apply as postgres on the self-hosted database; do not replay historical migrations.
BEGIN;
CREATE TABLE public.feed_fetch_dispatches (
  feed_id uuid PRIMARY KEY REFERENCES public.feeds(id) ON DELETE CASCADE,
  dispatched_at timestamptz NOT NULL,
  request_id bigint
);
REVOKE ALL ON public.feed_fetch_dispatches FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.feed_fetch_dispatches TO service_role;
ALTER TABLE public.feed_fetch_dispatches ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Server manages fetch dispatches" ON public.feed_fetch_dispatches
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.trigger_fetch_all_feeds()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  cron_secret text;
  feed_record record;
  pending_request bigint;
  dispatched_request bigint;
BEGIN
  -- Serialize SQL dispatchers, including manual invocations.
  IF NOT pg_try_advisory_xact_lock(824913, 1) THEN RETURN; END IF;
  SELECT request_id INTO pending_request
  FROM public.feed_fetch_dispatches WHERE request_id IS NOT NULL LIMIT 1;
  IF pending_request IS NOT NULL THEN
    -- Never keep filling the queue if pg_net is stuck.
    IF NOT EXISTS (SELECT 1 FROM net._http_response WHERE id = pending_request) THEN RETURN; END IF;
    UPDATE public.feed_fetch_dispatches SET request_id = NULL WHERE request_id = pending_request;
  END IF;
  -- At most one dispatch per minute, even with repeated manual calls.
  IF EXISTS (SELECT 1 FROM public.feed_fetch_dispatches
    WHERE dispatched_at > now() - interval '1 minute') THEN RETURN; END IF;
  SELECT value INTO cron_secret FROM public.app_secrets WHERE key = 'cron_secret';
  IF cron_secret IS NULL OR btrim(cron_secret) = '' THEN RETURN; END IF;

  SELECT f.id, f.url INTO feed_record
  FROM public.feeds AS f
  LEFT JOIN public.feed_fetch_dispatches AS d ON d.feed_id = f.id
  WHERE f.status = 'active'
    AND greatest(coalesce(f.last_fetched_at, '-infinity'::timestamptz),
                 coalesce(d.dispatched_at, '-infinity'::timestamptz)) <= now() - interval '30 minutes'
  ORDER BY greatest(coalesce(f.last_fetched_at, '-infinity'::timestamptz),
                    coalesce(d.dispatched_at, '-infinity'::timestamptz)), f.id
  LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT net.http_post(
    url := 'http://kong:8000/functions/v1/fetch-rss',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', cron_secret),
    body := jsonb_build_object('feedId', feed_record.id, 'feedUrl', feed_record.url),
    timeout_milliseconds := 60000
  ) INTO dispatched_request;
  IF dispatched_request IS NULL THEN RAISE EXCEPTION 'pg_net did not return a request id'; END IF;
  INSERT INTO public.feed_fetch_dispatches(feed_id, dispatched_at, request_id)
  VALUES (feed_record.id, now(), dispatched_request)
  ON CONFLICT (feed_id) DO UPDATE
    SET dispatched_at = EXCLUDED.dispatched_at, request_id = EXCLUDED.request_id;
END;
$function$;
ALTER FUNCTION public.trigger_fetch_all_feeds() OWNER TO postgres;
REVOKE EXECUTE ON FUNCTION public.trigger_fetch_all_feeds() FROM PUBLIC, anon, authenticated, service_role;

-- Replace only jobs invoking this function; preserve purge and unrelated jobs.
DO $block$
DECLARE old_job record;
BEGIN
  FOR old_job IN SELECT jobid FROM cron.job
    WHERE command ~ '(^|[^a-zA-Z0-9_])trigger_fetch_all_feeds\s*\('
  LOOP PERFORM cron.unschedule(old_job.jobid); END LOOP;
END;
$block$;
SELECT cron.schedule('fetch-active-feeds', '* * * * *', 'SELECT public.trigger_fetch_all_feeds()');
COMMIT;
