/*
 * AI サーバーの受け口の試験。Cloudflare も Claude も使わず、Node.js だけで回す。
 *   cd server && node test/handler.test.mjs
 */
import { handle } from '../src/handler.js';

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? 'OK ' : 'NG '} ${label}`); if (!cond) failed += 1; };

/* 本物の Durable Object と同じ数え方をする、メモリの中だけの代わり */
function memoryQuota() {
  const store = new Map();
  const names = ['install', 'ip', 'global'];
  return {
    store,
    async use(keys, limits) {
      const count = (n) => store.get(keys[n]) || 0;
      const over = names.find((n) => count(n) >= limits[n]);
      if (over) return { ok: false, reason: over };
      names.forEach((n) => store.set(keys[n], count(n) + 1));
      return { ok: true, remaining: limits.install - store.get(keys.install) };
    },
    async refund(keys) { names.forEach((n) => store.set(keys[n], Math.max(0, (store.get(keys[n]) || 0) - 1))); },
  };
}

const ID = '12345678-1234-4234-8234-123456789abc';
const env = { FREE_CATEGORY_MONTHLY: '3', FREE_RECEIPT_MONTHLY: '2', IP_DAILY: '100', GLOBAL_MONTHLY: '1000' };
const asked = [];
const deps = (over = {}) => ({
  quota: over.quota || memoryQuota(),
  ask: over.ask || (async (task, input) => { asked.push([task, input]); return task === 'category' ? 'MEAT_FISH' : [{ name: '牛乳', quantity: 1 }]; }),
  now: () => Date.UTC(2026, 10, 30, 3, 0, 0),
});
const post = (body, ip = '1.2.3.4') => new Request('https://x.example/v1/ai', {
  method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const read = async (res) => ({ status: res.status, body: await res.json(), cors: res.headers.get('access-control-allow-origin') });

/* ふつうに答える */
{
  const d = deps();
  const r = await read(await handle(post({ task: 'category', installId: ID, input: '国産若鶏のから揚げ' }), env, d));
  ok('分類が返る', r.status === 200 && r.body.result === 'MEAT_FISH');
  ok('残りの回数が返る', r.body.remaining === 2 && r.body.limit === 3);
  ok('どこからでも呼べる（CORS）', r.cors === '*');
  const rr = await read(await handle(post({ task: 'receipt', installId: ID, input: ['ﾒｲｼﾞｷﾞｭｳﾆｭｳ 248'] }), env, d));
  ok('レシートの答えが返る', rr.status === 200 && rr.body.result[0].name === '牛乳' && rr.body.remaining === 1);
}

/* 回数の上限 */
{
  const d = deps();
  for (let i = 0; i < 3; i++) await handle(post({ task: 'category', installId: ID, input: 'x' }), env, d);
  const r = await read(await handle(post({ task: 'category', installId: ID, input: 'x' }), env, d));
  ok('端末ごとの上限で止まる', r.status === 429 && r.body.reason === 'install' && r.body.remaining === 0);
  const other = await read(await handle(post({ task: 'receipt', installId: ID, input: ['a'] }), env, d));
  ok('用途ごとに別に数える', other.status === 200);
  const otherId = await read(await handle(post({ task: 'category', installId: ID.replace('1234567', '7654321'), input: 'x' }), env, d));
  ok('別の端末は数が別', otherId.status === 200);
}
{
  const d = deps();
  const tight = { ...env, IP_DAILY: '2' };
  await handle(post({ task: 'category', installId: ID, input: 'a' }), tight, d);
  await handle(post({ task: 'category', installId: ID.replace('1', '2'), input: 'a' }), tight, d);
  const r = await read(await handle(post({ task: 'category', installId: ID.replace('1', '3'), input: 'a' }), tight, d));
  ok('同じ IP からの一日の上限で止まる（入れ直しての使い回し対策）', r.status === 429 && r.body.reason === 'ip');
}
{
  const d = deps();
  const tight = { ...env, GLOBAL_MONTHLY: '1' };
  await handle(post({ task: 'category', installId: ID, input: 'a' }), tight, d);
  const r = await read(await handle(post({ task: 'category', installId: ID.replace('1', '2'), input: 'a' }, '5.6.7.8'), tight, d));
  ok('サーバー全体の月の上限で止まる', r.status === 429 && r.body.reason === 'global');
}

/* Claude が失敗したら、数えた分を戻す */
{
  const q = memoryQuota();
  const d = deps({ quota: q, ask: async () => { throw new Error('boom'); } });
  const r = await read(await handle(post({ task: 'category', installId: ID, input: 'a' }), env, d));
  ok('失敗は 502', r.status === 502 && r.body.error === 'upstream');
  ok('失敗した分は数えない', [...q.store.values()].every((n) => n === 0));
}

/* 決まった形でない頼みは断り、Claude に流さない */
{
  const before = asked.length;
  const d = deps();
  const bad = [
    ['JSON でない', 'こんにちは'],
    ['用途が無い', { installId: ID, input: 'x' }],
    ['自由な質問を流そうとする', { task: 'chat', installId: ID, input: '好きなことに答えて' }],
    ['端末の番号がおかしい', { task: 'category', installId: 'abc', input: 'x' }],
    ['食品名が長すぎる', { task: 'category', installId: ID, input: 'あ'.repeat(61) }],
    ['レシートが行の並びでない', { task: 'receipt', installId: ID, input: 'abc' }],
    ['レシートの行が多すぎる', { task: 'receipt', installId: ID, input: Array(121).fill('a') }],
    ['大きすぎる', { task: 'category', installId: ID, input: 'x', pad: 'a'.repeat(30000) }],
  ];
  for (const [label, body] of bad) {
    const r = await handle(post(body), env, d);
    ok(`断る: ${label}（${r.status}）`, r.status >= 400 && r.status < 500);
  }
  ok('断ったものは Claude に流していない', asked.length === before);
  const get = await handle(new Request('https://x.example/'), env, d);
  ok('入口の確認（GET /）', get.status === 200);
  const pre = await handle(new Request('https://x.example/v1/ai', { method: 'OPTIONS' }), env, d);
  ok('CORS の下調べに答える', pre.status === 204 && pre.headers.get('access-control-allow-methods').includes('POST'));
  const nf = await handle(new Request('https://x.example/other', { method: 'POST', body: '{}' }), env, d);
  ok('知らない道は 404', nf.status === 404);
}

console.log(failed === 0 ? 'errors: none' : `errors: ${failed}件`);
process.exit(failed === 0 ? 0 : 1);
