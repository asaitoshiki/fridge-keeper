/*
 * Claude への頼み方の試験。通信を差し替え、SDK が送る中身と、答えの整え方を確かめる（課金は起きない）。
 *   cd server && npm install && node test/claude.test.mjs
 */
import { makeAsk } from '../src/claude.js';

let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? 'OK ' : 'NG '} ${label}`); if (!cond) failed += 1; };

const sent = [];
const reply = (payload, stop = 'end_turn') => async (url, init) => {
  sent.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
  return new Response(JSON.stringify({
    id: 'msg_x', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: stop, stop_sequence: null,
    content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: JSON.stringify(payload) }],
    usage: { input_tokens: 100, output_tokens: 20 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
};

const env = { ANTHROPIC_API_KEY: 'sk-ant-test-not-real' };
const cat = await makeAsk(env, reply({ category: 'MEAT_FISH' }))('category', '国産若鶏のから揚げ');
const req = sent[0];
ok('分類の答え', cat === 'MEAT_FISH');
ok('送り先', req.url === 'https://api.anthropic.com/v1/messages');
/* SDK 1.x（API 版 2026-10-21）は鍵を Authorization: Bearer で送る */
ok('APIキーはヘッダーで送る', req.headers.get('authorization') === 'Bearer sk-ant-test-not-real' || req.headers.get('x-api-key') === 'sk-ant-test-not-real');
ok('API の版', /^\d{4}-\d{2}-\d{2}$/.test(req.headers.get('anthropic-version') || ''));
ok('モデルは既定で Claude Haiku 5.5', req.body.model === 'claude-haiku-5-5');
ok('考える量は low、答えは JSON の形', req.body.output_config.effort === 'low' && req.body.output_config.format.type === 'json_schema');
ok('食品名が聞く文章に入る', req.body.messages[0].content.includes('国産若鶏のから揚げ'));

const items = await makeAsk(env, reply({ items: [{ name: ' 牛乳 ', quantity: 2 }, { name: '', quantity: 1 }, { name: 'パン', quantity: 99 }] }))('receipt', ['ﾒｲｼﾞｷﾞｭｳﾆｭｳ', 'ﾊﾟﾝ']);
ok('レシートの答えを整える（空を捨て、数を丸める）', JSON.stringify(items) === JSON.stringify([{ name: '牛乳', quantity: 2 }, { name: 'パン', quantity: 1 }]));
const odd = await makeAsk(env, reply({ category: 'UNKNOWN' }))('category', 'x');
ok('知らない分類は「その他」にする', odd === 'OTHER');

let threw = false;
try { await makeAsk(env, reply({ category: 'MEAT_FISH' }, 'refusal'))('category', 'x'); } catch (e) { threw = true; }
ok('答えなかったとき（refusal）は失敗にする（受け口が回数を戻す）', threw);

const sonnet = await makeAsk({ ...env, AI_MODEL: 'claude-sonnet-5-5' }, reply({ category: 'EGG' }))('category', '卵');
ok('モデルは設定で変えられる', sent.at(-1).body.model === 'claude-sonnet-5-5' && sonnet === 'EGG');

console.log(failed === 0 ? 'errors: none' : `errors: ${failed}件`);
process.exit(failed === 0 ? 0 : 1);
