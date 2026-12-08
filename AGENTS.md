# Architecture rules

- Keep automatic RSS dispatch serialized in `trigger_fetch_all_feeds`, with a persisted request ledger and cooldown; this prevents cron bursts and a stalled pg_net worker from accumulating requests.
- Deduplicate RSS GUIDs within each document and use conflict-ignore insertion on `(feed_id, guid)`; concurrent refreshes must not fail a batch or overwrite existing article content.
