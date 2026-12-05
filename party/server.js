import { rememberExchange } from '../src/game/knowledge.js';
// Cloudflare Durable Object room server (partyserver) — the authoritative
// multiplayer game. Phase 1: lobby (seats, claim/release, host, start).
// One Durable Object instance = one room = one season.
//
// Client connects with party name "room" (kebab of the `Room` DO binding).

import { Server, routePartykitRequest } from 'partyserver';
import { reserve } from './budget.js';
import { setSharedKeyBudget } from './ai.js';
import { CAST, PLAYER_ID } from '../src/game/cast.js';
import { newGame, activeIds, activeNpcIds, nameOf, logEvent, transcriptEntry } from '../src/game/state.js';
import { buildSeasonRecord, recordFilename } from '../src/game/record.js';
import {
  npcCompScore, decideNominations, applyNominations, vetoPlayers, decideVetoUse,
  decideReplacement, applyVetoSave, applyReplacement, applyVeto, evictionDesire,
  applyEviction, nextPhase, phaseLabel,
} from '../src/game/season.js';
import {
  simulateHouseLife, applyChatEffects, formOfficialAlliance, leaveAlliance, allianceWillingness, settleWeekPromises, applySpotted,
  applyEavesdrop, applyPulledAside, chooseApproacher,
} from '../src/game/social.js';
import { pickHuddlePair, huddleIntel, recordIntel, houseReadView } from '../src/game/intel.js';
import { fallbackChat, fallbackDiary } from '../src/ai/fallback.js';
import {
  serverNpcChat, serverJurorQuestion, serverOpponentAnswer, serverJurorVote,
  serverGroupChat, serverDiaryChat, serverNpcOpener,
} from './ai.js';

import { randomCompType } from '../src/game/competition-catalog.js';

// The 9 claimable houseguest seats: the 8 established cast + one "newcomer"
// seat (the single-player 'you' slot) whose occupant names their houseguest.
const SEAT_DEFS = [
  ...CAST.map((c) => ({ id: c.id, name: c.name, job: c.job, color: c.color, fixed: true })),
  { id: 'newcomer', name: 'Newcomer', job: 'Houseguest', color: 0xECE7DA, fixed: false },
];

// Messages that can change the turn; see runSerial.
// Run at most `n` async jobs at once (the same pool single player's finale
// uses): the jury's lines are prepared in the background, and all at once
// they would run into the per-minute limit.
function taskPool(n) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= n || !waiting.length) return;
    active++;
    const { job, resolve, reject } = waiting.shift();
    job().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (job) => new Promise((resolve, reject) => { waiting.push({ job, resolve, reject }); next(); });
}

const TURN_MESSAGES = new Set([
  'startSeason', 'advanceTurn', 'forceResolve', 'compScore', 'nominate', 'vetoDecision', 'replacement',
  'vote', 'finalCut', 'juryQuestion', 'juryAnswer', 'juryVote', 'claimLiveSeat', 'takeoverResponse',
]);

export class Room extends Server {
  constructor(ctx, env) {
    super(ctx, env);
    this.roomEnv = env;
    // Calls a room makes with the operator's shared key count against the
    // same daily cap as /api/chat. A host's own key is not metered.
    setSharedKeyBudget(env.ANTHROPIC_API_KEY ? {
      key: env.ANTHROPIC_API_KEY,
      reserve: (request) => reserve(env, request),
    } : null);
    this.state = null;
    this.game = null;
    this.turn = null; // current interactive turn (comp/nominate/vote/etc.)
    this.connToPlayer = new Map(); // connId -> playerId
    this.playerTokens = {}; // playerId -> private reconnect token, never broadcast
    // In-memory only (not persisted): outstanding "Form Alliance" invites
    // waiting on a real human response. inviteId -> { founder, name, aiAccepts,
    // aiDeclines, pendingHumans: Set<engineId>, responses: Map<engineId,bool>, timer }
    this.pendingAllianceInvites = new Map();
  }

  async onStart() {
    this.state = (await this.ctx.storage.get('state')) || this.freshLobby();
    this.game = (await this.ctx.storage.get('game')) || null;
    this.turn = (await this.ctx.storage.get('turn')) || null;
    this.apiKey = (await this.ctx.storage.get('apiKey')) || null; // host's key, never broadcast
    this.playerTokens = (await this.ctx.storage.get('playerTokens')) || {};
  }

  // The host's own key if they gave one, else the operator's shared server
  // key (Phase 4.5.5) if configured, else null (engine fallback covers AI).
  get effectiveApiKey() {
    return this.apiKey || this.roomEnv?.ANTHROPIC_API_KEY || null;
  }

  async saveGame() {
    await this.ctx.storage.put('game', this.game);
    await this.ctx.storage.put('turn', this.turn);
  }

  async persistTokens() {
    await this.ctx.storage.put('playerTokens', this.playerTokens);
  }

  makePlayerToken() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // Is a houseguest human-controlled?
  isHuman(engineId) {
    return !!(this.state.humanSeats && this.state.humanSeats[engineId]);
  }
  humanFor(engineId) {
    return this.state.humanSeats?.[engineId] || null;
  }
  // Human AND currently online — only these are prompted to act. A disconnected
  // human is played by AI until they reconnect (drop-in/out).
  isActiveHuman(engineId) {
    const pid = this.humanFor(engineId);
    return !!(pid && this.state.players[pid]?.online);
  }

  freshLobby() {
    const seats = {};
    for (const s of SEAT_DEFS) {
      seats[s.id] = { ...s, occupant: null, occupantName: null, connected: false };
    }
    return {
      code: this.name,
      phase: 'lobby', // 'lobby' | 'playing'
      hostPlayerId: null,
      seats,
      settings: { phaseSeconds: 1200 },
      players: {}, // playerId -> { name, seatId, online }
      humanSeats: {}, // engineHouseguestId -> playerId (who controls that houseguest)
    };
  }

  // Lobby seat id -> engine houseguest id. The 'newcomer' seat is the engine's
  // built-in 'you' slot; the 8 cast seats map to themselves.
  seatToEngineId(seatId) {
    return seatId === 'newcomer' ? PLAYER_ID : seatId;
  }

  projectState(viewerPid = null) {
    const s = this.state;
    const seats = {};
    for (const [id, seat] of Object.entries(s.seats || {})) {
      seats[id] = {
        id: seat.id,
        name: seat.name,
        job: seat.job,
        color: seat.color,
        fixed: seat.fixed,
        connected: !!seat.connected,
        occupantName: seat.occupantName,
        occupied: !!seat.occupant,
        mine: !!viewerPid && seat.occupant === viewerPid,
      };
    }
    return {
      code: s.code,
      phase: s.phase,
      settings: s.settings,
      startedAt: s.startedAt,
      aiPowered: s.aiPowered,
      seats,
      isHost: !!viewerPid && s.hostPlayerId === viewerPid,
      mySeatId: viewerPid ? (s.players?.[viewerPid]?.seatId || null) : null,
    };
  }

  projectTurn(viewerPid = null) {
    if (!this.turn) return null;
    const t = { ...this.turn };
    if (Array.isArray(this.turn.waitingOn)) {
      t.waitingOnCount = this.turn.waitingOn.length;
      t.waitingOnMe = !!viewerPid && this.turn.waitingOn.includes(viewerPid);
      t.waitingOn = t.waitingOnMe ? ['me'] : [];
      // Who the room is waiting on, by houseguest name, so the host can see it
      // is a person and not a fault. Whether someone has acted is public.
      const g = this.game;
      t.waitingOnNames = g ? this.turn.waitingOn.map((pid) => {
        const eid = this.engineForPlayer(pid);
        return eid ? nameOf(g, eid) : null;
      }).filter(Boolean) : [];
    }
    return t;
  }

  // Render-safe projection of the authoritative game (no hidden social/memory
  // state — those stay server-side and are revealed only as the game dictates).
  // viewerEngineId, if given, adds a personalized slice: only that viewer's OWN
  // alliances and OWN open promises (never anyone else's — see invariant in
  // CLAUDE.md about not leaking hidden social state).
  projectGame(viewerEngineId = null, viewerPid = null) {
    const g = this.game;
    if (!g) return null;
    const humanSeats = Object.fromEntries(Object.keys(this.state.humanSeats || {}).map((id) => [id, true]));
    const base = {
      week: g.week,
      phase: g.phase,
      hoh: g.hoh,
      nominees: g.nominees,
      vetoHolder: g.vetoHolder,
      vetoUsed: g.vetoUsed,
      jury: g.jury,
      evicted: g.evicted,
      humanSeats,
      // Two AI houseguests talking game where it can be overheard. Who and
      // that it is happening is public (anyone in the house can see it);
      // what is said goes only to a player who listens in.
      huddle: this.liveHuddle(),
      meeting: this.liveMeeting(),
      myEngineId: viewerEngineId || null,
      turn: this.projectTurn(viewerPid),
      houseguests: g.houseguests.map((h) => ({
        id: h.id,
        name: h.name,
        job: h.job,
        color: h.color,
        hair: h.hair,
        skin: h.skin,
        build: h.build,
        gender: h.gender,
        hairStyle: h.hairStyle,
      })),
    };
    if (viewerEngineId) {
      base.myAlliances = (g.alliances || [])
        .filter((a) => !a.dead && a.members.includes(viewerEngineId))
        .map((a) => ({ id: a.id, name: a.name, memberNames: a.members.filter((m) => m !== viewerEngineId).map((m) => nameOf(g, m)) }));
      base.myPromises = (g.promises || [])
        .filter((p) => p.status === 'open' && (p.from === viewerEngineId || p.to === viewerEngineId))
        .map((p) => ({
          text: p.text, kind: p.kind,
          withName: nameOf(g, p.from === viewerEngineId ? p.to : p.from),
          direction: p.from === viewerEngineId ? 'made' : 'received',
        }));
      // House Read: this viewer's own read of the house, and nothing else.
      // It is built by the same function single-player uses, which returns
      // tiers rather than numbers, hides the lean of anyone who would not
      // confide in this viewer, and reads nothing at all off a seat a human
      // has claimed. Never send another player's view.
      base.houseRead = houseReadView(g, viewerEngineId, Object.keys(this.state.humanSeats || {}));
    }
    return base;
  }

  // ---- Per-player transcript (for the season export) --------------------------
  // Kept OUT of the game object, one storage key per player: the game is saved
  // as a single value on every action and a season of conversation would make
  // that value large. Only seats a person has played get one.
  async logFor(viewerId, who, withId, text, kind = 'chat', ai) {
    if (!this.game || !viewerId || !this.isHuman(viewerId)) return;
    if (!this.tx) this.tx = {};
    if (!this.tx[viewerId]) this.tx[viewerId] = (await this.ctx.storage.get('tx:' + viewerId)) || [];
    const list = this.tx[viewerId];
    list.push(transcriptEntry(this.game, who, withId, text, kind, ai));
    if (list.length > 1500) list.splice(0, list.length - 1500);
    await this.ctx.storage.put('tx:' + viewerId, list);
  }

  async clearTranscripts() {
    this.tx = {};
    const keys = [...(await this.ctx.storage.list({ prefix: 'tx:' })).keys()];
    if (keys.length) await this.ctx.storage.delete(keys);
  }

  // One player's record of the season. Mid-season it holds only what they
  // could know; once there is a winner, everything except other players'
  // conversations.
  async handleExport(pid, clientVersion = '') {
    const g = this.game;
    const viewer = this.engineForPlayer(pid);
    // Always answer, or the client waits out its timeout and blames the server.
    if (!g) return this.sendToPid(pid, { type: 'exportRecord', error: 'This room has no season to export.' });
    if (!viewer) return this.sendToPid(pid, { type: 'exportRecord', error: 'You are not playing a houseguest in this room, so there is no record of yours to export.' });
    if (!this.tx) this.tx = {};
    if (!this.tx[viewer]) this.tx[viewer] = (await this.ctx.storage.get('tx:' + viewer)) || [];
    const over = this.turn?.kind === 'winner';
    const text = buildSeasonRecord(g, {
      viewerId: viewer, scope: over ? 'full' : 'viewer', raw: false,
      transcript: this.tx[viewer], intel: (g.intelBy && g.intelBy[viewer]) || [],
      version: clientVersion ? `${clientVersion} online` : 'online',
    });
    this.sendToPid(pid, { type: 'exportRecord', text, filename: recordFilename(g, nameOf(g, viewer)), full: over });
  }

  // ---- Houseguests who come to find you ---------------------------------------
  // Same picker as single-player, run for the player who asked. Transient: an
  // approach in flight when the room restarts is simply gone.
  liveApproaches() {
    const now = Date.now();
    if (!this.approaches) this.approaches = {};
    for (const [v, a] of Object.entries(this.approaches)) if (now > a.until) delete this.approaches[v];
    return this.approaches;
  }

  sendAll(obj) {
    const payload = JSON.stringify(obj);
    for (const c of this.getConnections()) c.send(payload);
  }

  async handleApproachRequest(pid) {
    const g = this.game;
    const viewer = this.engineForPlayer(pid);
    if (!g || !viewer || this.turn?.kind !== 'social' || !activeIds(g).includes(viewer)) return;
    const live = this.liveApproaches();
    const now = Date.now();
    if (live[viewer]) return;
    if (!this.lastApproachAt) this.lastApproachAt = {};
    if (now - (this.lastApproachAt[viewer] || 0) < 12000) return;
    this.lastApproachAt[viewer] = now;
    // Not a seat a person is playing, not someone already walking to another
    // player, not a pair in the middle of a huddle.
    const skip = activeIds(g).filter((id) => this.isActiveHuman(id));
    for (const a of Object.values(live)) skip.push(a.npcId);
    const h = this.liveHuddle();
    if (h) skip.push(h.a, h.b);
    const ap = chooseApproacher(g, Math.random, viewer, skip);
    if (!ap) return;
    live[viewer] = { id: 'a' + now, npcId: ap.npcId, reason: ap.reason, until: now + 24000 };
    if (ap.grudge) await this.saveGame(); // the picker marked it confronted
    this.sendAll({ type: 'npcSummon', id: ap.npcId, to: viewer, on: true });
    this.sendToPid(pid, { type: 'approach', id: live[viewer].id, npcId: ap.npcId, reason: ap.reason });
  }

  async handleApproachAnswer(pid, id, accept) {
    const g = this.game;
    const viewer = this.engineForPlayer(pid);
    const ap = viewer && this.liveApproaches()[viewer];
    if (!g || !ap || ap.id !== id) return;
    delete this.approaches[viewer];
    this.sendAll({ type: 'npcSummon', id: ap.npcId, to: viewer, on: false });
    if (!accept || !activeIds(g).includes(ap.npcId) || this.isActiveHuman(ap.npcId)) return;
    let out;
    try { out = await serverNpcOpener(g, ap.npcId, ap.reason, viewer, this.effectiveApiKey); }
    catch { out = null; }
    const reply = String(out?.reply || 'Hey. Got a minute?').slice(0, 500);
    if (!g.mpThreads) g.mpThreads = {};
    const key = viewer + ':' + ap.npcId;
    const thread = g.mpThreads[key] || (g.mpThreads[key] = []);
    thread.push({ who: 'them', text: reply, week: g.week, phase: g.phase });
    if (thread.length > 24) g.mpThreads[key] = thread.slice(-24);
    await this.logFor(viewer, ap.npcId, ap.npcId, reply, 'chat', !!out?.usedAi);
    await this.saveGame();
    this.sendToPid(pid, { type: 'approachOpener', npcId: ap.npcId, text: reply, usedAi: !!out?.usedAi });
  }

  // ---- Taking a conversation somewhere private ---------------------------------
  // The client finds the spot (it knows the house); the server charges for
  // being seen leaving and tells every screen where that houseguest is going.
  async handleGoPrivate(pid, msg) {
    const g = this.game;
    const viewer = this.engineForPlayer(pid);
    const id = typeof msg.targetId === 'string' ? msg.targetId : null;
    const x = Number(msg.x), z = Number(msg.z);
    if (!g || !viewer || !id || this.turn?.kind !== 'social' || !isFinite(x) || !isFinite(z)) return;
    if (!activeIds(g).includes(id) || !activeIds(g).includes(viewer) || id === viewer || this.isActiveHuman(id)) return;
    const witnesses = (Array.isArray(msg.witnesses) ? msg.witnesses : []).slice(0, 12)
      .filter((w) => typeof w === 'string' && activeIds(g).includes(w) && !this.isActiveHuman(w));
    const seen = applyPulledAside(g, viewer, id, witnesses);
    if (seen.length) {
      await this.logFor(viewer, 'note', id, `${seen.map((w) => nameOf(g, w)).join(', ')} watched you take ${nameOf(g, id)} aside.`);
      await this.saveGame();
    }
    const payload = JSON.stringify({ type: 'npcLead', id, x, z });
    for (const c of this.getConnections()) if (this.connToPlayer.get(c.id) !== pid) c.send(payload);
  }

  // ---- Huddles ---------------------------------------------------------------
  // Transient (not persisted): a huddle that was in flight when the room
  // restarted is simply gone, and the next request starts another.

  liveHuddle() {
    const h = this.huddle;
    if (!h || Date.now() > h.until || this.turn?.kind !== 'social') return null;
    return { id: h.id, a: h.a, b: h.b };
  }

  // A house meeting in progress: who is in it. Public, like the huddle: every
  // screen gathers these houseguests, people and AI alike, in the living room.
  liveMeeting() {
    const m = this.meeting;
    if (!m || this.turn?.kind !== 'social') return null;
    const grp = this.game?.mpGroups?.[m.groupId];
    if (!grp || grp.closed) return null;
    return { id: m.groupId, members: grp.members.slice(), founder: grp.founder };
  }

  // A member steps out of a group. When the one who called it leaves, or
  // nobody is left to talk to, it is over for everyone.
  async handleLeaveGroup(pid, groupId) {
    const g = this.game;
    const grp = g?.mpGroups?.[groupId];
    const who = this.engineForPlayer(pid);
    if (!grp || grp.closed || !who || !grp.members.includes(who)) return;
    if (who === grp.founder || grp.members.length <= 2) {
      this.closeGroup(grp, grp.isHouseMeeting ? 'The house meeting is over.' : 'The group broke up.');
    } else {
      grp.members = grp.members.filter((m) => m !== who);
      for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupSystem', groupId, text: `${nameOf(g, who)} stepped out.` });
    }
    await this.commit();
  }

  handleHuddleRequest(pid) {
    const g = this.game;
    if (!g || this.turn?.kind !== 'social' || !this.engineForPlayer(pid)) return;
    if (this.liveMeeting()) return; // the house is in a meeting
    const now = Date.now();
    if (this.liveHuddle() || now - (this.lastHuddleAt || 0) < 15000) return;
    // Only houseguests the AI is playing step aside: a claimed seat is a
    // person, and the engine has no idea what a person is plotting.
    const pair = pickHuddlePair(g, Math.random, Object.keys(this.state.humanSeats || {}));
    if (!pair) return;
    this.lastHuddleAt = now;
    this.huddle = { id: 'h' + now, a: pair[0], b: pair[1], until: now + 50000, heardBy: [] };
    this.broadcastGame();
  }

  async handleHuddleHeard(pid, id) {
    const g = this.game;
    const h = this.huddle;
    const viewer = this.engineForPlayer(pid);
    if (!g || !viewer || !this.liveHuddle() || h.id !== id || h.heardBy.includes(viewer)) return;
    h.heardBy.push(viewer);
    const item = recordIntel(g, huddleIntel(g, h.a, h.b, Math.random, viewer), viewer);
    await this.saveGame();
    // Snapshot first: a snapshot rebuilds the HUD, which would wipe the toast
    // the intel message raises.
    this.broadcastGame();
    this.sendToPid(pid, { type: 'huddleIntel', text: item.text });
  }

  async handleHuddleSpotted(pid, id) {
    const g = this.game;
    const h = this.huddle;
    const viewer = this.engineForPlayer(pid);
    if (!g || !viewer || !this.liveHuddle() || h.id !== id) return;
    applySpotted(g, h.a, h.b, viewer);
    this.huddle = null; // they stop talking — for everyone
    await this.saveGame();
    this.broadcastGame();
    this.sendToPid(pid, { type: 'huddleSpotted', aName: nameOf(g, h.a), bName: nameOf(g, h.b) });
  }

  broadcastGame() {
    const g = this.game;
    if (!g) return;
    const spectatorPayload = JSON.stringify({ type: 'game', game: this.projectGame() });
    for (const c of this.getConnections()) {
      const pid = this.connToPlayer.get(c.id);
      const engineId = pid ? this.engineForPlayer(pid) : null;
      c.send(engineId ? JSON.stringify({ type: 'game', game: this.projectGame(engineId, pid) }) : spectatorPayload);
    }
  }

  async commit() {
    await this.saveGame();
    await this.persist();
    this.broadcastGame();
  }

  // ---- Season machine -------------------------------------------------------
  // The authoritative week loop. Human-controlled houseguests are prompted to
  // act (comp scores, noms, veto, votes); AI houseguests are resolved via the
  // shared engine. `this.turn` tells clients what (if anything) they must do.

  // Player ids for the ONLINE humans among these houseguests (who must act).
  humanPlayersAmong(ids) {
    return ids.filter((id) => this.isActiveHuman(id)).map((id) => this.humanFor(id));
  }

  async setTurn(turn) {
    this.turn = turn;
    this.applyTurnTimer();
    await this.commit();
  }

  // Every new turn comes through here (setTurn, and the comp, vote and jury
  // answer turns that set this.turn themselves). Outside a social window the
  // house stops talking: groups break up, huddles and approaches end. The
  // comp and vote turns used to skip this, so a house meeting ran on into the
  // veto comp. Then stamps the deadline and (re)schedules the alarm.
  applyTurnTimer() {
    if (!this.turn) return;
    if (!this.turn.id) this.turn.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    if (this.turn.kind !== 'social') {
      this.closeGroups();
      this.huddle = null;
      for (const [v, a] of Object.entries(this.approaches || {})) this.sendAll({ type: 'npcSummon', id: a.npcId, to: v, on: false });
      this.approaches = {};
    }
    const secs = this.turnTimerSeconds();
    if (secs > 0) this.turn.turnDeadline = Date.now() + secs * 1000;
    else delete this.turn.turnDeadline;
    this.scheduleTurnTimer();
  }

  async beginSeason() {
    await this.enterWeekReady();
  }

  // A quiet checkpoint before the week's info splash — gives the host a
  // moment to confirm who's actually connected (mainly: everyone who wants
  // to play claimed a seat) before the HoH comp locks in participants.
  async enterWeekReady() {
    const g = this.game;
    g.phase = 'week_intro';
    await this.setTurn({ kind: 'week_ready', week: g.week });
  }

  async enterWeekIntro() {
    const g = this.game;
    g.phase = 'week_intro';
    await this.setTurn({
      kind: 'intro',
      week: g.week,
      message: g.week === 1
        ? 'Welcome to the jury phase. 9 houseguests, every vote counts.'
        : `Week ${g.week}. ${activeIds(g).length} remain.`,
    });
  }

  async enterHohComp() {
    const g = this.game;
    g.phase = 'hoh_comp';
    const outgoing = g.lastHoh && !g.evicted.includes(g.lastHoh) ? g.lastHoh : null;
    const players = activeIds(g).filter((id) => id !== outgoing);
    await this.beginComp('hoh', players);
  }

  async enterVetoComp() {
    const g = this.game;
    g.phase = 'veto_comp';
    await this.beginComp('veto', vetoPlayers(g));
  }

  async beginComp(comp, players) {
    const g = this.game;
    const compType = randomCompType();
    const scores = {};
    for (const id of players) if (!this.isActiveHuman(id)) scores[id] = Math.round(npcCompScore(g, id));
    const waitingOn = this.humanPlayersAmong(players);
    this.turn = { kind: 'comp', comp, compType, players, scores, waitingOn };
    this.applyTurnTimer();
    if (waitingOn.length === 0) return this.resolveComp();
    await this.commit();
  }

  async submitCompScore(pid, score) {
    const t = this.turn;
    if (!t || t.kind !== 'comp') return;
    const engineId = this.engineForPlayer(pid);
    if (!engineId || !t.players.includes(engineId)) return;
    if (t.scores[engineId] != null && !t.waitingOn.includes(pid)) return;
    t.scores[engineId] = Math.max(0, Math.min(100, Math.round(Number(score) || 0)));
    t.waitingOn = t.waitingOn.filter((p) => p !== pid);
    if (t.waitingOn.length === 0) return this.resolveComp();
    await this.commit();
  }

  async resolveComp() {
    const g = this.game;
    const t = this.turn;
    const winner = t.players.slice().sort((a, b) => (t.scores[b] || 0) - (t.scores[a] || 0))[0];
    const board = t.players
      .map((id) => ({ id, name: nameOf(g, id), score: t.scores[id] || 0 }))
      .sort((a, b) => b.score - a.score);
    if (t.comp === 'hoh') {
      g.hoh = winner;
      logEvent(g, 'hoh', `${nameOf(g, winner)} won HoH.`, [winner]);
    } else if (t.comp === 'final_hoh') {
      g.hoh = winner;
      logEvent(g, 'hoh', `${nameOf(g, winner)} won the Final HoH.`, [winner]);
    } else {
      g.vetoHolder = winner;
      logEvent(g, 'veto_win', `${nameOf(g, winner)} won the Power of Veto.`, [winner]);
    }
    g.compHistory.push({ week: g.week, type: t.comp, winner, scores: t.scores });
    await this.setTurn({ kind: 'comp_result', comp: t.comp, winner, winnerName: nameOf(g, winner), board });
  }

  async enterNominations() {
    const g = this.game;
    g.phase = 'nominations';
    const hoh = g.hoh;
    if (this.isActiveHuman(hoh)) {
      await this.setTurn({ kind: 'nominate', actor: hoh, actorName: nameOf(g, hoh), waitingOn: [this.humanFor(hoh)] });
    } else {
      const noms = decideNominations(g, hoh);
      applyNominations(g, hoh, noms);
      await this.setTurn({ kind: 'noms_result', hoh, nominees: noms.slice(), names: noms.map((n) => nameOf(g, n)) });
    }
  }

  async submitNominations(pid, ids) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'nominate') return;
    if (this.humanFor(g.hoh) !== pid) return;
    ids = (ids || []).filter((id) => activeIds(g).includes(id) && id !== g.hoh);
    if (new Set(ids).size !== 2) return;
    applyNominations(g, g.hoh, ids);
    await this.setTurn({ kind: 'noms_result', hoh: g.hoh, nominees: ids.slice(), names: ids.map((n) => nameOf(g, n)) });
  }

  async enterVetoCeremony() {
    const g = this.game;
    g.phase = 'veto_ceremony';
    const holder = g.vetoHolder;
    if (this.isActiveHuman(holder)) {
      await this.setTurn({ kind: 'veto_decision', actor: holder, actorName: nameOf(g, holder), nominees: g.nominees.slice(), names: g.nominees.map((n) => nameOf(g, n)), isHoh: holder === g.hoh });
    } else {
      const d = decideVetoUse(g, holder);
      if (d.use) {
        applyVetoSave(g, holder, d.savedId);
        await this.enterReplacement(d.savedId, holder);
      } else {
        applyVeto(g, holder, false);
        await this.setTurn({ kind: 'veto_result', used: false, holder });
      }
    }
  }

  async submitVetoDecision(pid, use, savedId) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'veto_decision') return;
    if (this.humanFor(g.vetoHolder) !== pid) return;
    if (use) {
      if (!g.nominees.includes(savedId)) return;
      applyVetoSave(g, g.vetoHolder, savedId);
      await this.enterReplacement(savedId, g.vetoHolder);
    } else {
      applyVeto(g, g.vetoHolder, false);
      await this.setTurn({ kind: 'veto_result', used: false, holder: g.vetoHolder });
    }
  }

  async enterReplacement(savedId, holder) {
    const g = this.game;
    if (this.isActiveHuman(g.hoh)) {
      await this.setTurn({ kind: 'replacement', actor: g.hoh, actorName: nameOf(g, g.hoh), savedId, savedName: nameOf(g, savedId) });
    } else {
      const repl = decideReplacement(g, g.hoh, [...g.nominees, savedId, holder]);
      applyReplacement(g, repl);
      await this.setTurn({ kind: 'veto_result', used: true, savedId, savedName: nameOf(g, savedId), replacement: repl, replacementName: nameOf(g, repl), holder });
    }
  }

  async submitReplacement(pid, id) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'replacement') return;
    if (this.humanFor(g.hoh) !== pid) return;
    if (!activeIds(g).includes(id) || g.nominees.includes(id) || id === g.hoh || id === t.savedId) return;
    applyReplacement(g, id);
    await this.setTurn({ kind: 'veto_result', used: true, savedId: t.savedId, savedName: t.savedName, replacement: id, replacementName: nameOf(g, id), holder: g.vetoHolder });
  }

  async enterEviction() {
    const g = this.game;
    g.phase = 'eviction';
    const [n1, n2] = g.nominees;
    const voters = activeIds(g).filter((id) => id !== g.hoh && !g.nominees.includes(id));
    const votes = {};
    for (const v of voters) if (!this.isActiveHuman(v)) votes[v] = evictionDesire(g, v, n1, n2) >= 0 ? n1 : n2;
    const waitingOn = this.humanPlayersAmong(voters);
    this.turn = { kind: 'vote', nominees: [n1, n2], names: [nameOf(g, n1), nameOf(g, n2)], voters, votes, waitingOn };
    this.applyTurnTimer();
    if (waitingOn.length === 0) return this.resolveEviction();
    await this.commit();
  }

  async submitVote(pid, target) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'vote') return;
    const engineId = this.engineForPlayer(pid);
    if (!engineId || !t.voters.includes(engineId)) return;
    if (!t.nominees.includes(target)) return;
    t.votes[engineId] = target;
    t.waitingOn = t.waitingOn.filter((p) => p !== pid);
    if (t.waitingOn.length === 0) return this.resolveEviction();
    await this.commit();
  }

  async resolveEviction() {
    const g = this.game;
    const t = this.turn;
    const [n1, n2] = t.nominees;
    const tally = { [n1]: 0, [n2]: 0 };
    for (const tgt of Object.values(t.votes)) tally[tgt]++;
    let evicted;
    if (tally[n1] === tally[n2]) {
      // HoH breaks ties (AI HoH decides via engine; a human HoH tie is rare here
      // and also resolved by engine lean for the one-pass build).
      evicted = evictionDesire(g, g.hoh, n1, n2) >= 0 ? n1 : n2;
    } else {
      evicted = tally[n1] > tally[n2] ? n1 : n2;
    }
    // Ballots first: the juror's memory is frozen inside applyEviction, and it
    // has to include who voted them out.
    g.voteHistory.push({ week: g.week, evicted, nominees: [n1, n2], votes: { ...t.votes } });
    applyEviction(g, evicted, { ...t.votes });
    await this.setTurn({
      kind: 'eviction_result', evicted, evictedName: nameOf(g, evicted),
      tally: { [nameOf(g, n1)]: tally[n1], [nameOf(g, n2)]: tally[n2] },
      // Secret ballots: the house sees each vote come in, never whose it is.
      ballots: Object.values(t.votes).map((tg) => nameOf(g, tg)).sort(() => Math.random() - 0.5),
    });
  }

  async advanceWeek() {
    const g = this.game;
    settleWeekPromises(g); // "this week" promises end with the week
    if (activeIds(g).length <= 3) return this.enterFinal3();
    simulateHouseLife(g);
    g.week++;
    g.lastHoh = g.hoh;
    g.hoh = null;
    g.nominees = [];
    g.vetoHolder = null;
    g.vetoUsed = null;
    await this.enterWeekReady();
  }

  async enterFinal3() {
    const g = this.game;
    g.phase = 'final3';
    await this.setTurn({ kind: 'final3_intro', three: activeIds(g).map((id) => nameOf(g, id)) });
  }

  async enterFinalHoh() {
    const g = this.game;
    g.phase = 'final_hoh';
    await this.beginComp('final_hoh', activeIds(g));
  }

  async enterFinalCut(finalHoh) {
    const g = this.game;
    const others = activeIds(g).filter((id) => id !== finalHoh);
    if (this.isActiveHuman(finalHoh)) {
      await this.setTurn({ kind: 'final_cut', actor: finalHoh, actorName: nameOf(g, finalHoh), others, names: others.map((o) => nameOf(g, o)) });
    } else {
      const cut = evictionDesire(g, finalHoh, others[0], others[1]) >= 0 ? others[0] : others[1];
      await this.doFinalCut(finalHoh, cut);
    }
  }

  async submitFinalCut(pid, cutId) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'final_cut') return;
    if (this.humanFor(t.actor) !== pid) return;
    if (!t.others.includes(cutId)) return;
    await this.doFinalCut(t.actor, cutId);
  }

  async doFinalCut(finalHoh, cut) {
    const g = this.game;
    if (g.memory[cut]) g.memory[cut].grudges.push({ againstId: finalHoh, reason: 'cut me at the Final 3', week: g.week, severity: 3 });
    logEvent(g, 'final_cut', `${nameOf(g, finalHoh)} evicted ${nameOf(g, cut)} at the Final 3.`, [finalHoh, cut]);
    applyEviction(g, cut, {});
    await this.setTurn({ kind: 'final_cut_result', finalHoh, finalHohName: nameOf(g, finalHoh), cut, cutName: nameOf(g, cut) });
  }

  // ---- Interactive jury Q&A (Phase 5a) -------------------------------------
  // One question -> both finalists answer -> juror votes, repeated per juror.
  // Any of the three roles (juror, finalist A, finalist B) may be human or AI,
  // in any combination. `g.juryPhase` accumulates votes across the sequence.

  async enterFinale() {
    const g = this.game;
    g.phase = 'finale';
    const finalists = activeIds(g);
    const jurors = g.jury.slice(-7);
    g.juryPhase = { finalists, jurors, idx: 0, votes: [] };
    this.prefetchJury(finalists, jurors);
    await this.enterJurorQuestion();
  }

  // The finale used to make every AI call in turn while the house watched a
  // waiting card: ~28 of them. As in single player, each AI juror's question
  // and the AI finalists' answers to it are started now, three at a time, and
  // each card waits only for its own piece. Transient, like the huddle: a
  // missing or failed piece is simply asked for when its turn comes.
  prefetchJury(finalists, jurors) {
    const g = this.game;
    const run = taskPool(3);
    const key = this.effectiveApiKey;
    const pre = { questions: {}, answers: {}, vote: null };
    this.juryPrefetch = pre;
    for (const j of jurors) {
      if (this.isActiveHuman(j)) continue;
      const q = run(() => serverJurorQuestion(g, j, finalists, key));
      q.catch(() => {});
      pre.questions[j] = q;
      for (const f of finalists) {
        if (this.isActiveHuman(f)) continue;
        const a = q.then((qq) => run(() => serverOpponentAnswer(g, f, j, f === finalists[0] ? qq.questionForF1 : qq.questionForF2, key)));
        a.catch(() => {});
        pre.answers[`${j}:${f}`] = a;
      }
    }
  }

  async prefetched(promise, make) {
    if (promise) { try { return await promise; } catch { /* ask again below */ } }
    return make();
  }

  async enterJurorQuestion() {
    const g = this.game;
    const jp = g.juryPhase;
    if (jp.idx >= jp.jurors.length) return this.finishJury();
    const juror = jp.jurors[jp.idx];
    const finalists = jp.finalists;
    if (this.isActiveHuman(juror)) {
      await this.setTurn({
        kind: 'jury_question', juror, jurorName: nameOf(g, juror), finalists,
        finalistNames: finalists.map((f) => nameOf(g, f)), waitingOn: [this.humanFor(juror)],
      });
    } else {
      const q = await this.prefetched(this.juryPrefetch?.questions[juror], () => serverJurorQuestion(g, juror, finalists, this.effectiveApiKey));
      await this.beginJurorAnswer(juror, finalists, q.questionForF1, q.questionForF2, q.toneNote, true);
    }
  }

  async submitJurorQuestion(pid, text) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'jury_question') return;
    if (this.humanFor(t.juror) !== pid) return;
    const q = String(text || '').slice(0, 300) || 'What was your best move, and why does it beat the other side of this final two?';
    await this.beginJurorAnswer(t.juror, t.finalists, q, q, 'measured');
  }

  async beginJurorAnswer(juror, finalists, qF1, qF2, toneNote, aiAsked = false) {
    const g = this.game;
    const [f1, f2] = finalists;
    const answers = {};
    const waitingOn = [];
    const ai = [];
    for (const [fid, q] of [[f1, qF1], [f2, qF2]]) {
      if (this.isActiveHuman(fid)) { waitingOn.push(this.humanFor(fid)); continue; }
      // A prefetched answer was given to the AI juror's own question; a
      // person's question is new, so both AI finalists answer it at once.
      const pre = aiAsked ? this.juryPrefetch?.answers[`${juror}:${fid}`] : null;
      ai.push(this.prefetched(pre, () => serverOpponentAnswer(g, fid, juror, q, this.effectiveApiKey)).then((a) => { answers[fid] = a.reply; }));
    }
    await Promise.all(ai);
    this.turn = {
      kind: 'jury_answer', juror, jurorName: nameOf(g, juror), finalists,
      questions: { [f1]: qF1, [f2]: qF2 }, toneNote, answers, waitingOn,
    };
    this.applyTurnTimer();
    if (waitingOn.length === 0) return this.resolveJurorAnswer();
    await this.commit();
  }

  async submitJurorAnswer(pid, text) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'jury_answer') return;
    const engineId = this.engineForPlayer(pid);
    if (!engineId || !t.finalists.includes(engineId)) return;
    if (t.answers[engineId] != null && !t.waitingOn.includes(pid)) return;
    t.answers[engineId] = String(text || '').slice(0, 500) || "I stand by how I played this game.";
    t.waitingOn = t.waitingOn.filter((p) => p !== pid);
    if (t.waitingOn.length === 0) return this.resolveJurorAnswer();
    await this.commit();
  }

  async resolveJurorAnswer() {
    const g = this.game;
    const t = this.turn;
    const [f1, f2] = t.finalists;
    if (g.juryPhase) (g.juryPhase.qa ||= {})[t.juror] = { questionForF1: t.questions[f1], questionForF2: t.questions[f2], f1Answer: t.answers[f1], f2Answer: t.answers[f2] };
    // An AI juror starts deciding while the house reads the answers.
    if (!this.isActiveHuman(t.juror)) {
      this.juryPrefetch ||= { questions: {}, answers: {}, vote: null };
      const qa = { questionForF1: t.questions[f1], questionForF2: t.questions[f2], f1Answer: t.answers[f1], f2Answer: t.answers[f2] };
      const vote = serverJurorVote(g, t.juror, t.finalists, qa, this.effectiveApiKey);
      vote.catch(() => {});
      this.juryPrefetch.vote = { juror: t.juror, promise: vote };
    }
    await this.setTurn({
      kind: 'jury_answer_result', juror: t.juror, jurorName: t.jurorName, finalists: t.finalists,
      questions: t.questions, answers: t.answers, toneNote: t.toneNote,
    });
  }

  async enterJurorVote() {
    const g = this.game;
    const t = this.turn; // the jury_answer_result we just showed
    const juror = t.juror;
    const finalists = t.finalists;
    if (this.isActiveHuman(juror)) {
      await this.setTurn({
        kind: 'jury_vote', juror, jurorName: nameOf(g, juror), finalists,
        finalistNames: finalists.map((f) => nameOf(g, f)), questions: t.questions, answers: t.answers,
        waitingOn: [this.humanFor(juror)],
      });
    } else {
      const qa = { questionForF1: t.questions?.[t.finalists[0]], questionForF2: t.questions?.[t.finalists[1]], f1Answer: t.answers[finalists[0]], f2Answer: t.answers[finalists[1]] };
      const pre = this.juryPrefetch?.vote?.juror === juror ? this.juryPrefetch.vote.promise : null;
      if (this.juryPrefetch) this.juryPrefetch.vote = null;
      const v = await this.prefetched(pre, () => serverJurorVote(g, juror, finalists, qa, this.effectiveApiKey));
      await this.recordJurorVote(juror, finalists, v.vote, v.reasoning);
    }
  }

  async submitJurorVote(pid, vote, reasoning) {
    const g = this.game;
    const t = this.turn;
    if (!t || t.kind !== 'jury_vote') return;
    if (this.humanFor(t.juror) !== pid) return;
    if (!t.finalists.includes(vote)) return;
    await this.recordJurorVote(t.juror, t.finalists, vote, String(reasoning || '').slice(0, 300) || 'That is my vote.');
  }

  async recordJurorVote(juror, finalists, vote, reasoning) {
    const g = this.game;
    g.juryPhase.votes.push({ juror, jurorName: nameOf(g, juror), vote, voteName: nameOf(g, vote), reasoning });
    await this.setTurn({ kind: 'jury_vote_result', juror, jurorName: nameOf(g, juror), vote, voteName: nameOf(g, vote), reasoning });
  }

  async finishJury() {
    const g = this.game;
    this.juryPrefetch = null;
    const { finalists, votes } = g.juryPhase;
    let a = 0, b = 0;
    for (const v of votes) if (v.vote === finalists[0]) a++; else b++;
    const winner = a >= b ? finalists[0] : finalists[1];
    g.finale = { finalists, qa: g.juryPhase.qa || {}, votes, winner };
    await this.setTurn({
      kind: 'winner',
      finalists, finalistNames: finalists.map((f) => nameOf(g, f)),
      votes, tally: { [nameOf(g, finalists[0])]: a, [nameOf(g, finalists[1])]: b },
      winner, winnerName: nameOf(g, winner),
      stats: this.buildOnlineStats(),
    });
  }

  // Post-game summary — the season is over, so the no-hidden-state invariant
  // no longer applies; every player sees the same full recap.
  buildOnlineStats() {
    const g = this.game;
    return {
      weeks: g.week,
      compRecord: (g.compHistory || []).map((c) => ({ week: c.week, type: c.type, winner: nameOf(g, c.winner) })),
      evictionOrder: g.evicted.map((id) => nameOf(g, id)),
      promisesKept: (g.promises || []).filter((p) => p.status === 'kept').length,
      promisesBroken: (g.promises || []).filter((p) => p.status === 'broken').length,
      alliancesFormed: (g.alliances || []).length,
    };
  }

  // Host (or the sole actor) advances a result/intro screen to the next phase.
  async advanceTurn(pid) {
    if (pid !== this.state.hostPlayerId) return; // host drives result/intro pacing
    return this.advanceResultTurn();
  }

  async advanceResultTurn() {
    const t = this.turn;
    if (!t) return;
    switch (t.kind) {
      case 'week_ready': return this.enterWeekIntro();
      case 'intro': return this.enterHohComp();
      case 'comp_result':
        if (t.comp === 'hoh') return this.enterSocial('nominations', 'Work the house before nominations.');
        if (t.comp === 'veto') return this.enterVetoCeremony();
        if (t.comp === 'final_hoh') return this.enterFinalCut(t.winner);
        return;
      case 'noms_result': return this.enterSocial('veto_comp', 'Campaign and scheme before the veto.');
      case 'veto_result': return this.enterSocial('eviction', 'Last chance to lock in votes before eviction.');
      case 'eviction_result': return this.advanceWeek();
      case 'final3_intro': return this.enterFinalHoh();
      case 'final_cut_result': return this.enterFinale();
      case 'jury_answer_result': return this.enterJurorVote();
      case 'jury_vote_result':
        this.game.juryPhase.idx++;
        return this.enterJurorQuestion();
      case 'social':
        if (t.next === 'nominations') return this.enterNominations();
        if (t.next === 'veto_comp') return this.enterVetoComp();
        if (t.next === 'eviction') return this.enterEviction();
        return;
      default: return;
    }
  }

  // Free-roam social window — everyone walks the house and talks; the host
  // advances when the room is ready.
  async enterSocial(next, label) {
    this.game.phase = next === 'nominations' ? 'social_hoh' : next === 'veto_comp' ? 'social_veto' : 'campaigning';
    await this.setTurn({ kind: 'social', next, label });
  }

  // ---- Drop-in/out + timers (Phase 4) --------------------------------------
  // AI covers absent humans so the season never stalls.

  // The host's "move on". The AI never decides for a person who is connected:
  // in a comp, anyone connected who has not played forfeits with 0; any other
  // turn waits for them. Offline players are already covered by the AI the
  // moment they drop (coverDisconnected); this sweeps up any that slipped by.
  async hostMoveOn() {
    const g = this.game;
    const t = this.turn;
    if (!g || !t) return;
    if (t.kind === 'comp') {
      for (const id of t.players) {
        if (t.scores[id] != null) continue;
        t.scores[id] = this.isActiveHuman(id) ? 0 : Math.round(npcCompScore(g, id));
      }
      t.waitingOn = [];
      return this.resolveComp();
    }
    if (Array.isArray(t.waitingOn) || t.actor || t.juror) return this.coverOffline();
    return this.advanceResultTurn();
  }

  // AI covers every pending action of a player who is NOT connected.
  async coverOffline() {
    const t = this.turn;
    if (!t) return;
    const pending = new Set();
    for (const pid of t.waitingOn || []) { const eid = this.engineForPlayer(pid); if (eid) pending.add(eid); }
    if (t.actor) pending.add(t.actor);
    if (t.juror) pending.add(t.juror);
    for (const eid of pending) {
      if (this.turn !== t) return; // a cover resolved the turn
      if (!this.isActiveHuman(eid)) await this.coverDisconnected(eid);
    }
  }

  // House meetings and group talks end with the social window that held them.
  closeGroups() {
    const groups = this.game?.mpGroups;
    if (!groups) return;
    for (const grp of Object.values(groups)) if (!grp.closed) this.closeGroup(grp, 'The group broke up.');
  }

  closeGroup(grp, text) {
    grp.closed = true;
    if (this.meeting?.groupId === grp.id) this.meeting = null;
    for (const m of grp.members) {
      if (!this.isHuman(m)) continue;
      this.sendToEngine(m, { type: 'groupSystem', groupId: grp.id, text });
      this.sendToEngine(m, { type: 'groupEnd', groupId: grp.id });
    }
  }

  // Talking happens in the house, during a social window, between houseguests
  // still in it. Evicted players are on the jury and out of the house.
  canTalk(engineId) {
    const g = this.game;
    return !!(g && this.turn?.kind === 'social' && engineId && activeIds(g).includes(engineId));
  }

  // Fill ALL outstanding actions in the current turn with AI decisions and
  // resolve it. Only for turns nobody connected is acting in (see hostMoveOn).
  async forceResolveTurn() {
    const g = this.game;
    const t = this.turn;
    if (!t) return;
    switch (t.kind) {
      case 'comp':
        for (const id of t.players) if (t.scores[id] == null) t.scores[id] = Math.round(npcCompScore(g, id));
        t.waitingOn = [];
        return this.resolveComp();
      case 'nominate': {
        const noms = decideNominations(g, g.hoh);
        applyNominations(g, g.hoh, noms);
        return this.setTurn({ kind: 'noms_result', hoh: g.hoh, nominees: noms.slice(), names: noms.map((n) => nameOf(g, n)) });
      }
      case 'veto_decision': {
        const d = decideVetoUse(g, g.vetoHolder);
        if (d.use) { applyVetoSave(g, g.vetoHolder, d.savedId); return this.enterReplacement(d.savedId, g.vetoHolder); }
        applyVeto(g, g.vetoHolder, false);
        return this.setTurn({ kind: 'veto_result', used: false, holder: g.vetoHolder });
      }
      case 'replacement': {
        const repl = decideReplacement(g, g.hoh, [...g.nominees, t.savedId, g.vetoHolder]);
        applyReplacement(g, repl);
        return this.setTurn({ kind: 'veto_result', used: true, savedId: t.savedId, savedName: t.savedName, replacement: repl, replacementName: nameOf(g, repl), holder: g.vetoHolder });
      }
      case 'vote':
        for (const v of t.voters) if (t.votes[v] == null) t.votes[v] = evictionDesire(g, v, t.nominees[0], t.nominees[1]) >= 0 ? t.nominees[0] : t.nominees[1];
        t.waitingOn = [];
        return this.resolveEviction();
      case 'final_cut': {
        const cut = evictionDesire(g, t.actor, t.others[0], t.others[1]) >= 0 ? t.others[0] : t.others[1];
        return this.doFinalCut(t.actor, cut);
      }
      case 'jury_question': {
        const q = await serverJurorQuestion(g, t.juror, t.finalists, this.effectiveApiKey);
        return this.beginJurorAnswer(t.juror, t.finalists, q.questionForF1, q.questionForF2, q.toneNote);
      }
      case 'jury_answer': {
        for (const fid of t.finalists) {
          if (t.answers[fid] == null) t.answers[fid] = (await serverOpponentAnswer(g, fid, t.juror, t.questions[fid], this.effectiveApiKey)).reply;
        }
        t.waitingOn = [];
        return this.resolveJurorAnswer();
      }
      case 'jury_vote': {
        const qa = { questionForF1: t.questions?.[t.finalists[0]], questionForF2: t.questions?.[t.finalists[1]], f1Answer: t.answers[t.finalists[0]], f2Answer: t.answers[t.finalists[1]] };
        const v = await serverJurorVote(g, t.juror, t.finalists, qa, this.effectiveApiKey);
        return this.recordJurorVote(t.juror, t.finalists, v.vote, v.reasoning);
      }
      default:
        return this.advanceResultTurn(); // result/intro screens just advance
    }
  }

  // A specific disconnected houseguest's pending action is filled by AI.
  async coverDisconnected(engineId) {
    const g = this.game;
    const t = this.turn;
    if (!t) return;
    if (t.kind === 'comp' && t.players.includes(engineId) && t.scores[engineId] == null) {
      t.scores[engineId] = Math.round(npcCompScore(g, engineId));
      t.waitingOn = t.waitingOn.filter((p) => p !== this.humanFor(engineId));
      if (t.waitingOn.length === 0) return this.resolveComp();
      return this.commit();
    }
    if (t.kind === 'vote' && t.voters.includes(engineId) && t.votes[engineId] == null) {
      t.votes[engineId] = evictionDesire(g, engineId, t.nominees[0], t.nominees[1]) >= 0 ? t.nominees[0] : t.nominees[1];
      t.waitingOn = t.waitingOn.filter((p) => p !== this.humanFor(engineId));
      if (t.waitingOn.length === 0) return this.resolveEviction();
      return this.commit();
    }
    // Single-actor turns: if the actor left, AI decides.
    if (['nominate', 'veto_decision', 'replacement', 'final_cut'].includes(t.kind) && t.actor === engineId) {
      return this.forceResolveTurn();
    }
    if (t.kind === 'jury_question' && t.juror === engineId) {
      return this.forceResolveTurn();
    }
    if (t.kind === 'jury_answer' && t.finalists.includes(engineId) && t.answers[engineId] == null) {
      t.answers[engineId] = (await serverOpponentAnswer(g, engineId, t.juror, t.questions[engineId], this.effectiveApiKey)).reply;
      t.waitingOn = t.waitingOn.filter((p) => p !== this.humanFor(engineId));
      if (t.waitingOn.length === 0) return this.resolveJurorAnswer();
      return this.commit();
    }
    if (t.kind === 'jury_vote' && t.juror === engineId) {
      return this.forceResolveTurn();
    }
  }

  // Duration (seconds) before the phase timer auto-covers absent players.
  // The lobby's "Social phase length" is how long a free-roam window lasts
  // before the house moves on by itself; the host can move on sooner. Nothing
  // else runs on a clock: a person acting is waited for (the host can end a
  // comp), and a player who drops is covered by the AI when they drop.
  turnTimerSeconds() {
    const t = this.turn;
    if (!t) return 0;
    if (t.kind === 'social') return this.state.settings.phaseSeconds || 1200;
    return 0;
  }

  scheduleTurnTimer() {
    const secs = this.turnTimerSeconds();
    // Always replace the previous alarm: a social window's alarm left standing
    // after the host moved on early used to fire into the next turn (a comp)
    // and have the AI play for everyone still in it.
    if (secs > 0) this.ctx.storage.setAlarm(Date.now() + secs * 1000);
    else this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    return this.runSerial(() => this.alarmStep());
  }

  async alarmStep() {
    const t = this.turn;
    if (this.state?.phase !== 'playing' || !t) return;
    if (t.kind === 'social' && t.turnDeadline && Date.now() >= t.turnDeadline - 2000) {
      await this.advanceResultTurn();
    }
  }

  engineForPlayer(pid) {
    const hs = this.state.humanSeats || {};
    for (const [engineId, p] of Object.entries(hs)) if (p === pid) return engineId;
    return null;
  }

  // ---- Social chat (Phase 3) -----------------------------------------------

  sanitizeChatEffects(raw) {
    const e = raw && typeof raw === 'object' ? raw : {};
    const ids = this.game.houseguests.map((h) => h.id);
    const KINDS = ['safety', 'vote', 'final2', 'alliance', 'vote_evict', 'nominate', 'veto', 'info'];
    const SIGNALS = ['none', 'propose', 'accept'];
    return {
      trustDelta: e.trustDelta ?? 0,
      bondDelta: e.bondDelta ?? 0,
      threatDelta: e.threatDelta ?? 0,
      promiseMade: e.promiseMade && e.promiseMade.text
        ? {
            text: String(e.promiseMade.text),
            kind: KINDS.includes(e.promiseMade.kind) ? e.promiseMade.kind : 'safety',
            targetId: ids.includes(e.promiseMade.targetId) ? e.promiseMade.targetId : null,
            protectedIds: Array.isArray(e.promiseMade.protectedIds) ? e.promiseMade.protectedIds.filter((id) => ids.includes(id)) : [],
          }
        : null,
      allianceSignal: SIGNALS.includes(e.allianceSignal) ? e.allianceSignal : 'none',
      suspicionOfLie: !!e.suspicionOfLie,
      secretShared: e.secretShared ? String(e.secretShared) : null,
      targetDiscussed: ids.includes(e.targetDiscussed) ? e.targetDiscussed : null,
      allianceProposal: e.allianceProposal && typeof e.allianceProposal === 'object'
        ? { accepted: !!e.allianceProposal.accepted, name: e.allianceProposal.name ? String(e.allianceProposal.name).slice(0, 40) : null, memberIds: Array.isArray(e.allianceProposal.memberIds) ? e.allianceProposal.memberIds.filter((id) => ids.includes(id)) : [] }
        : null,
      npcPromise: e.npcPromise && e.npcPromise.text ? { text: String(e.npcPromise.text).slice(0, 160), kind: String(e.npcPromise.kind || 'safety'), targetId: ids.includes(e.npcPromise.targetId) ? e.npcPromise.targetId : null } : null,
      summary: e.summary ? String(e.summary).slice(0, 200) : null,
    };
  }

  // Human-human 1-on-1 history, kept SEPARATE from g.mpThreads (which is
  // fixed to a single human's "you"/"them" perspective and feeds AI prompt
  // building — ambiguous once both sides of a conversation are humans).
  // Keyed by the unordered pair so either side's client sees the same log
  // regardless of who opened it or which direction sent last.
  humanThreadKey(a, b) {
    return [a, b].sort().join(':');
  }

  async handleChat(chatterId, targetId, text, connection, listeners = []) {
    const g = this.game;
    if (!g || !text) return;
    if (!activeIds(g).includes(targetId) || targetId === chatterId) return;
    if (!this.canTalk(chatterId)) {
      connection.send(JSON.stringify({ type: 'chatReply', npcId: targetId, text: null, note: 'The house has moved on.' }));
      return;
    }

    // Human target who is ONLINE: relay the message to them (they reply from
    // their own chat). A player who is away is covered by the AI everywhere
    // else in the game; here they used to be treated as present, so a message
    // to them went nowhere and nobody ever answered.
    if (this.isActiveHuman(targetId)) {
      if (!g.mpHumanThreads) g.mpHumanThreads = {};
      const hKey = this.humanThreadKey(chatterId, targetId);
      const hThread = g.mpHumanThreads[hKey] || (g.mpHumanThreads[hKey] = []);
      hThread.push({ from: chatterId, text });
      if (hThread.length > 40) g.mpHumanThreads[hKey] = hThread.slice(-40);
      const payload = JSON.stringify({ type: 'chatMsg', from: chatterId, fromName: nameOf(g, chatterId), text });
      for (const c of this.getConnections()) {
        if (this.connToPlayer.get(c.id) === this.humanFor(targetId)) c.send(payload);
      }
      connection.send(JSON.stringify({ type: 'chatReply', npcId: targetId, text: null, relayed: true }));
      await this.logFor(chatterId, chatterId, targetId, text);
      await this.logFor(targetId, chatterId, chatterId, text);
      await this.saveGame();
      return;
    }

    if (!g.mpThreads) g.mpThreads = {};
    const key = chatterId + ':' + targetId;
    const thread = g.mpThreads[key] || (g.mpThreads[key] = []);
    thread.push({ who: 'you', text, week: g.week, phase: g.phase });

    // AI target: Claude (if key) or the built-in engine, effects applied server-side.
    let result;
    try {
      result = await serverNpcChat(g, targetId, text, chatterId, thread.slice(0, -1), this.effectiveApiKey);
    } catch {
      result = { ...fallbackChat(g, targetId, text, chatterId), usedAi: false };
    }
    const reply = String(result.reply || '…').slice(0, 600);
    const fx = this.sanitizeChatEffects(result.effects);
    applyChatEffects(g, targetId, text, fx, chatterId);
    rememberExchange(g, targetId, chatterId, text);
    thread.push({ who: 'them', text: reply, week: g.week, phase: g.phase });
    if (thread.length > 24) g.mpThreads[key] = thread.slice(-24);
    // Who was standing close enough to hear comes from the client (it knows
    // where people are); whether they caught it, and what that costs, is
    // decided here. A seat a person is playing never "overhears": they did
    // not get the text.
    const near = (Array.isArray(listeners) ? listeners : []).slice(0, 12)
      .map((l) => ({ id: String(l?.[0] ?? ''), dist: Math.max(0, Number(l?.[1])) }))
      .filter((l) => isFinite(l.dist) && l.dist <= 6 && activeIds(g).includes(l.id) && !this.isActiveHuman(l.id));
    const overheard = applyEavesdrop(g, chatterId, targetId, near, text, fx).map((id) => nameOf(g, id));
    await this.logFor(chatterId, chatterId, targetId, text);
    await this.logFor(chatterId, targetId, targetId, reply, 'chat', !!result.usedAi);
    if (fx.promiseMade) await this.logFor(chatterId, 'note', targetId, `Promise recorded (you → ${nameOf(g, targetId)}): "${fx.promiseMade.text}"`);
    if (fx.npcPromise) await this.logFor(chatterId, 'note', targetId, `${nameOf(g, targetId)} gave their word: "${fx.npcPromise.text}"`);
    if (fx.suspicionOfLie) await this.logFor(chatterId, 'note', targetId, `${nameOf(g, targetId)} did not seem to buy that.`);
    for (const n of overheard) await this.logFor(chatterId, 'note', targetId, `${n} overheard that.`);
    await this.saveGame();
    this.broadcastGame(); // in case effects touched alliances/promises (personalized panels)
    connection.send(JSON.stringify({
      type: 'chatReply', npcId: targetId, text: reply, usedAi: !!result.usedAi, overheard,
      note: fx.npcPromise ? `📋 ${nameOf(g, targetId)} gave you their word: "${fx.npcPromise.text}"`
        : fx.promiseMade ? `📋 Promise recorded: "${fx.promiseMade.text}"`
        : (fx.allianceProposal?.accepted || fx.allianceSignal === 'accept') ? `🤝 ${nameOf(g, targetId)} is in.`
        : fx.allianceSignal === 'propose' ? `🤝 ${nameOf(g, targetId)} is offering to work together. Nothing is agreed until you say yes.`
        : fx.suspicionOfLie ? `👀 ${nameOf(g, targetId)} didn't seem to buy that…` : null,
    }));
  }

  // ---- Group conversations, alliances, diary (Phase 5b/5c) -----------------

  sendToPid(pid, obj) {
    const payload = JSON.stringify(obj);
    for (const c of this.getConnections()) {
      if (this.connToPlayer.get(c.id) === pid) c.send(payload);
    }
  }

  sendToEngine(engineId, obj) {
    const pid = this.humanFor(engineId);
    if (pid) this.sendToPid(pid, obj);
  }

  async handleStartGroup(pid, memberIds, isHouseMeeting) {
    const g = this.game;
    if (!g) return;
    const founder = this.engineForPlayer(pid);
    if (!founder || !this.canTalk(founder)) return;
    if (isHouseMeeting && this.liveMeeting()) return; // one house meeting at a time
    const ids = activeIds(g).filter((id) => id !== founder && memberIds.includes(id));
    if (ids.length < (isHouseMeeting ? 1 : 2)) return;
    if (!g.mpGroups) g.mpGroups = {};
    const groupId = 'grp' + (Object.keys(g.mpGroups).length + 1) + '_' + g.week;
    const members = [founder, ...ids];
    g.mpGroups[groupId] = { id: groupId, members, founder, isHouseMeeting: !!isHouseMeeting, log: [] };
    if (isHouseMeeting) {
      logEvent(g, 'house_meeting', `${nameOf(g, founder)} called a house meeting.`, ids);
      this.meeting = { groupId };
      this.huddle = null; // everyone is called in
    }
    const payload = {
      type: 'groupStart', groupId, members, memberNames: members.map((m) => nameOf(g, m)),
      founder, founderName: nameOf(g, founder), isHouseMeeting: !!isHouseMeeting,
    };
    for (const m of members) if (this.isHuman(m)) this.sendToEngine(m, payload);
    if (isHouseMeeting) await this.commit();
    else await this.saveGame();
  }

  async handleGroupMsg(pid, groupId, text) {
    const g = this.game;
    const grp = g?.mpGroups?.[groupId];
    if (!grp || !text || grp.closed) return;
    const senderId = this.engineForPlayer(pid);
    if (!senderId || !grp.members.includes(senderId) || !this.canTalk(senderId)) return;

    // Whisper: /whisper <name> <msg> — only that member truly hears it, but the
    // rest of the group notices the huddle (matches the single-player mechanic).
    const wm = text.match(/^\/(?:whisper|w)\s+(\S+)\s+([\s\S]+)/i);
    if (wm) {
      const targetId = grp.members.find((id) => id !== senderId && nameOf(g, id).toLowerCase() === wm[1].toLowerCase());
      if (!targetId) {
        this.sendToPid(pid, { type: 'groupSystem', groupId, text: `(No one named "${wm[1]}" is in this group.)` });
        return;
      }
      const secret = wm[2];
      for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupMsg', groupId, id: senderId, name: nameOf(g, senderId), text: `🤫 (whispers to ${nameOf(g, targetId)}) ${secret}` });
      let whisperReply = null;
      if (this.isActiveHuman(targetId)) {
        this.sendToEngine(targetId, { type: 'groupWhisper', groupId, from: senderId, fromName: nameOf(g, senderId), text: secret });
      } else {
        const r = await serverNpcChat(g, targetId, secret, senderId, [], this.effectiveApiKey);
        whisperReply = String(r.reply || '…').slice(0, 400);
        const fx = this.sanitizeChatEffects(r.effects);
        applyChatEffects(g, targetId, secret, fx, senderId);
        for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupMsg', groupId, id: targetId, name: nameOf(g, targetId), text: `🤫 ${whisperReply}`, usedAi: !!r.usedAi });
      }
      // Everyone else clocks the whispering.
      for (const id of grp.members) {
        if (id === senderId || id === targetId || !g.social[id]?.[senderId]) continue;
        g.social[id][senderId].threat = Math.min(100, g.social[id][senderId].threat + 5);
        g.social[id][senderId].trust = Math.max(0, g.social[id][senderId].trust - 3);
        g.memory[id]?.gossipHeard.push({
          text: `caught ${nameOf(g, senderId)} whispering with ${nameOf(g, targetId)} in a group — didn't like it`,
          aboutId: senderId, fromId: id, week: g.week, believed: true,
        });
        if (this.isHuman(id)) this.sendToEngine(id, { type: 'groupSystem', groupId, text: `🤫 You noticed ${nameOf(g, senderId)} whispering to ${nameOf(g, targetId)}.` });
      }
      await this.saveGame();
      return;
    }

    grp.log.push({ who: 'you', id: senderId, text });
    const groupKey = (m) => 'group:' + grp.members.filter((x) => x !== m).join(',');
    for (const m of grp.members) await this.logFor(m, senderId, groupKey(m), text, 'group');
    for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupMsg', groupId, id: senderId, name: nameOf(g, senderId), text });

    const aiMembers = grp.members.filter((m) => !this.isActiveHuman(m)); // an away player is voiced by the AI
    let result;
    try {
      result = await serverGroupChat(g, aiMembers, senderId, text, grp.log, this.effectiveApiKey);
    } catch {
      result = null;
    }
    if (!result || !Array.isArray(result.replies)) return;

    const replies = result.replies.filter((r) => aiMembers.includes(r.id) && r.reply).slice(0, 3);
    for (const r of replies) {
      const reply = String(r.reply).slice(0, 400);
      grp.log.push({ who: 'them', id: r.id, text: reply });
      for (const m of grp.members) await this.logFor(m, r.id, groupKey(m), reply, 'group', !!result.usedAi);
      for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupMsg', groupId, id: r.id, name: nameOf(g, r.id), text: reply, usedAi: !!result.usedAi });
    }
    for (const id of aiMembers) {
      const raw = (result.effects && result.effects[id]) || {};
      const fx = this.sanitizeChatEffects({ ...raw, promiseMade: result.promiseMade || null });
      fx.allianceSignal = 'none';
      fx.allianceProposal = null; // proposals are resolved once below, not per member
      applyChatEffects(g, id, text, fx, senderId);
      rememberExchange(g, id, senderId, text);
    }
    if (result.promiseMade) {
      for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupSystem', groupId, text: `📋 Everyone here heard that promise: "${result.promiseMade.text}"` });
    }
    if (result.allianceProposal) {
      if (result.allianceProposal.accepted) {
        const decliners = (result.allianceProposal.decliners || []).filter((id) => aiMembers.includes(id));
        const accepters = grp.members.filter((id) => id !== senderId && !decliners.includes(id));
        if (accepters.length) {
          const alRes = formOfficialAlliance(g, accepters[0], result.allianceProposal.name, accepters.slice(1), senderId);
          for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupSystem', groupId, text: `🤝 "${alRes.alliance.name}" is official: ${[senderId, ...accepters].map((id) => nameOf(g, id)).join(', ')}${decliners.length ? ` (out: ${decliners.map((id) => nameOf(g, id)).join(', ')})` : ''}` });
        }
      } else {
        for (const m of grp.members) if (this.isHuman(m)) this.sendToEngine(m, { type: 'groupSystem', groupId, text: `🚫 The room didn't commit. They'll remember it was asked.` });
      }
    }
    await this.saveGame();
    this.broadcastGame();
  }

  // Dedicated "Form Alliance" button flow: invite a specific list of members.
  // AI invitees decide immediately via allianceWillingness (as single-player
  // does); human invitees who are actually online get a real invite prompt
  // and the alliance isn't finalized until every one of them has answered
  // (or an absent one is covered — see isActiveHuman). A disconnected human
  // seat is treated like an AI for this purpose, same as comps/votes already
  // do, so the invite can't hang forever on someone who isn't there.
  async handleFormAlliance(pid, memberIds, name) {
    const g = this.game;
    if (!g) return;
    const founder = this.engineForPlayer(pid);
    if (!founder || !activeIds(g).includes(founder)) return;
    const picked = activeIds(g).filter((id) => id !== founder && memberIds.includes(id));
    if (!picked.length) return;
    const aiAccepts = [], aiDeclines = [], pendingHumans = [];
    for (const id of picked) {
      if (this.isActiveHuman(id)) { pendingHumans.push(id); continue; }
      const w = allianceWillingness(g, id, picked.filter((x) => x !== id), founder);
      (w.willing ? aiAccepts : aiDeclines).push({ id, reason: w.reason });
    }
    if (!pendingHumans.length) {
      this.finalizeAllianceInvite(founder, name, aiAccepts, aiDeclines, [], pid);
      return;
    }
    const inviteId = 'ai' + Math.random().toString(36).slice(2, 10);
    const timer = setTimeout(() => this.resolveAllianceInvite(inviteId), 60000);
    this.pendingAllianceInvites.set(inviteId, {
      pid, founder, name, aiAccepts, aiDeclines,
      pendingHumans: new Set(pendingHumans), responses: new Map(), timer,
    });
    const memberNames = [nameOf(g, founder), ...picked.map((id) => nameOf(g, id))];
    for (const humanId of pendingHumans) {
      this.sendToEngine(humanId, {
        type: 'allianceInvite', inviteId, from: founder, fromName: nameOf(g, founder),
        name, memberNames: memberNames.filter((n) => n !== nameOf(g, humanId)),
      });
    }
    this.sendToPid(pid, {
      type: 'allianceInviteSent', name,
      invitedNames: pendingHumans.map((id) => nameOf(g, id)),
    });
  }

  async handleAllianceInviteResponse(pid, inviteId, accept) {
    const invite = this.pendingAllianceInvites.get(inviteId);
    if (!invite) return; // already resolved/timed out, or unknown
    const engineId = this.engineForPlayer(pid);
    if (!engineId || !invite.pendingHumans.has(engineId)) return;
    invite.pendingHumans.delete(engineId);
    invite.responses.set(engineId, !!accept);
    if (invite.pendingHumans.size === 0) await this.resolveAllianceInvite(inviteId);
  }

  async resolveAllianceInvite(inviteId) {
    const invite = this.pendingAllianceInvites.get(inviteId);
    if (!invite) return;
    clearTimeout(invite.timer);
    this.pendingAllianceInvites.delete(inviteId);
    const g = this.game;
    if (!g) return;
    const humanAccepts = [], humanDeclines = [];
    for (const id of invite.responses.keys()) {
      if (invite.responses.get(id)) humanAccepts.push({ id, reason: 'in' });
      else humanDeclines.push({ id, reason: 'passed' });
    }
    // Anyone who never got a chance to answer (timeout, or disconnected mid-invite)
    // is a silent decline, not a forced yes.
    for (const id of invite.pendingHumans) humanDeclines.push({ id, reason: "didn't respond" });
    await this.finalizeAllianceInvite(
      invite.founder, invite.name, [...invite.aiAccepts, ...humanAccepts], [...invite.aiDeclines, ...humanDeclines],
      humanAccepts.map((a) => a.id), invite.pid
    );
  }

  async finalizeAllianceInvite(founder, name, accepts, declines, notifyJoinIds, pid) {
    const g = this.game;
    if (!g) return;
    let result = null;
    if (accepts.length) {
      result = formOfficialAlliance(g, accepts[0].id, name, accepts.slice(1).map((a) => a.id), founder);
    }
    for (const d of declines) {
      if (g.social[d.id]?.[founder]) g.social[d.id][founder].threat = Math.min(100, g.social[d.id][founder].threat + 6);
    }
    this.sendToPid(pid, {
      type: 'allianceResult', accepted: accepts.map((a) => ({ id: a.id, name: nameOf(g, a.id) })),
      declined: declines.map((d) => ({ id: d.id, name: nameOf(g, d.id), reason: d.reason })),
      alliance: result ? { id: result.alliance.id, name: result.alliance.name, existed: result.existed } : null,
    });
    for (const id of notifyJoinIds) {
      if (result) this.sendToEngine(id, { type: 'groupSystem', groupId: null, text: `🤝 You joined "${result.alliance.name}" with ${nameOf(g, founder)}.` });
    }
    await this.saveGame();
    this.broadcastGame();
  }

  async handleLeaveAlliance(pid, allianceId) {
    const g = this.game;
    if (!g) return;
    const engineId = this.engineForPlayer(pid);
    if (!engineId) return;
    const res = leaveAlliance(g, allianceId, engineId);
    if (!res) return;
    this.sendToPid(pid, { type: 'allianceLeft', name: res.name, others: res.others.map((id) => nameOf(g, id)), collapsed: res.collapsed });
    for (const id of res.others) {
      if (this.isHuman(id)) this.sendToEngine(id, { type: 'groupSystem', groupId: null, text: `💔 ${nameOf(g, engineId)} walked out of "${res.name}".` });
    }
    await this.saveGame();
    this.broadcastGame();
  }

  async handleDiary(pid, text) {
    const g = this.game;
    if (!g || !text) return;
    const engineId = this.engineForPlayer(pid);
    if (!engineId) return;
    if (!g.mpDiary) g.mpDiary = {};
    const log = g.mpDiary[engineId] || (g.mpDiary[engineId] = []);
    log.push({ who: 'you', text: String(text).slice(0, 400) });
    let reply, usedAi;
    try {
      ({ reply, usedAi } = await serverDiaryChat(g, engineId, log, this.effectiveApiKey));
    } catch {
      reply = fallbackDiary(g).reply;
      usedAi = false;
    }
    log.push({ who: 'them', text: reply });
    if (log.length > 30) g.mpDiary[engineId] = log.slice(-30);
    await this.logFor(engineId, engineId, 'diary', String(text).slice(0, 400), 'diary');
    await this.logFor(engineId, 'dr', 'diary', reply, 'diary');
    await this.saveGame();
    this.sendToPid(pid, { type: 'diaryReply', text: reply, usedAi });
  }

  // A late joiner takes over a still-active houseguest that's never been
  // claimed by any human (mid-season — the lobby-only claimSeat is for
  // before the season starts). AI covers everyone until someone claims them,
  // exactly like a Newcomer or cast seat left unclaimed at lobby time.
  // Who may approve handing an offline player's seat to `pid`: the host if
  // they are online and seated, otherwise any other online seated player.
  takeoverApprover(pid) {
    const s = this.state;
    const ok = (id) => id && id !== pid && s.players[id]?.online && s.players[id]?.seatId;
    if (ok(s.hostPlayerId)) return s.hostPlayerId;
    return Object.keys(s.players).find(ok) || null;
  }

  async handleTakeoverResponse(pid, reqId, allow) {
    const req = this.takeoverRequests?.[reqId];
    if (!req || req.approver !== pid) return;
    delete this.takeoverRequests[reqId];
    if (Date.now() - req.at > 10 * 60 * 1000) return;
    if (!allow) {
      this.sendToPid(req.pid, { type: 'takeoverNotice', text: 'Your request to take over that houseguest was declined.' });
      return;
    }
    await this.handleClaimLiveSeat(req.pid, req.seatId, req.customName, true);
  }

  async handleClaimLiveSeat(pid, seatId, customName, approved = false) {
    const g = this.game;
    const s = this.state;
    if (!g || s.phase !== 'playing') return;
    const seatDef = SEAT_DEFS.find((sd) => sd.id === seatId);
    if (!seatDef) return;
    const engineId = this.seatToEngineId(seatId);
    if (!activeIds(g).includes(engineId)) return; // evicted/gone — nothing to take over
    if (this.isActiveHuman(engineId)) return; // someone's already actively playing them
    const currentOwner = s.humanSeats?.[engineId] || null;
    if (currentOwner && currentOwner !== pid && !approved) {
      // The seat belongs to someone who is offline. Usually that someone is
      // the person asking — back on a different browser, or after their saved
      // login was lost — and there is no way to prove it. So ask a person:
      // any other seated player who is online decides. If nobody else is
      // online there is no one to wrong and no one to ask, so it is granted.
      const approver = this.takeoverApprover(pid);
      if (!approver) return this.handleClaimLiveSeat(pid, seatId, customName, true);
      const reqId = 'tk' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      this.takeoverRequests = this.takeoverRequests || {};
      this.takeoverRequests[reqId] = { pid, seatId, customName, approver, at: Date.now() };
      this.sendToPid(approver, {
        type: 'takeoverRequest', reqId,
        seatName: nameOf(g, engineId), byName: s.players[pid]?.name || 'Someone',
      });
      this.sendToPid(pid, { type: 'takeoverNotice', text: `${nameOf(g, engineId)} belongs to a player who is offline. Asked ${s.players[approver]?.name || 'another player'} to let you take over.` });
      return;
    }
    if (currentOwner && currentOwner !== pid) {
      // Approved hand-over: the old owner no longer holds this seat.
      if (s.players[currentOwner]) s.players[currentOwner].seatId = null;
    }
    // Moving from another seat: let go of it (the AI picks it up).
    const prevSeat = s.players[pid]?.seatId;
    if (prevSeat && prevSeat !== seatId) {
      const prevEngine = this.seatToEngineId(prevSeat);
      if (s.humanSeats?.[prevEngine] === pid) delete s.humanSeats[prevEngine];
      if (s.seats[prevSeat]) { s.seats[prevSeat].occupant = null; s.seats[prevSeat].occupantName = null; s.seats[prevSeat].connected = false; }
    }
    if (!s.humanSeats) s.humanSeats = {};
    s.humanSeats[engineId] = pid;
    if (!s.players[pid]) s.players[pid] = { name: 'Player', seatId: null, online: true };
    s.players[pid].seatId = seatId;
    const name = (customName && String(customName).trim().slice(0, 20)) || seatDef.name;
    if (s.seats[seatId]) {
      s.seats[seatId].occupant = pid;
      s.seats[seatId].occupantName = name;
      s.seats[seatId].connected = true;
    }
    // Same as at season start: a custom name carries into the actual game,
    // not just the (mostly moot, post-lobby) seat card.
    const hg = g.houseguests.find((h) => h.id === engineId);
    if (hg && name !== hg.name) hg.name = name;
    await this.persist();
    await this.saveGame();
    this.broadcastState();
    this.broadcastGame();
    if (this.turn?.kind === 'comp' && this.turn.players?.includes(engineId) && this.turn.scores?.[engineId] != null) {
      this.sendToPid(pid, {
        type: 'takeoverNotice',
        text: `AI already played this competition for ${nameOf(g, engineId)}. You'll control them after this result.`,
      });
    }
  }

  async persist() {
    await this.ctx.storage.put('state', this.state);
  }

  broadcastState() {
    for (const c of this.getConnections()) {
      const pid = this.connToPlayer.get(c.id) || null;
      c.send(JSON.stringify({ type: 'state', state: this.projectState(pid) }));
    }
  }

  onConnect(connection) {
    // Send current state immediately; seating happens on the client's `hello`.
    connection.send(JSON.stringify({ type: 'state', state: this.projectState() }));
    const game = this.projectGame();
    if (game) connection.send(JSON.stringify({ type: 'game', game }));
  }

  async onMessage(connection, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    // Anything that can move the game on runs one at a time. Many of these
    // wait on the AI for seconds; a second tap on "To the Vote" in that time
    // used to run the same step again, so one juror voted twice and the next
    // juror was skipped (the BB-XDWN finale).
    if (TURN_MESSAGES.has(msg?.type)) return this.runSerial(() => this.dispatch(connection, msg));
    return this.dispatch(connection, msg);
  }

  runSerial(fn) {
    const run = (this.turnChain || Promise.resolve()).then(fn).catch((e) => console.error('turn step failed', e));
    this.turnChain = run;
    return run;
  }

  async dispatch(connection, msg) {
    const s = this.state;

    switch (msg.type) {
      case 'hello': {
        const pid = String(msg.playerId || '').slice(0, 64);
        if (!pid) return;
        const providedToken = String(msg.token || '');
        let expectedToken = this.playerTokens[pid];
        if (expectedToken && providedToken !== expectedToken) {
          connection.send(JSON.stringify({ type: 'authError', reason: 'bad_token' }));
          try { connection.close(); } catch {}
          return;
        }
        if (!expectedToken) {
          expectedToken = this.makePlayerToken();
          this.playerTokens[pid] = expectedToken;
          await this.persistTokens();
        }
        this.connToPlayer.set(connection.id, pid);
        if (!s.players[pid]) s.players[pid] = { name: msg.name || 'Player', seatId: null, online: true };
        s.players[pid].online = true;
        if (msg.name) s.players[pid].name = String(msg.name).slice(0, 20);
        if (!s.hostPlayerId) s.hostPlayerId = pid; // first ever joiner = host
        if (s.players[pid].seatId && s.seats[s.players[pid].seatId]) {
          s.seats[s.players[pid].seatId].connected = true;
        }
        connection.send(JSON.stringify({ type: 'auth', playerId: pid, token: expectedToken }));
        connection.send(JSON.stringify({ type: 'state', state: this.projectState(pid) }));
        const engineId = this.engineForPlayer(pid);
        const game = this.projectGame(engineId, pid);
        if (game) connection.send(JSON.stringify({ type: 'game', game }));
        break;
      }

      case 'setName': {
        const pid = this.connToPlayer.get(connection.id);
        if (!pid || !s.players[pid]) return;
        s.players[pid].name = String(msg.name || 'Player').slice(0, 20);
        // Renaming applies to whichever seat this player currently occupies —
        // any seat, cast member or Newcomer alike (only the occupant of that
        // seat can rename it, since seatId is looked up from their own player
        // record, not passed in by the client).
        const seatId = s.players[pid].seatId;
        if (seatId && s.seats[seatId] && s.seats[seatId].occupant === pid) {
          s.seats[seatId].occupantName = s.players[pid].name;
        }
        break;
      }

      case 'claimSeat': {
        const pid = this.connToPlayer.get(connection.id);
        if (!pid || !s.players[pid]) return;
        if (s.phase !== 'lobby') return;
        const seat = s.seats[msg.seatId];
        if (!seat || seat.occupant) return; // taken or invalid
        this.releaseSeatOf(pid); // drop any previous seat
        seat.occupant = pid;
        seat.occupantName = seat.fixed ? seat.name : s.players[pid].name;
        seat.connected = true;
        s.players[pid].seatId = msg.seatId;
        break;
      }

      case 'claimLiveSeat': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleClaimLiveSeat(pid, msg.seatId, msg.name);
        return;
      }
      case 'takeoverResponse': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleTakeoverResponse(pid, String(msg.reqId || ''), !!msg.allow);
        return;
      }

      case 'releaseSeat': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) this.releaseSeatOf(pid);
        break;
      }

      case 'setSettings': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid !== s.hostPlayerId) return;
        const secs = Number(msg.phaseSeconds);
        if (secs >= 60 && secs <= 7200) s.settings.phaseSeconds = Math.round(secs);
        break;
      }

      case 'startSeason': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid !== s.hostPlayerId) return;
        if (s.phase !== 'lobby') return;
        const claimed = Object.values(s.seats).filter((x) => x.occupant);
        if (claimed.length < 1) return;

        // Build the authoritative game and seat the humans into houseguests.
        const newcomer = s.seats.newcomer;
        // Unclaimed (or unrenamed), the seat keeps the name the lobby showed.
        // It used to fall back to 'You', which every client then displayed as
        // another houseguest's name — "You wins HoH" with you sitting as Marcus.
        const playerName = (newcomer.occupant && newcomer.occupantName) || 'Newcomer';
        this.game = newGame(playerName, { shuffle: true });
        await this.clearTranscripts();
        s.humanSeats = {};
        for (const seat of claimed) {
          s.humanSeats[this.seatToEngineId(seat.id)] = seat.occupant;
          // A renamed cast seat (e.g. "Rae" -> "Wife") carries that name into
          // the actual game — nameOf() reads g.houseguests everywhere (HUD,
          // dialogue, jury), so this isn't just a lobby-card cosmetic.
          if (seat.id !== 'newcomer' && seat.occupantName) {
            const hg = this.game.houseguests.find((h) => h.id === seat.id);
            if (hg) hg.name = seat.occupantName;
          }
        }
        // The backstory alliances (formed "before the season") were written
        // for single player. A person never agreed to one, so they start
        // outside it; online they were held to it anyway: in BB-XDWN Rae held
        // a grudge for a vote against "The Day Ones", an alliance the player
        // never knew about, and Marcus "walked out" of one he never joined.
        for (const al of this.game.alliances || []) {
          if (al.formedWeek >= 1) continue;
          al.members = al.members.filter((m) => !s.humanSeats[m]);
          if (al.members.length < 2) al.dead = true;
        }
        s.phase = 'playing';
        s.startedAt = msg.clientTime || 0;
        if (msg.apiKey) { this.apiKey = String(msg.apiKey); await this.ctx.storage.put('apiKey', this.apiKey); }
        s.aiPowered = !!this.effectiveApiKey; // clients can show "Claude-powered" (no key value)
        await this.persist();
        this.broadcastState();
        await this.beginSeason(); // kicks off week 1; commits + broadcasts game
        return;
      }

      case 'chat': {
        const pid = this.connToPlayer.get(connection.id);
        const chatter = this.engineForPlayer(pid);
        if (chatter && msg.targetId) await this.handleChat(chatter, msg.targetId, String(msg.text || '').slice(0, 400), connection, msg.listeners);
        return;
      }
      case 'approachRequest': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleApproachRequest(pid);
        return;
      }
      case 'approachAnswer': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleApproachAnswer(pid, String(msg.id || ''), !!msg.accept);
        return;
      }
      case 'goPrivate': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleGoPrivate(pid, msg);
        return;
      }
      case 'exportRecord': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleExport(pid, String(msg.version || '').slice(0, 20).replace(/[^\w.-]/g, ''));
        return;
      }
      case 'getChatThread': {
        const pid = this.connToPlayer.get(connection.id);
        const chatter = this.engineForPlayer(pid);
        if (!chatter || !msg.targetId) return;
        const g = this.game;
        // With a person: the shared log. With a houseguest the AI is playing:
        // this player's own thread with them, so a conversation reopens where
        // it left off, as it does in single-player.
        const target = String(msg.targetId);
        const hThread = this.isActiveHuman(target)
          ? (g?.mpHumanThreads && g.mpHumanThreads[this.humanThreadKey(chatter, target)]) || []
          : ((g?.mpThreads && g.mpThreads[chatter + ':' + target]) || []).map((m) => ({ from: m.who === 'you' ? chatter : target, text: m.text }));
        connection.send(JSON.stringify({ type: 'chatThread', targetId: msg.targetId, entries: hThread }));
        return;
      }
      case 'pos': {
        // Ephemeral position relay — not persisted, not part of authoritative
        // game state, just a live broadcast so other humans see you walk around.
        const pid = this.connToPlayer.get(connection.id);
        const engineId = pid ? this.engineForPlayer(pid) : null;
        if (!engineId) return;
        const x = Number(msg.x), z = Number(msg.z), rotY = Number(msg.rotY);
        if (!isFinite(x) || !isFinite(z) || !isFinite(rotY)) return;
        const payload = JSON.stringify({ type: 'pos', id: engineId, x, z, rotY });
        for (const c of this.getConnections()) {
          if (c.id !== connection.id) c.send(payload);
        }
        return;
      }

      // ---- In-game player actions ----
      case 'advanceTurn': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid && (!msg.turnId || msg.turnId === this.turn?.id)) await this.advanceTurn(pid);
        return;
      }
      case 'compScore': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitCompScore(pid, msg.score);
        return;
      }
      case 'nominate': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitNominations(pid, msg.ids);
        return;
      }
      case 'vetoDecision': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitVetoDecision(pid, msg.use, msg.savedId);
        return;
      }
      case 'replacement': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitReplacement(pid, msg.id);
        return;
      }
      case 'vote': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitVote(pid, msg.target);
        return;
      }
      case 'finalCut': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitFinalCut(pid, msg.cutId);
        return;
      }
      case 'juryQuestion': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitJurorQuestion(pid, msg.text);
        return;
      }
      case 'juryAnswer': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitJurorAnswer(pid, msg.text);
        return;
      }
      case 'juryVote': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.submitJurorVote(pid, msg.vote, msg.reasoning);
        return;
      }
      case 'startGroup': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleStartGroup(pid, msg.memberIds || [], !!msg.isHouseMeeting);
        return;
      }
      case 'leaveGroup': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleLeaveGroup(pid, String(msg.groupId || ''));
        return;
      }
      case 'groupMsg': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleGroupMsg(pid, msg.groupId, String(msg.text || '').slice(0, 400));
        return;
      }
      case 'formAlliance': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleFormAlliance(pid, msg.memberIds || [], msg.name ? String(msg.name).slice(0, 40) : null);
        return;
      }
      case 'allianceInviteResponse': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleAllianceInviteResponse(pid, msg.inviteId, !!msg.accept);
        return;
      }
      case 'leaveAlliance': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleLeaveAlliance(pid, msg.allianceId);
        return;
      }
      case 'diary': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleDiary(pid, msg.text);
        return;
      }
      case 'npcPos': {
        // Ephemeral, like 'pos': one client simulates the AI houseguests and
        // the rest play it back. Not game state — nothing here is trusted or
        // stored, only bounded and passed on.
        const pid = this.connToPlayer.get(connection.id);
        if (!pid || !this.engineForPlayer(pid) || !Array.isArray(msg.list)) return;
        const list = [];
        for (const row of msg.list.slice(0, 12)) {
          if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
          const x = Number(row[1]), z = Number(row[2]), rotY = Number(row[3]);
          if (!isFinite(x) || !isFinite(z) || !isFinite(rotY)) continue;
          if (this.isActiveHuman(row[0])) continue; // a person's body is theirs
          list.push([row[0].slice(0, 16), x, z, rotY]);
        }
        const mh = msg.h;
        const h = mh && typeof mh.a === 'string' && typeof mh.b === 'string' && isFinite(Number(mh.x)) && isFinite(Number(mh.z))
          ? { a: mh.a.slice(0, 16), b: mh.b.slice(0, 16), x: Number(mh.x), z: Number(mh.z), ready: !!mh.ready }
          : null;
        const payload = JSON.stringify({ type: 'npcPos', list, h });
        for (const c of this.getConnections()) if (c.id !== connection.id) c.send(payload);
        return;
      }
      case 'chatPresence': {
        // One human opened or closed their side of a 1-on-1 with another
        // human. Told only to that other person.
        const pid = this.connToPlayer.get(connection.id);
        const from = pid ? this.engineForPlayer(pid) : null;
        const target = typeof msg.targetId === 'string' ? msg.targetId : null;
        if (!from || !target || target === from || !this.game || !this.isHuman(target)) return;
        this.sendToEngine(target, { type: 'chatPresence', from, fromName: nameOf(this.game, from), open: !!msg.open });
        return;
      }
      case 'npcHold': {
        const pid = this.connToPlayer.get(connection.id);
        if (!pid || !this.engineForPlayer(pid) || typeof msg.id !== 'string') return;
        const payload = JSON.stringify({ type: 'npcHold', id: msg.id.slice(0, 16), on: !!msg.on });
        for (const c of this.getConnections()) if (c.id !== connection.id) c.send(payload);
        return;
      }
      case 'huddleRequest': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) this.handleHuddleRequest(pid);
        return;
      }
      case 'huddleHeard': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleHuddleHeard(pid, String(msg.id || ''));
        return;
      }
      case 'huddleSpotted': {
        const pid = this.connToPlayer.get(connection.id);
        if (pid) await this.handleHuddleSpotted(pid, String(msg.id || ''));
        return;
      }
      case 'forceResolve': {
        // Host override: AI-cover any players we're waiting on and move ahead.
        const pid = this.connToPlayer.get(connection.id);
        if (pid === this.state.hostPlayerId && this.turn && (!msg.turnId || msg.turnId === this.turn.id)) await this.hostMoveOn();
        return;
      }

      case 'endSession': {
        // Hard shutdown, distinct from Leave: ends the room for EVERYONE, not
        // just the host's own seat. Host-only, works in the lobby or mid-game.
        const pid = this.connToPlayer.get(connection.id);
        if (pid === this.state.hostPlayerId) await this.endSession();
        return;
      }

      default:
        return;
    }

    await this.persist();
    this.broadcastState();
  }

  releaseSeatOf(pid) {
    const s = this.state;
    const player = s.players[pid];
    if (!player || !player.seatId) return;
    const seat = s.seats[player.seatId];
    if (seat && seat.occupant === pid) {
      seat.occupant = null;
      seat.occupantName = null;
      seat.connected = false;
      if (!seat.fixed) seat.name = 'Newcomer';
    }
    player.seatId = null;
  }

  // Host force-shutdown: end the room for everyone right now. Tells every
  // connection why, then resets storage to a clean lobby so a stray
  // reconnect with the same code doesn't resurrect stale state, and finally
  // drops every socket.
  async endSession() {
    const payload = JSON.stringify({ type: 'roomClosed', reason: 'The host ended this session.' });
    for (const c of this.getConnections()) {
      try { c.send(payload); } catch {}
    }
    this.state = this.freshLobby();
    this.game = null;
    this.turn = null;
    this.apiKey = null;
    this.playerTokens = {};
    this.tx = {};
    this.approaches = {};
    await this.ctx.storage.deleteAll();
    for (const c of this.getConnections()) {
      try { c.close(); } catch {}
    }
    this.connToPlayer.clear();
  }

  async onClose(connection) {
    const pid = this.connToPlayer.get(connection.id);
    this.connToPlayer.delete(connection.id);
    if (!pid) return;
    const s = this.state;
    // Player may have another live tab; only mark offline if no other conn.
    const stillConnected = [...this.connToPlayer.values()].includes(pid);
    if (stillConnected) return;
    if (s.players[pid]) s.players[pid].online = false;

    if (s.phase === 'lobby') {
      this.releaseSeatOf(pid); // in lobby, a drop frees the seat
      await this.persist();
      this.broadcastState();
      return;
    }

    // In-game: seat stays theirs (they can reclaim), but AI covers them now.
    if (s.players[pid]?.seatId && s.seats[s.players[pid].seatId]) {
      s.seats[s.players[pid].seatId].connected = false;
    }
    // Reassign host so result screens can still advance.
    if (pid === s.hostPlayerId) {
      const nextHost = Object.entries(s.players).find(([id, p]) => id !== pid && p.online && p.seatId);
      if (nextHost) s.hostPlayerId = nextHost[0];
    }
    await this.persist();
    this.broadcastState();
    // AI-cover their pending action so the game doesn't stall.
    const engineId = this.engineForPlayer(pid);
    if (engineId && this.turn) await this.runSerial(() => this.turn && this.coverDisconnected(engineId));
    else this.broadcastGame();
  }
}

// ---- Server-hosted AI key (Phase 4.5.5) ------------------------------------
// A single global secret (set via `wrangler secret put ANTHROPIC_API_KEY`)
// powers single-player Claude calls for every device — nobody has to type a
// key in ever again. If the secret isn't configured, callers get a 503 and
// the client falls back to its own key (or the built-in offline engine),
// exactly like before this existed. Since the page is public, a light global
// rate gate (RateLimiter DO) protects the operator's key from abuse.

const ALLOWED_API_ORIGINS = new Set([
  'https://skeyd87-rgb.github.io',
]);

function allowedApiOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  if (ALLOWED_API_ORIGINS.has(origin)) return origin;
  try {
    const url = new URL(origin);
    const isLocal = (url.hostname === 'localhost' || url.hostname === '127.0.0.1') && /^https?:$/.test(url.protocol);
    return isLocal ? origin : null;
  } catch {
    return null;
  }
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Vary': 'Origin',
  };
}

function jsonResponse(body, status = 200, origin = null) {
  const headers = { 'content-type': 'application/json' };
  if (origin) Object.assign(headers, corsHeaders(origin));
  return new Response(JSON.stringify(body), { status, headers });
}

async function handleApiChat(request, env) {
  const origin = allowedApiOrigin(request);
  if (!origin) return jsonResponse({ error: 'forbidden_origin' }, 403);
  if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(origin) });
  if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405, origin);
  if (!env.ANTHROPIC_API_KEY) return jsonResponse({ error: 'no_server_key' }, 503, origin);

  if (env.RATE_LIMITER) {
    // Per-player first, then a global backstop for the shared key. A single
    // global bucket meant one busy conversation could lock out everyone: each
    // houseguest line costs two calls (the reply plus its factual audit), so
    // 30/min globally was only ~15 replies a minute for the whole game.
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    for (const [name, limit] of [[`ip:${ip}`, 60], ['global', 400]]) {
      const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name));
      const gate = await (await stub.fetch(`https://rate-limiter/check?limit=${limit}`)).json();
      if (!gate.allowed) {
        return jsonResponse({ error: 'rate_limited', scope: name === 'global' ? 'global' : 'player' }, 429, origin);
      }
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'bad_request' }, 400, origin);
  }
  const { system, messages, maxTokens } = body || {};
  if (!system || !Array.isArray(messages)) return jsonResponse({ error: 'bad_request' }, 400, origin);
  // Never silently cut away late-season evidence or the output/grounding rules.
  if (String(system).length > 120000 || JSON.stringify(messages).length > 240000) return jsonResponse({ error: 'context_too_large' }, 413, origin);

  // Daily spend cap on the shared key (party/budget.js). 503 is the client's
  // "no server key" path: it goes to the offline writer without retrying.
  const cappedMax = Math.min(Math.max(Number(maxTokens) || 700, 1), 3000);
  const settle = await reserve(env, { system, messages: messages.slice(-24), maxTokens: cappedMax });
  if (!settle) return jsonResponse({ error: 'daily_budget' }, 503, origin);

  let res;
  try {
    res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: cappedMax,
        thinking: { type: 'disabled' },
        system: String(system),
        messages: messages.slice(-24),
      }),
    });
  } catch {
    await settle(null);
    return jsonResponse({ error: 'upstream_unreachable' }, 502, origin);
  }
  if (!res.ok) {
    await settle(null);
    return jsonResponse({ error: 'upstream', status: res.status }, 502, origin);
  }
  const data = await res.json().catch(() => ({}));
  await settle(data.usage);
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  return jsonResponse({ text }, 200, origin);
}

// Fixed-window request counter, resets every 60s. One instance per bucket name
// (per-IP and a global backstop), with the ceiling passed in by the caller.
export class RateLimiter {
  constructor(state) {
    this.state = state;
    this.count = 0;
    this.windowStart = 0;
  }
  async fetch(request) {
    const url = new URL(request.url);
    // Running dollar total for one day's shared-key spend (party/budget.js).
    // Persisted, so a restarted instance does not forget what was spent.
    // /reserve checks and holds in one step, so concurrent calls cannot all
    // pass against the same balance; /spend settles a hold (negative adds
    // release what was over-reserved).
    if (url.pathname === '/spend' || url.pathname === '/reserve') {
      let spent = (await this.state.storage.get('spent')) || 0;
      let allowed = true;
      let add = Number(url.searchParams.get('add')) || 0;
      if (url.pathname === '/reserve') {
        const est = Math.max(Number(url.searchParams.get('est')) || 0, 0);
        const cap = Number(url.searchParams.get('cap')) || 0;
        allowed = spent + est <= cap;
        add = allowed ? est : 0;
      }
      if (add) {
        spent = Math.max(spent + add, 0);
        await this.state.storage.put('spent', spent);
      }
      return new Response(JSON.stringify({ spent, allowed }), { headers: { 'content-type': 'application/json' } });
    }
    const limit = Number(url.searchParams.get('limit')) || 30;
    const now = Date.now();
    if (now - this.windowStart > 60000) {
      this.windowStart = now;
      this.count = 0;
    }
    this.count++;
    return new Response(JSON.stringify({ allowed: this.count <= limit }), { headers: { 'content-type': 'application/json' } });
  }
}

// Worker entry: route /parties/room/:code to the Room Durable Object;
// /api/chat to the server-hosted-key proxy; everything else falls through.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/chat') return handleApiChat(request, env);
    return (await routePartykitRequest(request, env)) || new Response('BB Jury House room server', { status: 200 });
  },
};
