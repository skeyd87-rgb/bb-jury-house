// Daily spend cap on the shared key (party/budget.js).
import assert from 'node:assert/strict';
import { underBudget, recordSpend, costOf, dailyCapUsd } from '../party/budget.js';

// A stand-in for the RateLimiter Durable Object's /spend endpoint.
function fakeEnv(extra = {}) {
  const days = new Map();
  return {
    days,
    ...extra,
    RATE_LIMITER: {
      idFromName: (name) => name,
      get: (name) => ({
        fetch: async (url) => {
          const add = Number(new URL(url).searchParams.get('add')) || 0;
          days.set(name, (days.get(name) || 0) + add);
          return { json: async () => ({ spent: days.get(name) }) };
        },
      }),
    },
  };
}

const tests = {
  'sonnet pricing: 1M in + 100k out is $3': () => {
    assert.equal(Math.round(costOf({ input_tokens: 1e6, output_tokens: 1e5 }) * 100) / 100, 3);
  },
  'cap defaults to $10 and reads DAILY_AI_BUDGET_USD': () => {
    assert.equal(dailyCapUsd({}), 10);
    assert.equal(dailyCapUsd({ DAILY_AI_BUDGET_USD: '2.5' }), 2.5);
    assert.equal(dailyCapUsd({ DAILY_AI_BUDGET_USD: 'nonsense' }), 10);
  },
  'spending up to the cap shuts the key off for the rest of the day': async () => {
    const env = fakeEnv({ DAILY_AI_BUDGET_USD: '1' });
    const day = new Date('2026-12-05T10:00:00Z');
    assert.equal(await underBudget(env, day), true);
    await recordSpend(env, { input_tokens: 300000, output_tokens: 20000 }, day); // $0.80
    assert.equal(await underBudget(env, day), true);
    await recordSpend(env, { input_tokens: 100000, output_tokens: 0 }, day); // $1.00
    assert.equal(await underBudget(env, day), false);
  },
  'a new UTC day starts from zero': async () => {
    const env = fakeEnv({ DAILY_AI_BUDGET_USD: '1' });
    await recordSpend(env, { input_tokens: 1e6 }, new Date('2026-12-05T23:00:00Z'));
    assert.equal(await underBudget(env, new Date('2026-12-05T23:59:00Z')), false);
    assert.equal(await underBudget(env, new Date('2026-12-06T00:01:00Z')), true);
  },
  'an unreadable counter fails closed': async () => {
    const env = { RATE_LIMITER: { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error('down'); } }) } };
    assert.equal(await underBudget(env), false);
  },
  'no counter bound (local dev) is not metered': async () => {
    assert.equal(await underBudget({}), true);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log('PASS', name); } catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
}
console.log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} budget regressions passed`);
if (failed) process.exit(1);
