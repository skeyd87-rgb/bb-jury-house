// Daily spend cap on the shared key (party/budget.js).
import assert from 'node:assert/strict';
import { reserve, costOf, estimateCost, dailyCapUsd } from '../party/budget.js';

// A stand-in for the RateLimiter Durable Object's /reserve and /spend, with
// the same semantics: one request at a time, check-and-hold in one step.
function fakeEnv(extra = {}) {
  const days = new Map();
  return {
    days,
    ...extra,
    RATE_LIMITER: {
      idFromName: (name) => name,
      get: (name) => ({
        fetch: async (url) => {
          await null; // let other callers interleave, as concurrent requests would
          const u = new URL(url);
          let spent = days.get(name) || 0;
          let allowed = true;
          let add = Number(u.searchParams.get('add')) || 0;
          if (u.pathname === '/reserve') {
            const est = Number(u.searchParams.get('est'));
            allowed = spent + est <= Number(u.searchParams.get('cap'));
            add = allowed ? est : 0;
          }
          spent = Math.max(spent + add, 0);
          days.set(name, spent);
          return { json: async () => ({ spent, allowed }) };
        },
      }),
    },
  };
}

const call = (inChars, maxTokens) => ({ system: 'x'.repeat(inChars), messages: [], maxTokens });
const day = new Date('2026-12-05T10:00:00Z');
const spentOn = (env, d = '2026-12-05') => env.days.get(`spend:${d}`) || 0;

const tests = {
  'sonnet pricing: 1M in + 100k out is $3': () => {
    assert.equal(Math.round(costOf({ input_tokens: 1e6, output_tokens: 1e5 }) * 100) / 100, 3);
  },
  'the estimate is an upper bound on a typical call': () => {
    // 30,000 characters in and a 700-token cap; the real call used 7,500 + 300 tokens.
    assert.ok(estimateCost(call(30000, 700)) > costOf({ input_tokens: 7500, output_tokens: 300 }));
  },
  'the estimate bounds dense scripts too (Codex review on #11)': () => {
    // 10,000 CJK characters can be ~10,000+ tokens; 3 UTF-8 bytes each.
    const req = { system: '漢'.repeat(10000), messages: [], maxTokens: 100 };
    assert.ok(estimateCost(req) >= costOf({ input_tokens: 20000, output_tokens: 100 }));
  },
  'cap defaults to $10 and reads DAILY_AI_BUDGET_USD': () => {
    assert.equal(dailyCapUsd({}), 10);
    assert.equal(dailyCapUsd({ DAILY_AI_BUDGET_USD: '2.5' }), 2.5);
    assert.equal(dailyCapUsd({ DAILY_AI_BUDGET_USD: 'nonsense' }), 10);
  },
  'settling swaps the hold for the real cost': async () => {
    const env = fakeEnv();
    const settle = await reserve(env, call(30000, 700), day);
    assert.ok(spentOn(env) > 0.02); // held
    await settle({ input_tokens: 7500, output_tokens: 300 });
    assert.equal(Math.round(spentOn(env) * 1e6), Math.round(costOf({ input_tokens: 7500, output_tokens: 300 }) * 1e6));
  },
  'a failed call releases its hold': async () => {
    const env = fakeEnv();
    const settle = await reserve(env, call(30000, 700), day);
    await settle(null);
    assert.equal(spentOn(env), 0);
  },
  'a burst of concurrent calls cannot overshoot the cap (Codex review on #9)': async () => {
    const env = fakeEnv({ DAILY_AI_BUDGET_USD: '1' });
    // Each worst-case call: 120k bytes in, 3,000 out = about $0.27.
    const req = call(120000, 3000);
    const settles = await Promise.all(Array.from({ length: 400 }, () => reserve(env, req, day)));
    const admitted = settles.filter(Boolean);
    assert.ok(admitted.length > 0 && admitted.length <= Math.floor(1 / estimateCost(req)));
    await Promise.all(admitted.map((s) => s({ input_tokens: 40000, output_tokens: 3000 })));
    assert.ok(spentOn(env) <= 1, `spent ${spentOn(env)}`);
  },
  'once the cap is reached, calls are refused for the rest of the day': async () => {
    const env = fakeEnv({ DAILY_AI_BUDGET_USD: '1' });
    const s = await reserve(env, call(3000, 100), day);
    await s({ input_tokens: 500000, output_tokens: 0 }); // $1.00
    assert.equal(await reserve(env, call(3000, 100), day), null);
  },
  'a new UTC day starts from zero': async () => {
    const env = fakeEnv({ DAILY_AI_BUDGET_USD: '1' });
    const s = await reserve(env, call(3000, 100), new Date('2026-12-05T23:00:00Z'));
    await s({ input_tokens: 500000 });
    assert.equal(await reserve(env, call(3000, 100), new Date('2026-12-05T23:59:00Z')), null);
    assert.notEqual(await reserve(env, call(3000, 100), new Date('2026-12-06T00:01:00Z')), null);
  },
  'an unreachable counter fails closed': async () => {
    const env = { RATE_LIMITER: { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error('down'); } }) } };
    assert.equal(await reserve(env, call(10, 10)), null);
  },
  'no counter bound (local dev) is not metered': async () => {
    assert.equal(typeof (await reserve({}, call(10, 10))), 'function');
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('PASS', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
}
console.log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} budget regressions passed`);
if (failed) process.exit(1);
