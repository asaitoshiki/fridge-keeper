/*
 * AI サーバーの受け口。アプリから来た頼みを確かめ、回数を数え、Claude に聞いて答えを返す。
 *
 * ここは Cloudflare に依存しない（回数の数え方と Claude の呼び方は外から渡す）。
 * そのため Node.js だけで試験できる（server/test/handler.test.mjs）。
 *
 * 守ること:
 * - アプリは「何を聞くか」の文章を送れない。用途（task）と材料（食品名・レシートの文字）だけを受け取り、
 *   聞く文章はサーバーが組み立てる。どんな質問でも Claude に流せる入口にしないため。
 * - 期限の日数は AI に決めさせない（食品の安全に関わるため）。用途は分類とレシートの読み取りだけ。
 * - 受け取ったものは保存しない。数えるのは回数だけ。
 */

/* 用途ごとの無料の回数（ひと月・端末ごと）。サブスクができたら、課金した人はここを外す */
export const DEFAULT_LIMITS = {
  category: 100,   // 見本帳に無い食品名の分類（登録のたびに自動で呼ばれる。1回とても安い）
  receipt: 10,     // レシートの読み取り
  ipDaily: 300,    // 同じ IP アドレスから一日に受ける回数（入れ直して回数を戻す使い方を抑える）
  globalMonthly: 20000, // サーバー全体のひと月の回数（作者の財布を守る最後の止め）
};

const TASKS = ['category', 'receipt'];
const MAX_BODY = 20000;

function limitsFrom(env) {
  const num = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);
  return {
    category: num(env.FREE_CATEGORY_MONTHLY, DEFAULT_LIMITS.category),
    receipt: num(env.FREE_RECEIPT_MONTHLY, DEFAULT_LIMITS.receipt),
    ipDaily: num(env.IP_DAILY, DEFAULT_LIMITS.ipDaily),
    globalMonthly: num(env.GLOBAL_MONTHLY, DEFAULT_LIMITS.globalMonthly),
  };
}

/* 日本時間で数える（月の切り替えが利用者の感覚と合うように） */
function jstNow(now) {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString();
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    },
  });
}

/** 材料が決まった形かを確かめる。違えば null */
function validInput(task, input) {
  if (task === 'category') {
    return typeof input === 'string' && input.trim().length >= 1 && input.length <= 60 ? input.trim() : null;
  }
  if (!Array.isArray(input) || input.length === 0 || input.length > 120) return null;
  if (!input.every((row) => typeof row === 'string' && row.length <= 100)) return null;
  return input;
}

/**
 * @param request Request
 * @param env     環境の設定（回数の上限など）
 * @param deps    { quota: { use(keys, limits), refund(keys) }, ask(task, input), now() }
 */
export async function handle(request, env, deps) {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '86400',
      },
    });
  }
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/') return json(200, { ok: true, name: 'fridge-map-ai' });
  if (request.method !== 'POST' || url.pathname !== '/v1/ai') return json(404, { error: 'not_found' });

  const text = await request.text();
  if (text.length > MAX_BODY) return json(413, { error: 'too_large' });
  let body;
  try { body = JSON.parse(text); } catch (e) { return json(400, { error: 'bad_json' }); }
  if (!body || typeof body !== 'object') return json(400, { error: 'bad_request' });

  const { task, installId } = body;
  if (!TASKS.includes(task)) return json(400, { error: 'bad_task' });
  if (typeof installId !== 'string' || !/^[0-9a-f-]{36}$/.test(installId)) return json(400, { error: 'bad_install_id' });
  const input = validInput(task, body.input);
  if (input === null) return json(400, { error: 'bad_input' });

  const limits = limitsFrom(env);
  const stamp = jstNow(deps.now());
  const month = stamp.slice(0, 7);
  const day = stamp.slice(0, 10);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const keys = {
    install: `m:${month}:${task}:${installId}`,
    ip: `d:${day}:ip:${ip}`,
    global: `m:${month}:global`,
  };
  const used = await deps.quota.use(keys, { install: limits[task], ip: limits.ipDaily, global: limits.globalMonthly });
  if (!used.ok) {
    return json(429, { error: 'limit', reason: used.reason, limit: limits[task], remaining: 0 });
  }

  try {
    const result = await deps.ask(task, input);
    return json(200, { result, limit: limits[task], remaining: used.remaining });
  } catch (error) {
    /* 運用で原因を追えるよう、失敗の種類だけを残す（食品名やレシートの中身は残さない） */
    console.error('upstream failed', task, error && error.status, error && error.name);
    /* 答えられなかった分は数えない */
    await deps.quota.refund(keys);
    return json(502, { error: 'upstream', limit: limits[task], remaining: used.remaining + 1 });
  }
}
