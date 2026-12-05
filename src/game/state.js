// Central game state. The engine owns all social truth: trust, threat,
// promises, betrayals, grudges, alliances, gossip. Claude only proposes
// effects; applyEffects() in social.js is the sole mutator of relationships.

import { CAST, PLAYER_ID, playerContestant } from './cast.js';

const SAVE_KEY = 'bbjury.save.v1';

// `shuffle` deals a fresh backstory (who is allied, who distrusts whom, who
// the player's Day Ones are) and nudges personalities a little, so no two
// seasons open the same way. Without it the season opens on CLASSIC, which the
// regression suites and the live replays are written against.
export function newGame(playerName, { shuffle = false, rand = Math.random } = {}) {
  const player = playerContestant(playerName);
  const houseguests = [player, ...CAST.map((c) => ({ ...c, personality: shuffle ? nudge(c.personality, rand) : { ...c.personality } }))];
  const backstory = shuffle ? randomBackstory(rand) : CLASSIC;
  const ids = houseguests.map((h) => h.id);

  const social = {};
  for (const a of ids) {
    social[a] = {};
    for (const b of ids) {
      if (a === b) continue;
      social[a][b] = {
        trust: 50 + jitter(12), // how much a trusts b
        threat: 30 + jitter(10), // how big a threat a thinks b is
        bond: 40 + jitter(15), // personal affection independent of game
      };
    }
  }
  for (const [a, b, k, d] of backstory.bumps) social[a][b][k] = clamp(social[a][b][k] + d);

  return {
    version: 1,
    playerName: player.name,
    week: 1,
    phase: 'week_intro', // see season.js PHASES
    houseguests,
    evicted: [], // ids in eviction order; all go to jury (we start at jury phase)
    jury: [],
    hoh: null,
    lastHoh: null, // outgoing HoH — barred from the next HoH comp
    nominees: [],
    vetoHolder: null,
    vetoUsed: null, // { holderId, savedId, replacementId } | null
    pendingRenom: null, // { holder, savedId } while a replacement is being chosen
    // Per-NPC durable memory
    memory: initMemory(ids),
    // Alliances: { id, name, members:[], formedWeek, dead }
    alliances: backstory.alliances.map((al) => ({ ...al, members: [...al.members], lastActive: 1, dead: false })),
    playerAlliances: ['al3'], // alliance ids the player belongs to
    promises: [], // { id, from, to, text, week, kind, status: 'open'|'kept'|'broken' }
    events: [], // season log: { week, phase, type, text, actors }
    social,
    compHistory: [], // { week, type:'hoh'|'veto', winner, scores }
    voteHistory: [], // { week, evicted, votes: {voterId: nomineeId} }
    juryQA: null, // built during finale
    pendingApproach: null, // NPC who wants to talk to the player
    threads: {}, // per-npc chat transcript [{who:'you'|'them', text}]
    diary: [], // diary room transcript
    chatTurnsThisPhase: 0,
    settings: { musicOn: true },
    rngSeed: Math.floor(Math.random() * 1e9),
  };
}

function initMemory(ids) {
  const mem = {};
  for (const id of ids) {
    mem[id] = {
      grudges: [], // { againstId, reason, week, severity 1-3 }
      betrayalsWitnessed: [], // { byId, victimId, what, week }
      promisesHeard: [], // ids into promises[]
      gossipHeard: [], // { text, aboutId, fromId, week, believed }
      convoSummaries: [], // { withId, week, summary } — rolling, capped
      juryNotes: [], // filled when they enter jury: what they'll remember
      lastPlayerTopics: [],
    };
  }
  return mem;
}

// Starting-house texture: pre-jury history the player walks into.
// A backstory is the house as the player finds it: three alliances formed
// "before the season" (the player's own is always al3) and a list of
// [from, to, 'trust'|'threat'|'bond', delta] nudges to the social graph.
function playerWelcome(bumps, dayOnes, warm) {
  // The player didn't arrive from nowhere: they survived to jury phase.
  // Day Ones trust them, a few others like them, nobody sees a comp threat yet.
  const [d1, d2] = dayOnes;
  bumps.push([d1, PLAYER_ID, 'trust', 26], [d1, PLAYER_ID, 'bond', 20], [d2, PLAYER_ID, 'trust', 24], [d2, PLAYER_ID, 'bond', 22]);
  bumps.push(...warm);
  for (const c of CAST) bumps.push([c.id, PLAYER_ID, 'trust', 8], [c.id, PLAYER_ID, 'threat', -8]);
}

function allianceTrust(bumps, members, d) {
  for (const [a, b] of pairs(members)) bumps.push([a, b, 'trust', d], [b, a, 'trust', d]);
}

function everyoneUnderrates(bumps, id, d) {
  for (const s of [PLAYER_ID, ...CAST.map((c) => c.id)]) if (s !== id) bumps.push([s, id, 'threat', d]);
}

export const CLASSIC = (() => {
  const bumps = [];
  allianceTrust(bumps, ['marcus', 'rae', 'zoe'], 22); // Quiet Storm
  allianceTrust(bumps, ['flynn', 'nash', 'tessa'], 14); // House Money (looser)
  bumps.push(
    ['bev', 'flynn', 'trust', -20], ['bev', 'flynn', 'bond', -15], ['flynn', 'bev', 'threat', 10], // Bev sees through Flynn
    ['nash', 'marcus', 'threat', 18], // Nash smells the mastermind
    ['zoe', 'nash', 'threat', 15], // chaos scares the superfan
    ['gus', 'marcus', 'trust', -10], // Gus quietly doesn't buy it
    ['rae', 'marcus', 'trust', 15], // Rae is all-in on Marcus
    ['tessa', 'rae', 'threat', 12],
  );
  everyoneUnderrates(bumps, 'gus', -12);
  everyoneUnderrates(bumps, 'tessa', -10);
  playerWelcome(bumps, ['rae', 'bev'], [
    ['gus', PLAYER_ID, 'trust', 12], ['gus', PLAYER_ID, 'bond', 14],
    ['marcus', PLAYER_ID, 'trust', 10], // Marcus keeps assets close
    ['zoe', PLAYER_ID, 'bond', 8], ['flynn', PLAYER_ID, 'bond', 10],
  ]);
  return {
    alliances: [
      { id: 'al1', name: 'The Quiet Storm', members: ['marcus', 'rae', 'zoe'], formedWeek: -3 },
      { id: 'al2', name: 'House Money', members: ['flynn', 'nash', 'tessa'], formedWeek: -2 },
      { id: 'al3', name: 'The Day Ones', members: [PLAYER_ID, 'rae', 'bev'], formedWeek: -5 },
    ],
    bumps,
  };
})();

const ALLIANCE_NAMES = ['The Quiet Storm', 'House Money', 'The Night Shift', 'Backyard Council', 'The Fine Print', 'Second Wind', 'The Long Game', 'Cold Brew', 'Deadbolt', 'The Understudies', 'Late Checkout', 'The Slow Burn'];
const PLAYER_ALLIANCE_NAMES = ['The Day Ones', 'First Night', 'The Originals', 'Bunk Six'];

function shuffled(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// Same shape as CLASSIC: two NPC trios and two floaters. One Day One sits in
// a trio (torn loyalties), the other is a floater, as in the classic house.
export function randomBackstory(rand = Math.random) {
  const ids = shuffled(CAST.map((c) => c.id), rand);
  const tight = ids.slice(0, 3), loose = ids.slice(3, 6), floaters = ids.slice(6);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const between = (lo, hi) => Math.round(lo + rand() * (hi - lo));
  const bumps = [];
  allianceTrust(bumps, tight, between(18, 24));
  allianceTrust(bumps, loose, between(10, 16));
  // Someone in the tight trio is all-in on another member.
  const [fan, idol] = shuffled(tight, rand);
  bumps.push([fan, idol, 'trust', 15]);
  // Four cross-house reads, each between people who aren't allied.
  const allied = (a, b) => (tight.includes(a) && tight.includes(b)) || (loose.includes(a) && loose.includes(b));
  const reads = [
    (a, b) => [[a, b, 'trust', -20], [a, b, 'bond', -15], [b, a, 'threat', 10]], // sees through them
    (a, b) => [[a, b, 'threat', between(14, 18)]], // smells a mastermind
    (a, b) => [[a, b, 'trust', -10]], // quietly doesn't buy it
    (a, b) => [[a, b, 'threat', 12]],
  ];
  const used = new Set();
  for (const read of reads) {
    for (let tries = 0; tries < 30; tries++) {
      const a = pick(ids), b = pick(ids);
      if (a === b || allied(a, b) || used.has(a + b)) continue;
      used.add(a + b); bumps.push(...read(a, b)); break;
    }
  }
  const [under1, under2] = shuffled(ids, rand);
  everyoneUnderrates(bumps, under1, -12);
  everyoneUnderrates(bumps, under2, -10);
  const dayOnes = [pick(rand() < 0.5 ? tight : loose), pick(floaters)];
  const warm = shuffled(ids.filter((id) => !dayOnes.includes(id)), rand).slice(0, 4)
    .map((id, i) => [id, PLAYER_ID, i % 2 ? 'bond' : 'trust', between(8, 14)]);
  playerWelcome(bumps, dayOnes, warm);
  const names = shuffled(ALLIANCE_NAMES, rand);
  return {
    alliances: [
      { id: 'al1', name: names[0], members: tight, formedWeek: -between(2, 4) },
      { id: 'al2', name: names[1], members: loose, formedWeek: -between(1, 3) },
      { id: 'al3', name: pick(PLAYER_ALLIANCE_NAMES), members: [PLAYER_ID, ...dayOnes], formedWeek: -5 },
    ],
    bumps,
  };
}

// Up to ±6 on each trait: the same person, on a different day.
function nudge(p, rand) {
  const out = {};
  for (const [k, v] of Object.entries(p)) out[k] = clamp(v + Math.round((rand() * 2 - 1) * 6));
  return out;
}

function pairs(arr) {
  const out = [];
  for (let i = 0; i < arr.length; i++)
    for (let j = i + 1; j < arr.length; j++) out.push([arr[i], arr[j]]);
  return out;
}

function jitter(n) {
  return Math.round((Math.random() * 2 - 1) * n);
}

export function clamp(v, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, v));
}

// ---- Queries -------------------------------------------------------------

export function activeIds(g) {
  return g.houseguests.map((h) => h.id).filter((id) => !g.evicted.includes(id));
}

export function activeNpcIds(g) {
  return activeIds(g).filter((id) => id !== PLAYER_ID);
}

export function nameOf(g, id) {
  const h = g.houseguests.find((x) => x.id === id);
  return h ? h.name : id;
}

export function rel(g, a, b) {
  return g.social[a][b];
}

export function allianceOf(g, id) {
  return g.alliances.filter((al) => !al.dead && al.members.includes(id));
}

export function sharedAlliance(g, a, b) {
  return g.alliances.some((al) => !al.dead && al.members.includes(a) && al.members.includes(b));
}

export function openPromisesBetween(g, a, b) {
  return g.promises.filter(
    (p) => p.status === 'open' && ((p.from === a && p.to === b) || (p.from === b && p.to === a))
  );
}

// The full transcript: every line said to or by the player, in order, for the
// season record (game/record.js). `g.threads` keeps only the last 24 lines per
// houseguest because that is all a prompt needs; this keeps the season.
//   who: 'you' | a houseguest id | 'dr' (Diary Room) | 'note' (a game notice)
//   withId: the houseguest, 'diary', or 'group:a,b,c'
//   ai: true = the AI wrote it, false = the offline writer, undefined = n/a
// The room server keeps one transcript per player, outside the game object, and
// builds its lines with this.
export function transcriptEntry(g, who, withId, text, kind = 'chat', ai) {
  const entry = { w: g.week, p: g.phase, k: kind, with: withId, who, t: String(text ?? '').slice(0, 800) };
  if (ai !== undefined) entry.a = ai ? 1 : 0;
  return entry;
}
export function logLine(g, who, withId, text, kind = 'chat', ai) {
  const entry = transcriptEntry(g, who, withId, text, kind, ai);
  (g.transcript ||= []).push(entry);
  if (g.transcript.length > 4000) g.transcript.splice(0, g.transcript.length - 4000);
}

export function logEvent(g, type, text, actors = []) {
  g.events.push({ week: g.week, phase: g.phase, type, text, actors });
}

// ---- Save / load ---------------------------------------------------------

export function saveGame(g) {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(g));
  } catch (e) {
    console.warn('save failed', e);
  }
}

export function loadGame() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const g = JSON.parse(raw);
    if (g.version !== 1) return null;
    return g;
  } catch {
    return null;
  }
}

export function clearSave() {
  localStorage.removeItem(SAVE_KEY);
}
