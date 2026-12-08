-- Isolated test database only: psql -v ON_ERROR_STOP=1 -f this-file.sql
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE TABLE public.feeds(id uuid PRIMARY KEY, url text, status text, last_fetched_at timestamptz);
CREATE TABLE public.app_secrets(key text PRIMARY KEY, value text);
INSERT INTO public.app_secrets VALUES ('cron_secret', 'test-only-secret');
CREATE SCHEMA net;
CREATE TABLE net._http_response(id bigint PRIMARY KEY, status_code int);
CREATE TABLE net.test_requests(id bigserial PRIMARY KEY, url text, headers jsonb, body jsonb, timeout_ms int);
CREATE FUNCTION net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int)
RETURNS bigint LANGUAGE sql AS $$
 INSERT INTO net.test_requests(url, headers, body, timeout_ms) VALUES ($1, $2, $3, $4) RETURNING id;
$$;
CREATE SCHEMA cron;
CREATE TABLE cron.job(jobid bigserial PRIMARY KEY, jobname text UNIQUE, schedule text, command text);
CREATE FUNCTION cron.unschedule(bigint) RETURNS boolean LANGUAGE sql AS $$
 WITH deleted AS (DELETE FROM cron.job WHERE jobid = $1 RETURNING *) SELECT EXISTS(SELECT 1 FROM deleted);
$$;
CREATE FUNCTION cron.schedule(text, text, text) RETURNS bigint LANGUAGE sql AS $$
 INSERT INTO cron.job(jobname, schedule, command) VALUES ($1, $2, $3) RETURNING jobid;
$$;
SELECT cron.schedule('old-fetch', '*/30 * * * *', 'SELECT public.trigger_fetch_all_feeds()');
SELECT cron.schedule('purge', '0 3 * * *', 'SELECT public.trigger_purge_articles()');
\ir ../../scripts/sql/stagger-feed-fetches.sql
CREATE FUNCTION public.test_assert(ok boolean, message text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION '%', message; END IF; END;
$$;
INSERT INTO public.feeds VALUES
 ('00000000-0000-0000-0000-000000000001', 'https://example.org/1', 'active', NULL),
 ('00000000-0000-0000-0000-000000000002', 'https://example.org/2', 'active', NULL),
 ('00000000-0000-0000-0000-000000000003', 'https://example.org/3', 'inactive', NULL);
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT count(*) = 1 FROM net.test_requests), 'one request per invocation');
SELECT public.test_assert((SELECT url = 'http://kong:8000/functions/v1/fetch-rss'
 AND body->>'feedId' = '00000000-0000-0000-0000-000000000001'
 AND body->>'feedUrl' = 'https://example.org/1' AND timeout_ms = 60000
 FROM net.test_requests WHERE id = 1), 'registered feed payload and 60s HTTP timeout');
UPDATE public.feed_fetch_dispatches SET dispatched_at = now() - interval '2 minutes';
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT count(*) = 1 FROM net.test_requests), 'unanswered request stops dispatch');
INSERT INTO net._http_response VALUES (1, 500);
UPDATE public.feed_fetch_dispatches SET dispatched_at = now();
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT count(*) = 1 FROM net.test_requests), 'one minute global cooldown');
UPDATE public.feed_fetch_dispatches SET dispatched_at = now() - interval '2 minutes';
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT body->>'feedId' = '00000000-0000-0000-0000-000000000002'
 FROM net.test_requests WHERE id = 2), 'failed feed does not starve next feed');
INSERT INTO net._http_response VALUES (2, 200);
UPDATE public.feed_fetch_dispatches SET dispatched_at = now() - interval '29 minutes';
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT count(*) = 2 FROM net.test_requests), 'no retry before thirty minutes; inactive feeds excluded');
UPDATE public.feed_fetch_dispatches SET dispatched_at = now() - interval '30 minutes';
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT count(*) = 3 FROM net.test_requests), 'retry allowed at thirty minutes');
INSERT INTO net._http_response VALUES (3, 200);
UPDATE public.feed_fetch_dispatches SET dispatched_at = now() - interval '31 minutes';
UPDATE public.feeds SET last_fetched_at = now() WHERE status = 'active';
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT count(*) = 3 FROM net.test_requests), 'recent successful fetch prevents dispatch');
UPDATE public.feeds SET last_fetched_at = NULL;
DELETE FROM public.app_secrets;
SELECT public.trigger_fetch_all_feeds();
SELECT public.test_assert((SELECT count(*) = 3 FROM net.test_requests), 'no secret means no dispatch');
SELECT public.test_assert((SELECT count(*) = 1 FROM cron.job WHERE command LIKE '%trigger_fetch_all_feeds%'), 'single fetch cron job');
SELECT public.test_assert((SELECT schedule = '* * * * *' FROM cron.job WHERE jobname = 'fetch-active-feeds'), 'one-minute schedule');
SELECT public.test_assert((SELECT schedule = '0 3 * * *' FROM cron.job WHERE jobname = 'purge'), 'purge unchanged');
SELECT public.test_assert(NOT has_function_privilege('anon', 'public.trigger_fetch_all_feeds()', 'EXECUTE')
 AND NOT has_function_privilege('authenticated', 'public.trigger_fetch_all_feeds()', 'EXECUTE')
 AND NOT has_function_privilege('service_role', 'public.trigger_fetch_all_feeds()', 'EXECUTE'), 'cron dispatch reserved to owner');
SELECT public.test_assert(NOT has_table_privilege('anon', 'public.feed_fetch_dispatches', 'SELECT')
 AND NOT has_table_privilege('authenticated', 'public.feed_fetch_dispatches', 'SELECT'), 'ledger not exposed to visitors');
