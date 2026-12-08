import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Exercise the actual handler, with external HTTP/auth/storage boundaries faked.
// The fake storage enforces the same (feed_id, guid) uniqueness as PostgreSQL.
const source = readFileSync(new URL('../functions/fetch-rss/index.ts', import.meta.url), 'utf8');
const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(source.replace(/^import .*\n/gm, ''));
const feedId = '9c60010d-e84d-404f-93df-7e6c01876151';
type Article = { guid: string; title: string; last_seen_at?: string; feed_id: string };

async function run(guids: string[], options: { existing?: string[]; race?: string; fail?: boolean } = {}) {
  const articles: Article[] = (options.existing ?? []).map(guid => ({ guid, title: 'Original', feed_id: feedId }));
  let feedUpdate: Record<string, unknown> | undefined;
  let conflictOptions: Record<string, unknown> | undefined;
  const client = {
    from(table: string) {
      let operation = 'select';
      let payload: any;
      let filterGuids: string[] = [];
      let selectedCount = false;
      const query: any = {
        select(_fields: string, config?: { count?: string }) { selectedCount = Boolean(config?.count); return query; },
        eq() { return query; },
        in(_field: string, values: string[]) { filterGuids = values; return query; },
        single() { return Promise.resolve({ data: { id: feedId, url: 'https://example.org/rss' }, error: null }); },
        update(values: any) { operation = 'update'; payload = values; return query; },
        insert(values: any) { operation = 'insert'; payload = values; return query; },
        upsert(values: any, config: any) { operation = 'upsert'; payload = values; conflictOptions = config; return query; },
        then(resolve: any, reject: any) {
          try {
            let result: any = { data: null, error: null };
            if (table === 'articles' && operation === 'select' && !selectedCount) {
              result.data = articles.map(({ guid }) => ({ guid }));
              // Another worker inserts after the handler's initial pre-read.
              if (options.race) articles.push({ guid: options.race, title: 'Concurrent original', feed_id: feedId });
            } else if (table === 'articles' && selectedCount && operation === 'select') {
              result.count = articles.length;
            } else if (table === 'articles' && ['insert', 'upsert'].includes(operation)) {
              const keys = payload.map((a: Article) => a.guid);
              const duplicate = keys.some((guid: string, i: number) => keys.indexOf(guid) !== i || articles.some(a => a.guid === guid));
              if (options.fail) result.error = { code: '42501', message: 'permission denied' };
              else if (duplicate && (operation !== 'upsert' || !conflictOptions?.ignoreDuplicates || conflictOptions?.onConflict !== 'feed_id,guid')) {
                result.error = { code: '23505', message: 'duplicate key' };
              } else {
                result.data = [];
                for (const article of payload) {
                  if (!articles.some(a => a.guid === article.guid)) {
                    articles.push(article);
                    result.data.push({ guid: article.guid });
                  }
                }
              }
            } else if (table === 'articles' && operation === 'update') {
              articles.filter(a => filterGuids.includes(a.guid)).forEach(a => Object.assign(a, payload));
            } else if (table === 'feeds' && operation === 'update') feedUpdate = payload;
            return Promise.resolve(result).then(resolve, reject);
          } catch (error) { return Promise.reject(error).then(resolve, reject); }
        },
      };
      return query;
    },
  };
  let handler: ((request: Request) => Promise<Response>) | undefined;
  const xml = `<rss><channel>${guids.map(guid => `<item><guid>${guid}</guid><title>New title</title><link>https://example.org/article</link></item>`).join('')}</channel></rss>`;
  new Function('serve', 'createClient', 'validateCronSecret', 'isInternalCall', 'verifyAuth', 'isValidExternalUrl', 'safeFetch', 'Deno', 'console', code)(
    (fn: typeof handler) => { handler = fn; }, () => client,
    async () => true, () => false, async () => null,
    () => ({ valid: true }), async () => new Response(xml),
    { env: { get: () => 'test-only' } }, { log() {}, error() {} },
  );
  if (!handler) throw new Error('Handler not registered');
  const response = await handler(new Request('https://example.org/fetch-rss', {
    method: 'POST', body: JSON.stringify({ feedId, feedUrl: 'https://example.org/rss' }),
  }));
  return { response, body: await response.json(), articles, feedUpdate, conflictOptions };
}

describe('fetch-rss duplicate recovery', () => {
  test('repeated GUID does not abort the rest of the batch', async () => {
    const result = await run(['lemonde-article', 'lemonde-article', 'other-article']);
    expect(result.response.status).toBe(200);
    expect(result.articles.map(a => a.guid)).toEqual(['lemonde-article', 'other-article']);
    expect(result.body).toMatchObject({ success: true, articlesProcessed: 2, newArticles: 2, updatedArticles: 0 });
    expect(result.feedUpdate?.article_count).toBe(2);
    expect(result.feedUpdate?.last_fetched_at).toBeDefined();
  });
  test('concurrent insertion is ignored without overwriting content; presence and counts stay correct', async () => {
    const result = await run(['racing-article', 'new-article', 'existing-article'], {
      race: 'racing-article', existing: ['existing-article'],
    });
    expect(result.response.status).toBe(200);
    expect(result.conflictOptions).toEqual({ onConflict: 'feed_id,guid', ignoreDuplicates: true });
    expect(result.articles.find(a => a.guid === 'racing-article')?.title).toBe('Concurrent original');
    expect(result.articles.find(a => a.guid === 'racing-article')?.last_seen_at).toBeDefined();
    expect(result.articles.find(a => a.guid === 'existing-article')?.title).toBe('Original');
    expect(result.body).toMatchObject({ articlesProcessed: 3, newArticles: 1, updatedArticles: 2 });
    expect(result.feedUpdate?.article_count).toBe(3);
  });
  test('unrelated storage failures still fail and do not mark the feed fetched', async () => {
    const result = await run(['new-article'], { fail: true });
    expect(result.response.status).toBe(500);
    expect(result.body.success).toBe(false);
    expect(result.feedUpdate).toBeUndefined();
  });
});