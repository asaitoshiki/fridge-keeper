/*
 * AI 入力補助（アプリ側）の試験。AI サーバーの代わりを置いて確かめる（本物のサーバーにも Claude にも送らない）。
 * - 無効のときは通信しない／サーバー未設定のときの表示
 * - 送る中身（用途・端末の番号・材料だけ。APIキーは送らない）
 * - 分類が付く／レシートの候補が出る／残りの回数の表示
 * - 無料の回数を使い切ったとき・つながらないとき
 * - 前の版で入れた APIキーが端末から消える
 */
import { devices } from 'playwright';
import { APP_URL, launch } from './helpers.mjs';

const SERVER = 'https://ai.test.invalid';
const browser = await launch();
let failed = 0;
const ok = (label, cond) => { console.log(`${cond ? 'OK ' : 'NG '} ${label}`); if (!cond) failed += 1; };

/* サーバー未設定（リポジトリの既定のまま） */
{
  const ctx = await browser.newContext({ ...devices['Pixel 7'], deviceScaleFactor: 1 });
  await ctx.route('https://**/*', (r) => r.abort());
  const page = await ctx.newPage();
  await page.goto(APP_URL); await page.waitForTimeout(400);
  await page.locator('.navbar [data-view="settings"]').click(); await page.waitForTimeout(300);
  ok('サーバー未設定と分かる', (await page.locator('#ai-enabled').locator('xpath=ancestor::section').innerText()).includes('まだ用意されていません'));
  await ctx.close();
}

const ctx = await browser.newContext({ ...devices['Pixel 7'], deviceScaleFactor: 1 });
const sent = [];
let mode = 'ok';
let left = { category: 100, receipt: 10 };
await ctx.route(`${SERVER}/**`, async (route) => {
  const req = route.request();
  const body = JSON.parse(req.postData());
  sent.push({ url: req.url(), headers: req.headers(), body });
  const cors = { 'access-control-allow-origin': '*' };
  if (mode === 'down') return route.abort();
  if (mode === 'limit') return route.fulfill({ status: 429, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: 'limit', reason: 'install', limit: 10, remaining: 0 }) });
  left[body.task] -= 1;
  const result = body.task === 'receipt'
    ? [{ name: '豚バラ肉', quantity: 1 }, { name: '牛乳', quantity: 2 }, { name: 'からあげ', quantity: 1 }]
    : 'MEAT_FISH';
  route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ result, limit: body.task === 'receipt' ? 10 : 100, remaining: left[body.task] }) });
});
await ctx.route('https://raw.githubusercontent.com/**', (r) => r.abort());
await ctx.addInitScript((server) => {
  window.FRIDGE_AI_SERVER_URL = server;
  window.FridgeAndroid = {
    setDark() {}, setNotices() {}, notifyAllowed: () => true,
    scanReceipt() {
      const lines = ['ｽｰﾊﾟｰ', 'ｺｸｻﾝﾌﾞﾀﾊﾞﾗｳｽｷﾞﾘ ¥398', 'ﾒｲｼﾞｵｲｼｲｷﾞｭｳﾆｭｳ 248', 'ﾒｲｼﾞｵｲｼｲｷﾞｭｳﾆｭｳ 248', 'ﾜｶﾄﾞﾘｶﾗｱｹﾞ 298', '合計 ¥1,192'].map((text, i) => ({ text, x: 0, y: i * 30, h: 20 }));
      setTimeout(() => window.fridgeReceiptResult(JSON.stringify(lines), 'OK'), 100);
    },
  };
}, SERVER);
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(APP_URL); await page.waitForTimeout(500);
/* 前の版で自分の APIキーを入れていた人 */
await page.evaluate(() => {
  const s = loadState(); s.items = []; s.sampleLoaded = false; saveState(s);
  localStorage.setItem('fridgekeeper.ai.v1', JSON.stringify({ enabled: false, apiKey: 'sk-ant-old-key-should-vanish', model: 'claude-haiku-5-5' }));
  localStorage.removeItem('fridgekeeper.ai.quota.v1');
});
await page.reload(); await page.waitForTimeout(400);
ok('前の版の APIキーが端末から消える', !(await page.evaluate(() => localStorage.getItem('fridgekeeper.ai.v1') || '')).includes('sk-ant-old-key'));

/* 無効のとき: 通信しない */
await page.locator('#quick-input').fill('国産若鶏のから揚げ'); await page.keyboard.press('Enter'); await page.waitForTimeout(400);
ok('無効のときは送らない', sent.length === 0);

/* 有効にして試す */
await page.locator('.navbar [data-view="settings"]').click(); await page.waitForTimeout(300);
ok('APIキーの入力欄は無い', await page.locator('#ai-key').count() === 0);
await page.locator('#ai-enabled').check();
await page.locator('#save-settings').click(); await page.waitForTimeout(300);
await page.locator('#ai-test').click(); await page.waitForTimeout(600);
ok('つながるか試す', (await page.locator('#ai-test-result').innerText()).includes('つながりました'));
const first = sent[0];
ok('送り先はサーバーの /v1/ai', first.url === `${SERVER}/v1/ai`);
ok('送るのは用途・端末の番号・材料だけ', JSON.stringify(Object.keys(first.body).sort()) === JSON.stringify(['input', 'installId', 'task']));
ok('端末の番号は UUID の形', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(first.body.installId));
ok('APIキーは送らない', !JSON.stringify(first).includes('sk-ant') && !first.headers['x-api-key'] && !first.headers.authorization);

/* 見本帳に無い名前 → 分類が付く。見本帳にある名前では送らない */
await page.locator('.navbar [data-view="fridge"]').click(); await page.waitForTimeout(200);
await page.locator('#quick-input').fill('謎の総菜セット'); await page.keyboard.press('Enter'); await page.waitForTimeout(700);
ok('分類が付く', await page.evaluate(() => loadState().items.find((i) => i.name === '謎の総菜セット').category) === 'MEAT_FISH');
const before = sent.length;
await page.locator('#quick-input').fill('牛乳'); await page.keyboard.press('Enter'); await page.waitForTimeout(400);
ok('見本帳にある名前では送らない', sent.length === before);
ok('端末の番号は毎回同じ', new Set(sent.map((x) => x.body.installId)).size === 1);

/* レシート */
await page.locator('[data-receipt]').click(); await page.waitForTimeout(900);
const rows = await page.locator('.receipt-row').evaluateAll((els) => els.map((e) => (e.querySelector('input[type=checkbox]').checked ? '☑' : '☐') + e.querySelector('.receipt-name').value + '×' + e.querySelector('.receipt-qty').value).join(' / '));
ok(`レシートの候補（${rows}）`, rows === '☑豚バラ肉×1 / ☑牛乳×2 / ☑からあげ×1');
await page.evaluate(() => window.fridgeBack()); await page.waitForTimeout(300);

/* 残りの回数の表示 */
await page.locator('.navbar [data-view="settings"]').click(); await page.waitForTimeout(300);
const quota = await page.locator('#ai-enabled').locator('xpath=ancestor::section').innerText();
ok('残りの回数が出る', quota.includes('レシートの読み取り あと9回（10回まで）') && quota.includes('食品名の分類 あと98回（100回まで）'));

/* 使い切った・つながらない */
mode = 'limit';
await page.locator('#ai-test').click(); await page.waitForTimeout(500);
ok('使い切ったと分かる', (await page.locator('#ai-test-result').innerText()).includes('使い切りました'));
mode = 'down';
await page.locator('#ai-test').click(); await page.waitForTimeout(500);
ok('つながらないと分かる', (await page.locator('#ai-test-result').innerText()).includes('つながりませんでした'));
/* つながらないときのレシートは、AI なしの読み方に戻る */
await page.locator('.navbar [data-view="fridge"]').click(); await page.waitForTimeout(200);
await page.locator('[data-receipt]').click(); await page.waitForTimeout(900);
ok('AI が使えないときは AI なしで読む', (await page.locator('.receipt-row').count()) > 0);

console.log('errors:', errs.length || failed ? `${errs.join('\n')} ${failed}件` : 'none');
await browser.close();
process.exit(errs.length || failed ? 1 : 0);
