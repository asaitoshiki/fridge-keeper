/*
 * Claude への聞き方。用途ごとに聞く文章と、返してほしい JSON の形を決める。
 * APIキーは Cloudflare の秘密の設定（ANTHROPIC_API_KEY）にだけ置き、リポジトリには入れない。
 */
import Anthropic from '@anthropic-ai/sdk';

/* アプリの src/domain.js の CATEGORY_LABELS と同じもの。分類を足したら両方を直す */
const CATEGORY_LABELS = {
  VEGETABLE: '野菜',
  FRUIT: '果物',
  MEAT_FISH: '肉・魚',
  DAIRY: '乳製品',
  EGG: '卵',
  PROCESSED: '加工食品',
  FROZEN: '冷凍食品',
  SEASONING: '調味料',
  DRINK: '飲料',
  OTHER: 'その他',
};
const KEYS = Object.keys(CATEGORY_LABELS);

const TASKS = {
  /* 見本帳に無い食品名の分類 */
  category: {
    maxTokens: 1024,
    prompt: (name) => [
      '次の食品名に最もよく当てはまる分類を1つ選んでください。',
      `分類: ${KEYS.map((key) => `${key}=${CATEGORY_LABELS[key]}`).join(', ')}`,
      `食品名: ${name}`,
    ].join('\n'),
    schema: {
      type: 'object',
      properties: { category: { type: 'string', enum: KEYS } },
      required: ['category'],
      additionalProperties: false,
    },
    clean: (reply) => (KEYS.includes(reply.category) ? reply.category : 'OTHER'),
  },

  /* レシートの文字から、買った食べ物と飲み物を拾う */
  receipt: {
    maxTokens: 4096,
    prompt: (rows) => [
      '次はスーパーのレシートを文字認識で読んだ行です。読み違いが混ざっています。',
      '買った食べ物と飲み物だけを拾い、家庭でふつうに呼ぶ短い日本語の名前に直してください。',
      '例: 「ｺｸｻﾝﾌﾞﾀﾊﾞﾗｳｽｷﾞﾘ」→「豚バラ肉」、「ﾒｲｼﾞｵｲｼｲｷﾞｭｳﾆｭｳ」→「牛乳」、「ﾜｶﾄﾞﾘﾓﾓ」→「鶏もも肉」。',
      '洗剤・袋・日用品・割引・合計・税・ポイントなど、食べ物でない行は入れないでください。',
      '同じものが何行かあれば一つにまとめ、数を足してください。数が分からなければ1にしてください。',
      '',
      rows.join('\n'),
    ].join('\n'),
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, quantity: { type: 'integer' } },
            required: ['name', 'quantity'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    clean: (reply) => (Array.isArray(reply.items) ? reply.items : [])
      .filter((item) => item && typeof item.name === 'string' && item.name.trim())
      .slice(0, 60)
      .map((item) => ({
        name: item.name.trim().slice(0, 30),
        quantity: Number.isInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 30 ? item.quantity : 1,
      })),
  },
};

/**
 * 用途と材料から Claude に聞き、整えた答えを返す。うまくいかなければ投げる（受け口が回数を戻す）。
 * 考える量（effort）は low にする。短い仕事で、考える分も料金に入るため。
 */
export function makeAsk(env, fetchForTest) {
  const client = new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY,
    maxRetries: 1,
    timeout: 30_000,
    /* 試験のときだけ、通信を差し替える */
    ...(fetchForTest ? { fetch: fetchForTest } : {}),
    /* 手元で通しの確かめをするときだけ、Claude の代わりの住所を指す（本番では設定しない） */
    ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
  });
  const model = env.AI_MODEL || 'claude-haiku-5-5';
  return async (task, input) => {
    const spec = TASKS[task];
    const response = await client.messages.create({
      model,
      max_tokens: spec.maxTokens,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: spec.schema } },
      messages: [{ role: 'user', content: spec.prompt(input) }],
    });
    if (response.stop_reason !== 'end_turn') throw new Error(`stop_reason: ${response.stop_reason}`);
    const text = response.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
    return spec.clean(JSON.parse(text));
  };
}
