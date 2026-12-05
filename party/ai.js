// Server-side AI dialogue. If the room has an Anthropic key, houseguests are
// voiced by Claude (chatter-aware prompts); otherwise the built-in engine.
// Every function reports `usedAi` alongside its result so the client can show
// its tiny "AI active vs offline" indicator (see src/ai/status.js).

import {
  buildChatSystemPrompt, buildThreadMessages,
  buildJurorQuestionPrompt, buildOpponentAnswerPrompt, buildJurorVotePrompt,
  buildGroupSystemPrompt, buildDiarySystemPrompt, buildOpenerPrompt, stripStamp, cleanSpoken } from '../src/ai/prompts.js';
import {
  fallbackChat, fallbackJurorQuestion, fallbackJurorVote, fallbackGroupChat, fallbackDiary, fallbackOpener, fallbackFinalistAnswer,
} from '../src/ai/fallback.js';
import { validateNarrative, groundedChat, groundedAsk, resolveFinalist } from '../src/ai/grounding.js';
import { extractJson } from '../src/ai/claude.js';

const MODEL = 'claude-sonnet-5';

// Set by the room (party/server.js): the operator's shared key and its daily
// cap. Calls made with that key are refused once the cap is reached, which
// every caller below already treats as "use the offline engine".
let sharedKeyBudget = null;
export function setSharedKeyBudget(b) { sharedKeyBudget = b; }

async function callClaude(apiKey, system, messages, maxTokens = 600, temperature = 1.0) {
  const metered = sharedKeyBudget && apiKey === sharedKeyBudget.key;
  const settle = metered ? await sharedKeyBudget.reserve({ system, messages, maxTokens }) : null;
  if (metered && !settle) throw new Error('daily AI budget reached');
  let data;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      // Sonnet 5 rejects non-default sampling settings. Short game dialogue
      // reserves its bounded output budget for the reply rather than thinking.
      body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, thinking: { type: 'disabled' }, system, messages }),
    });
    if (!res.ok) throw new Error('claude ' + res.status);
    data = await res.json();
  } catch (err) {
    if (settle) await settle(null); // release the hold: nothing was billed
    throw err;
  }
  if (settle) await settle(data.usage);
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

const auditor = (key) => async ({system, messages, maxTokens, temperature}) => extractJson(await callClaude(key, system, messages, maxTokens, temperature));

// g: full engine game; npcId: houseguest being spoken to; chatterId: the human
// engine id; thread: prior [{who:'you'|'them', text}] for this pair.
export async function serverNpcChat(g, npcId, playerMsg, chatterId, thread, apiKey) {
  if (apiKey) {
    try {
      const system = buildChatSystemPrompt(g, npcId, chatterId);
      // buildThreadMessages reads g.threads[npcId]; feed our per-pair thread.
      const saved = g.threads[npcId];
      g.threads[npcId] = thread;
      const messages = buildThreadMessages(g, npcId, playerMsg);
      g.threads[npcId] = saved;
      const json = await groundedChat({ g, speakerId: npcId, listenerId: chatterId, utterance: playerMsg, system, messages, askJson: auditor(apiKey) });
      if (json && json.reply) return { reply: String(json.reply).slice(0, 600), effects: json.effects || {}, usedAi: true };
    } catch (err) {
      // fall through to the built-in engine
    }
  }
  return { ...fallbackChat(g, npcId, playerMsg, chatterId), usedAi: false };
}

// A houseguest who walked up to a player speaks first. Returns { reply, usedAi }.
export async function serverNpcOpener(g, npcId, reason, chatterId, apiKey) {
  if (apiKey) {
    try {
      const json = await groundedAsk({
        g, speakerId: npcId, listenerId: chatterId, askJson: auditor(apiKey), maxTokens: 400,
        system: buildOpenerPrompt(g, npcId, reason, chatterId), prompt: '(The player turns to you as you walk over.)',
        usable: (d) => !!String(d.reply || '').trim(),
      });
      const reply = stripStamp(String(json.reply)).slice(0, 500);
      if (reply) return { reply, usedAi: true };
    } catch (err) {
      // fall through to the built-in engine
    }
  }
  return { reply: fallbackOpener(g, npcId, reason, chatterId), usedAi: false };
}

// AI juror asks each finalist one question. Returns { questionForF1, questionForF2, toneNote, usedAi }.
export async function serverJurorQuestion(g, jurorId, finalists, apiKey) {
  if (apiKey) {
    try {
      const json = await groundedAsk({
        g, speakerId: jurorId, listenerId: finalists, askJson: auditor(apiKey), maxTokens: 600,
        system: buildJurorQuestionPrompt(g, jurorId, finalists), prompt: 'Ask your questions now.',
        usable: (d) => !!(String(d.questionForF1 || '').trim() && String(d.questionForF2 || '').trim()),
        options: { citations: ['evidenceForF1', 'evidenceForF2'], addressed: { questionForF1: finalists[0], questionForF2: finalists[1] } },
      });
      if (json && json.questionForF1 && json.questionForF2) return { ...json, questionForF1: cleanSpoken(json.questionForF1, 420), questionForF2: cleanSpoken(json.questionForF2, 420), usedAi: true };
    } catch (err) {
      // fall through to the built-in engine
    }
  }
  return { ...fallbackJurorQuestion(g, jurorId, finalists), usedAi: false };
}

// AI finalist answers a juror's question. Returns { reply, usedAi }.
export async function serverOpponentAnswer(g, opponentId, jurorId, question, apiKey) {
  if (apiKey) {
    try {
      const json = await groundedAsk({
        g, speakerId: opponentId, listenerId: jurorId, askJson: auditor(apiKey), maxTokens: 450,
        system: buildOpponentAnswerPrompt(g, opponentId, jurorId, question), prompt: 'Answer the juror now.',
        usable: (d) => !!String(d.reply || '').trim(),
        options: { utterance: question },
      });
      if (json && json.reply) return { reply: cleanSpoken(json.reply, 650), usedAi: true };
    } catch (err) {
      // fall through
    }
  }
  return { reply: fallbackFinalistAnswer(g, opponentId, jurorId, question), usedAi: false };
}

// AI juror casts a vote after hearing both answers. Returns { vote, reasoning, usedAi }.
export async function serverJurorVote(g, jurorId, finalists, qa, apiKey) {
  if (apiKey) {
    try {
      const json = await groundedAsk({
        g, speakerId: jurorId, listenerId: finalists, askJson: auditor(apiKey), maxTokens: 600,
        system: buildJurorVotePrompt(g, jurorId, finalists, qa), prompt: 'Cast your vote now.',
        prepare: (d) => { d.vote = resolveFinalist(g, d.vote, finalists) ?? d.vote; },
        usable: (d) => finalists.includes(d.vote),
        options: { qa, citations: ['evidenceIds'] },
      });
      if (json && json.vote && finalists.includes(json.vote)) {
        return { vote: json.vote, reasoning: cleanSpoken(json.reasoning || '', 380), usedAi: true };
      }
    } catch (err) {
      // fall through
    }
  }
  const fb = fallbackJurorVote(g, jurorId, finalists, qa);
  return { vote: fb.vote, reasoning: fb.reasoning, usedAi: false };
}

// AI members of a group conversation reply (and form opinions) at once.
// aiMemberIds: only the AI-controlled participants — human members answer
// through their own client turns, not this call. Returns
// { replies: [{id, reply}], effects: {id: {...}}, promiseMade, allianceProposal, usedAi }.
export async function serverGroupChat(g, aiMemberIds, chatterId, playerMsg, history, apiKey) {
  if (apiKey && aiMemberIds.length) {
    try {
      const msgs = history.slice(-14).map((m) => ({
        role: m.who === 'you' ? 'user' : 'assistant',
        content: m.who === 'you' ? m.text : JSON.stringify({ replies: [{ id: m.id, reply: m.text }] }),
      }));
      msgs.push({ role: 'user', content: playerMsg });
      if (msgs[0]?.role === 'assistant') msgs.unshift({ role: 'user', content: '(The group gathers.)' });
      const text = await callClaude(
        apiKey,
        buildGroupSystemPrompt(g, aiMemberIds, chatterId),
        msgs,
        Math.min(3000, 700 + aiMemberIds.length * 300)
      );
      const json = extractJson(text);
      await validateNarrative(g, aiMemberIds, chatterId, json, auditor(apiKey), { utterance: playerMsg });
      if (json && Array.isArray(json.replies)) return { ...json, usedAi: true };
    } catch (err) {
      // fall through to the built-in engine
    }
  }
  return { ...fallbackGroupChat(g, aiMemberIds, playerMsg, chatterId), usedAi: false };
}

// Diary Room: zero game-state side effects, purely reflective. Returns { reply, usedAi }.
export async function serverDiaryChat(g, speakerId, diaryLog, apiKey) {
  if (apiKey) {
    try {
      const msgs = diaryLog.slice(-10).map((m) => ({
        role: m.who === 'you' ? 'user' : 'assistant',
        content: m.who === 'you' ? m.text : JSON.stringify({ reply: m.text }),
      }));
      const text = await callClaude(apiKey, buildDiarySystemPrompt(g, speakerId), msgs, 300);
      const json = extractJson(text);
      if (json && json.reply) return { reply: String(json.reply).slice(0, 400), usedAi: true };
    } catch (err) {
      // fall through
    }
  }
  return { reply: fallbackDiary(g).reply, usedAi: false };
}
