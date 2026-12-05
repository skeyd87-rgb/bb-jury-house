// Daily spend cap for the operator's shared ANTHROPIC_API_KEY.
//
// The page and this repo are public, and the Origin check on /api/chat only
// stops browsers: any script can send the header. So the real limit is money.
// Every call made with the shared key (single-player /api/chat and the AI in
// online rooms) adds its cost to a per-day counter, and once the day's cap is
// reached the shared key stops being used until midnight UTC: single player
// gets a 503 (the client's no-key path, the offline writer takes over) and
// rooms fall back to the offline engine. A host's own key is never counted.
//
// Cap: DAILY_AI_BUDGET_USD (a wrangler var or secret), default $10.

// claude-sonnet-5, US dollars per token.
const PRICE_IN = 2 / 1e6;
const PRICE_OUT = 10 / 1e6;
const DEFAULT_CAP_USD = 10;

export function dailyCapUsd(env) {
  const v = Number(env?.DAILY_AI_BUDGET_USD);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_CAP_USD;
}

export function costOf(usage) {
  if (!usage) return 0;
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return input * PRICE_IN + (usage.output_tokens || 0) * PRICE_OUT;
}

const today = (now = new Date()) => now.toISOString().slice(0, 10);

function counter(env, now) {
  if (!env?.RATE_LIMITER) return null;
  return env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`spend:${today(now)}`));
}

async function spend(env, add, now) {
  const stub = counter(env, now);
  if (!stub) return 0;
  const res = await stub.fetch(`https://rate-limiter/spend?add=${add}`);
  return Number((await res.json()).spent) || 0;
}

// True while today's spend is under the cap. A counter that cannot be read
// fails closed: an outage must not turn into an unmetered key.
export async function underBudget(env, now = new Date()) {
  if (!env?.RATE_LIMITER) return true; // no counter bound (local tests): nothing to meter
  try {
    return (await spend(env, 0, now)) < dailyCapUsd(env);
  } catch {
    return false;
  }
}

export async function recordSpend(env, usage, now = new Date()) {
  const usd = costOf(usage);
  if (!(usd > 0)) return;
  try {
    await spend(env, usd, now);
  } catch {
    // Best effort: a missed record undercounts one call.
  }
}

export class BudgetExceeded extends Error {
  constructor() {
    super('daily AI budget reached');
    this.budget = true;
  }
}
