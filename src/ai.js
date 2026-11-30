/* ===========================================================================
   AI の接続口 — 開発者の AI サーバー（server/、Cloudflare Workers）に頼む。

   このアプリは「端末内で完結し、データを外へ出さない」ことを前提に作ってある。
   AI はその例外なので、次のように切ってある。

   - 既定は無効。設定で有効にしない限り、通信は一切起きない
   - 送るのは用途（分類・レシート）と材料（食品名、レシートから読めた文字）と、端末ごとの番号だけ。
     在庫の一覧や記録は送らない。聞く文章はサーバーが組み立てる
   - APIキーはサーバーの秘密の設定にだけある。アプリにもリポジトリにも入れない
   - 無料の回数はサーバーが端末ごとに数える（サブスクができたら、課金した人は外す）
   - AI が無くても、どの機能も今までどおり動く。失敗したら黙って AI 無しの結果を使う
   =========================================================================== */

const AiAssist = (function () {
  'use strict';

  const SETTINGS_KEY = 'fridgekeeper.ai.v1';
  const INSTALL_KEY = 'fridgekeeper.ai.install';
  const QUOTA_KEY = 'fridgekeeper.ai.quota.v1';

  /**
   * AI サーバーの住所。server/ を Cloudflare に送ったあと、表示された URL（https://〜.workers.dev）をここに書く。
   * 空のあいだは AI を使えない（設定にそう出る）。試験では window.FRIDGE_AI_SERVER_URL で差し替える。
   */
  const DEFAULT_SERVER_URL = '';

  function serverUrl() {
    return (typeof window !== 'undefined' && window.FRIDGE_AI_SERVER_URL) || DEFAULT_SERVER_URL;
  }

  function defaults() {
    return { enabled: false };
  }

  function loadSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (!raw) return defaults();
      /* 前は自分の APIキーを入れて使っていた。鍵はもう要らないので、端末に残さず消す */
      if ('apiKey' in raw) saveSettings({ enabled: Boolean(raw.enabled) });
      return { enabled: Boolean(raw.enabled) };
    } catch (e) {
      return defaults();
    }
  }

  function saveSettings(settings) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ enabled: Boolean(settings.enabled) }));
    } catch (e) {
      /* 保存できなくてもアプリは動く。次回起動時に無効へ戻るだけ */
    }
  }

  /** サーバーの住所が決まっているか */
  function isConfigured() {
    return Boolean(serverUrl());
  }

  /** 有効になっていて、サーバーが用意されているか */
  function isReady() {
    return loadSettings().enabled && isConfigured();
  }

  /**
   * この端末の番号。無料の回数を端末ごとに数えるためだけに使う。入れ直すと変わる。
   * 名前や連絡先とは結び付かない、でたらめな番号（UUID v4 の形）。
   */
  function installId() {
    try {
      const saved = localStorage.getItem(INSTALL_KEY);
      if (saved) return saved;
    } catch (e) { /* 保存できない端末では毎回作る */ }
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    try { localStorage.setItem(INSTALL_KEY, id); } catch (e) { /* 保存できなくても使える */ }
    return id;
  }

  /* --- 残りの回数（サーバーの答えに付いてくる数を、表示のために控える） --- */

  function thisMonth() {
    return todayIso().slice(0, 7);
  }

  /** 用途ごとの今月の残り。まだ一度も使っていなければ null */
  function quotaFor(task) {
    try {
      const all = JSON.parse(localStorage.getItem(QUOTA_KEY) || '{}');
      const entry = all[task];
      return entry && entry.month === thisMonth() ? entry : null;
    } catch (e) {
      return null;
    }
  }

  function rememberQuota(task, limit, remaining) {
    if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return;
    try {
      const all = JSON.parse(localStorage.getItem(QUOTA_KEY) || '{}');
      all[task] = { month: thisMonth(), limit, remaining };
      localStorage.setItem(QUOTA_KEY, JSON.stringify(all));
    } catch (e) { /* 表示できないだけ */ }
  }

  /* --- 呼び出し ------------------------------------------------------------ */

  /** 画面に出せる言葉にした失敗。message をそのまま知らせに使う */
  class AiError extends Error {}

  const TASK_NAMES = { category: '食品名の分類', receipt: 'レシートの読み取り' };

  async function callServer(task, input) {
    if (!isConfigured()) throw new AiError('AI サーバーがまだ用意されていません');
    if (!loadSettings().enabled) throw new AiError('AI が有効になっていません');

    let res;
    try {
      res = await fetch(`${serverUrl()}/v1/ai`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task, installId: installId(), input }),
      });
    } catch (e) {
      throw new AiError('AI につながりませんでした。電波のある所でもう一度試してください');
    }
    const body = await res.json().catch(() => null);
    if (body) rememberQuota(task, body.limit, body.remaining);
    if (res.status === 429) {
      if (body && body.reason === 'install') {
        throw new AiError(`今月の無料の${TASK_NAMES[task]}（${body.limit}回）を使い切りました。来月またお使いください`);
      }
      throw new AiError('AI が混み合っています。しばらくしてから試してください');
    }
    if (!res.ok || !body) throw new AiError(`AI でエラーが起きました（${res.status}）`);
    return body.result;
  }

  /* --- 用途 ---------------------------------------------------------------- */

  /**
   * 商品名から分類を推す。見本帳に無い名前（「国産若鶏のから揚げ」など）のときだけ呼ぶ。
   * 期限の日数は AI に決めさせない。食品の安全に関わるので、表の値と目安の決まりで出す。
   */
  async function guessCategory(name) {
    const category = await callServer('category', String(name).slice(0, 60));
    return Object.prototype.hasOwnProperty.call(CATEGORY_LABELS, category) ? category : null;
  }

  /**
   * レシートから読めた文字の行から、買った食べ物と飲み物を拾う。
   * 半角カナや略した書き方（「ｺｸｻﾝﾜｶﾄﾞﾘﾓﾓ」など）を、ふつうの名前に直してもらう。
   */
  async function readReceipt(rows) {
    const items = await callServer('receipt', rows.slice(0, 120).map((row) => String(row).slice(0, 100)));
    return (Array.isArray(items) ? items : [])
      .filter((item) => item && typeof item.name === 'string' && item.name.trim())
      .map((item) => ({ name: item.name.trim().slice(0, 30), quantity: Math.max(1, Math.min(30, Number(item.quantity) || 1)) }));
  }

  /* 起動したらすぐ読み、前の版の APIキーが残っていれば消す */
  loadSettings();

  return { loadSettings, saveSettings, isReady, isConfigured, quotaFor, guessCategory, readReceipt, defaults, AiError };
})();
