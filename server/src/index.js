/*
 * Cloudflare Workers の入口。受け口（handler.js）に、回数の数え方（Durable Object）と Claude の呼び方をつなぐ。
 */
import { DurableObject } from 'cloudflare:workers';
import { handle } from './handler.js';
import { makeAsk } from './claude.js';

/**
 * 回数を数えるところ。サーバー全体で一つだけ置き、同時に来ても数え間違えないようにする。
 * 保存するのは「どの鍵（月・用途・端末の番号など）で何回使ったか」だけ。食材のことは何も残さない。
 */
export class Quota extends DurableObject {
  async use(keys, limits) {
    const names = ['install', 'ip', 'global'];
    const now = await this.ctx.storage.get(names.map((name) => keys[name]));
    const count = (name) => now.get(keys[name]) || 0;
    const over = names.find((name) => count(name) >= limits[name]);
    if (over) return { ok: false, reason: over };
    await this.ctx.storage.put(Object.fromEntries(names.map((name) => [keys[name], count(name) + 1])));
    this.cleanUpLater();
    return { ok: true, remaining: limits.install - count('install') - 1 };
  }

  async refund(keys) {
    const names = ['install', 'ip', 'global'];
    const now = await this.ctx.storage.get(names.map((name) => keys[name]));
    await this.ctx.storage.put(Object.fromEntries(names.map((name) => [keys[name], Math.max(0, (now.get(keys[name]) || 0) - 1)])));
  }

  /* 一日に一度、前の月より古い数を消す（数え続けて溜まらないように） */
  async cleanUpLater() {
    if (await this.ctx.storage.getAlarm()) return;
    await this.ctx.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
  }

  async alarm() {
    const stamp = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const thisMonth = stamp.toISOString().slice(0, 7);
    stamp.setUTCMonth(stamp.getUTCMonth() - 1);
    const lastMonth = stamp.toISOString().slice(0, 7);
    const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const old = [...(await this.ctx.storage.list()).keys()].filter((key) => {
      if (key.startsWith('m:')) return ![thisMonth, lastMonth].includes(key.slice(2, 9));
      if (key.startsWith('d:')) return key.slice(2, 12) !== today;
      return false;
    });
    for (let i = 0; i < old.length; i += 128) await this.ctx.storage.delete(old.slice(i, i + 128));
  }
}

export default {
  async fetch(request, env) {
    const quota = env.QUOTA.get(env.QUOTA.idFromName('global'));
    return handle(request, env, { quota, ask: makeAsk(env), now: () => Date.now() });
  },
};
