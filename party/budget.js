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

// Upper-bound cost of a call before it is made. A token is at least one byte
// of UTF-8, so the byte count bounds the input tokens whatever the language
// (a characters-per-token ratio does not: dense scripts run under one). Plus
// the full output cap. For English this holds about four times the real cost
// until the call settles.
const encoder = new TextEncoder();
export function estimateCost({ system = '', messages = [], maxTokens = 700 } = {}) {
  const bytes = encoder.encode(String(system)).length + encoder.encode(JSON.stringify(messages)).length;
  return bytes * PRICE_IN + (Number(maxTokens) || 700) * PRICE_OUT;
}

const today = (now = new Date()) => now.toISOString().slice(0, 10);

function counter(env, day) {
  return env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`spend:${day}`));
}

// Admit a call only if its estimated cost still fits under today's cap, and
// hold that amount in the counter while the call is in flight. The check and
// the hold are one Durable Object request, so a burst of concurrent calls
// cannot all pass against the same remaining balance. Returns null when the
// call is refused, else settle(usage), which swaps the hold for the real cost
// (settle(null) when the call failed releases it).
// A counter that cannot be reached fails closed: an outage must not turn
// into an unmetered key.
export async function reserve(env, request, now = new Date()) {
  const noop = async () => {};
  if (!env?.RATE_LIMITER) return noop; // no counter bound (local tests): nothing to meter
  const day = today(now);
  const est = estimateCost(request);
  try {
    const res = await counter(env, day).fetch(`https://rate-limiter/reserve?est=${est}&cap=${dailyCapUsd(env)}`);
    if (!(await res.json()).allowed) return null;
  } catch {
    return null;
  }
  return async (usage) => {
    const delta = costOf(usage) - est;
    if (!delta) return;
    try {
      await counter(env, day).fetch(`https://rate-limiter/spend?add=${delta}`);
    } catch {
      // The hold stays: we overcount one call rather than undercount it.
    }
  };
}

export class BudgetExceeded extends Error {
  constructor() {
    super('daily AI budget reached');
    this.budget = true;
  }
}
