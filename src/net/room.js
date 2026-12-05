// Client-side room connection (PartySocket wrapper). Phase 1: lobby.
// The room "code" is the PartyKit room id — shareable, human-friendly.

import PartySocket from 'partysocket';

// Where the room server lives. Locally `npm run dev:server` (wrangler dev) serves on :1999;
// production points at the deployed worker (set VITE_PARTYKIT_HOST at build).
// The deployed Cloudflare Worker host, or localhost for `wrangler dev`.
// Updated with the real workers.dev URL after the first deploy.
const PARTY_HOST =
  import.meta.env?.VITE_PARTYKIT_HOST ||
  (location.hostname === 'localhost' || location.hostname === '127.0.0.1'
    ? 'localhost:1999'
    : 'bb-jury-house.skeyd87.workers.dev'); // deployed Cloudflare Worker

const PID_KEY = 'bbjury.playerId';
const TOKEN_KEY = 'bbjury.playerToken';

export function getPlayerId() {
  let id = localStorage.getItem(PID_KEY);
  if (!id) {
    id = 'p_' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
    localStorage.setItem(PID_KEY, id);
  }
  return id;
}

// Each room issues its own token for a player id. They used to be kept in ONE
// slot, so joining any second room overwrote the first room's token and that
// room then refused the player for good ("bad_token") — with no way back in.
// Now: one { pid, token } per room code. The old single slot is still read
// once as a fallback, so a seat held from before this change is not lost.
const IDS_KEY = 'bbjury.roomIds';
function roomIds() {
  try { return JSON.parse(localStorage.getItem(IDS_KEY) || '{}') || {}; } catch { return {}; }
}
function saveRoomId(code, entry) {
  const all = roomIds();
  if (entry) all[code] = { ...entry, at: Date.now() };
  else delete all[code];
  // Keep the most recent 20 rooms.
  const keep = Object.entries(all).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 20);
  try { localStorage.setItem(IDS_KEY, JSON.stringify(Object.fromEntries(keep))); } catch { /* storage unavailable */ }
}
function identityFor(code) {
  const saved = roomIds()[code];
  if (saved?.pid) return { pid: saved.pid, token: saved.token || '' };
  return { pid: getPlayerId(), token: localStorage.getItem(TOKEN_KEY) || '' };
}
// The room will not accept what we hold (token lost or overwritten). There
// is no recovering that identity, so take a fresh one for THIS room only and
// come in as a new arrival; the old seat can be asked for from inside.
function freshIdentityFor(code) {
  const pid = 'p_' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  saveRoomId(code, { pid, token: '' });
  return pid;
}

const CODE_CHARS = 'ACDEFGHJKMNPQRSTUVWXYZ2345679'; // no ambiguous chars
export function makeRoomCode() {
  let c = '';
  for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return 'BB-' + c;
}

// Normalize user-typed codes: uppercase, ensure BB- prefix, strip junk.
export function normalizeCode(input) {
  let c = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.startsWith('BB')) c = c.slice(2);
  return 'BB-' + c;
}

// Recently-joined rooms, so leaving a session doesn't mean retyping the code
// to get back in — shown as one-click chips on the entry screen.
const RECENT_KEY = 'bbjury.recentRooms';
const MAX_RECENT = 5;

export function getRecentRooms() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function rememberRoom(code) {
  if (!code) return;
  const list = getRecentRooms().filter((r) => r.code !== code);
  list.unshift({ code, lastSeen: Date.now() });
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
  } catch {
    // storage full/unavailable — quietly skip, not worth interrupting play
  }
}

export function forgetRoom(code) {
  const list = getRecentRooms().filter((r) => r.code !== code);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {}
}

export class Room {
  constructor() {
    this.socket = null;
    this.code = null;
    this.playerId = getPlayerId();
    this.onState = null; // (state) => {}
    this.onGame = null; // (game) => {}  authoritative game snapshot
    this.onChatMsg = null; // (from, fromName, text) => {}  incoming human message
    this.onOpen = null;
    this.onClose = null;
    this.onGroupStart = null; // (payload) => {}
    this.onGroupMsg = null; // (groupId, id, name, text) => {}
    this.onGroupSystem = null; // (groupId, text) => {}
    this.onGroupWhisper = null; // (from, fromName, text) => {}
    this.onAllianceResult = null; // (payload) => {}
    this.onAllianceLeft = null; // (payload) => {}
    this.onAllianceInvite = null; // (payload) => {} — a human founder invited YOU into an alliance
    this.onAllianceInviteSent = null; // (payload) => {} — your invites went out, waiting on humans
    this.onPos = null; // (engineId, x, z, rotY) => {}
    this.onAiStatus = null; // (usedAi: bool) => {} — fires on any server response carrying an AI-vs-fallback flag
    this.onRoomClosed = null; // (reason: string) => {} — host force-ended the session for everyone
    this.onTakeoverNotice = null; // (text: string) => {} — late takeover status/denial
    this.lastState = null;
    this.lastGame = null;
    this._chatWaiters = {}; // npcId -> resolve fn
    this._threadWaiters = {}; // targetId -> resolve fn
    this._wasConnected = false;
    this._explicitDisconnect = false;
    this._authenticated = false;
  }

  connect(code, name) {
    this.code = code;
    this._name = name;
    this._authenticated = false;
    this.playerId = identityFor(code).pid;
    this.socket = new PartySocket({ host: PARTY_HOST, party: 'room', room: code });

    this.socket.addEventListener('open', () => {
      this._wasConnected = true;
      // PartySocket reconnects on its own and fires 'open' again. Read the
      // identity fresh each time: the token the room issues on the first
      // hello is saved after this handler was made, and resending the empty
      // one from connect() time got the player refused as bad_token, so a
      // phone that slept for a moment came back as a stranger (seat and
      // host role lost).
      const now = identityFor(code);
      this.playerId = now.pid;
      this.send('hello', { playerId: now.pid, token: now.token, name });
      this.onOpen && this.onOpen();
    });
    this.socket.addEventListener('message', (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (typeof msg.usedAi === 'boolean') this.onAiStatus && this.onAiStatus(msg.usedAi);
      if (msg.type === 'auth') {
        this._authenticated = true;
        if (msg.playerId === this.playerId) saveRoomId(this.code, { pid: this.playerId, token: msg.token });
        this._authRetried = false;
      } else if (msg.type === 'authError') {
        this._authenticated = false;
        const dead = this.socket;
        if (this._authRetried) {
          // A fresh identity was refused too: give up rather than loop.
          this._explicitDisconnect = true;
          dead && dead.close();
        } else {
          this._authRetried = true;
          this.lostIdentity = true; // the UI explains why you came back as a newcomer
          freshIdentityFor(this.code);
          this._explicitDisconnect = true; // closing the refused socket is deliberate
          dead && dead.close();
          this.connect(this.code, this._name);
        }
      } else if (msg.type === 'state') {
        this.lastState = msg.state;
        if (this._authenticated) this.onState && this.onState(msg.state);
      } else if (msg.type === 'game') {
        this.lastGame = msg.game;
        if (this._authenticated) this.onGame && this.onGame(msg.game);
      } else if (msg.type === 'chatReply') {
        const w = this._chatWaiters[msg.npcId];
        if (w) { delete this._chatWaiters[msg.npcId]; w({ text: msg.text, note: msg.note, overheard: msg.overheard || [] }); }
      } else if (msg.type === 'approach') {
        this.onApproach && this.onApproach(msg);
      } else if (msg.type === 'approachOpener') {
        const w = this._openerWaiters && this._openerWaiters[msg.npcId];
        if (w) { delete this._openerWaiters[msg.npcId]; w(msg.text); }
      } else if (msg.type === 'npcSummon') {
        this.onNpcSummon && this.onNpcSummon(msg.id, msg.to, !!msg.on);
      } else if (msg.type === 'npcLead') {
        this.onNpcLead && this.onNpcLead(msg.id, msg.x, msg.z);
      } else if (msg.type === 'exportRecord') {
        if (this._exportWaiter) { const w = this._exportWaiter; this._exportWaiter = null; w(msg); }
      } else if (msg.type === 'chatMsg') {
        this.onChatMsg && this.onChatMsg(msg.from, msg.fromName, msg.text);
      } else if (msg.type === 'chatThread') {
        const w = this._threadWaiters[msg.targetId];
        if (w) { delete this._threadWaiters[msg.targetId]; w(msg.entries || []); }
      } else if (msg.type === 'groupStart') {
        this.onGroupStart && this.onGroupStart(msg);
      } else if (msg.type === 'groupMsg') {
        this.onGroupMsg && this.onGroupMsg(msg.groupId, msg.id, msg.name, msg.text);
      } else if (msg.type === 'groupEnd') {
        this.onGroupEnd && this.onGroupEnd(msg.groupId);
      } else if (msg.type === 'groupSystem') {
        this.onGroupSystem && this.onGroupSystem(msg.groupId, msg.text);
      } else if (msg.type === 'groupWhisper') {
        this.onGroupWhisper && this.onGroupWhisper(msg.from, msg.fromName, msg.text);
      } else if (msg.type === 'allianceResult') {
        this.onAllianceResult && this.onAllianceResult(msg);
      } else if (msg.type === 'allianceLeft') {
        this.onAllianceLeft && this.onAllianceLeft(msg);
      } else if (msg.type === 'allianceInvite') {
        this.onAllianceInvite && this.onAllianceInvite(msg);
      } else if (msg.type === 'allianceInviteSent') {
        this.onAllianceInviteSent && this.onAllianceInviteSent(msg);
      } else if (msg.type === 'diaryReply') {
        if (this._diaryWaiter) { const w = this._diaryWaiter; this._diaryWaiter = null; w(msg.text); }
      } else if (msg.type === 'pos') {
        this.onPos && this.onPos(msg.id, msg.x, msg.z, msg.rotY);
      } else if (msg.type === 'roomClosed') {
        this._explicitDisconnect = true; // host ended it — don't try to reconnect
        this.onRoomClosed && this.onRoomClosed(msg.reason);
      } else if (msg.type === 'chatPresence') {
        this.onChatPresence && this.onChatPresence(msg.from, msg.fromName, msg.open);
      } else if (msg.type === 'npcPos') {
        this.onNpcPos && this.onNpcPos(msg);
      } else if (msg.type === 'npcHold') {
        this.onNpcHold && this.onNpcHold(msg.id, msg.on);
      } else if (msg.type === 'huddleIntel') {
        this.onHuddleIntel && this.onHuddleIntel(msg.text);
      } else if (msg.type === 'huddleSpotted') {
        this.onHuddleSpotted && this.onHuddleSpotted(msg);
      } else if (msg.type === 'takeoverRequest') {
        this.onTakeoverRequest && this.onTakeoverRequest(msg);
      } else if (msg.type === 'takeoverNotice') {
        this.onTakeoverNotice && this.onTakeoverNotice(msg.text);
      }
    });
    this.socket.addEventListener('close', () => {
      const wasConnected = this._wasConnected;
      this._wasConnected = false;
      this.onClose && this.onClose(wasConnected && !this._explicitDisconnect);
    });
    this._explicitDisconnect = false;
    return this;
  }

  send(type, payload = {}) {
    if (this.socket && this.socket.readyState === 1) {
      this.socket.send(JSON.stringify({ type, ...payload }));
    }
  }

  // Send a chat message to a houseguest; resolves with { text, note } reply.
  // Say yes to a houseguest who came over; resolves with their opening line
  // (null if the server never answers — an older server has no approaches).
  acceptApproach(id, npcId) {
    return new Promise((resolve) => {
      (this._openerWaiters ||= {})[npcId] = resolve;
      this.send('approachAnswer', { id, accept: true });
      setTimeout(() => {
        if (this._openerWaiters[npcId] === resolve) { delete this._openerWaiters[npcId]; resolve(null); }
      }, 30000);
    });
  }

  // This player's record of the season; resolves with { text, filename, full } or null.
  requestExport() {
    return new Promise((resolve) => {
      this._exportWaiter = resolve;
      // The build the player is running, so the record says which one it was.
      this.send('exportRecord', { version: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '' });
      setTimeout(() => {
        if (this._exportWaiter === resolve) { this._exportWaiter = null; resolve(null); }
      }, 8000);
    });
  }

  // listeners: who is standing within earshot, as [[id, distance], ...].
  sendChat(targetId, text, listeners = []) {
    return new Promise((resolve) => {
      this._chatWaiters[targetId] = resolve;
      this.send('chat', { targetId, text, listeners });
      setTimeout(() => {
        if (this._chatWaiters[targetId]) { delete this._chatWaiters[targetId]; resolve({ text: '(no reply — try again)' }); }
      }, 30000);
    });
  }

  // Shared human-human 1-on-1 history — fetched fresh each time a chat with
  // a human is opened, so both sides see the same conversation regardless of
  // who's had their panel open when.
  getChatThread(targetId) {
    return new Promise((resolve) => {
      this._threadWaiters[targetId] = resolve;
      this.send('getChatThread', { targetId });
      setTimeout(() => {
        if (this._threadWaiters[targetId]) { delete this._threadWaiters[targetId]; resolve([]); }
      }, 8000);
    });
  }

  startGroup(memberIds, isHouseMeeting) { this.send('startGroup', { memberIds, isHouseMeeting }); }
  sendGroupMsg(groupId, text) { this.send('groupMsg', { groupId, text }); }
  leaveGroup(groupId) { this.send('leaveGroup', { groupId }); }
  formAlliance(memberIds, name) { this.send('formAlliance', { memberIds, name }); }
  respondAllianceInvite(inviteId, accept) { this.send('allianceInviteResponse', { inviteId, accept }); }
  leaveAllianceOnline(allianceId) { this.send('leaveAlliance', { allianceId }); }

  sendDiary(text) {
    return new Promise((resolve) => {
      this._diaryWaiter = resolve;
      this.send('diary', { text });
      setTimeout(() => { if (this._diaryWaiter === resolve) { this._diaryWaiter = null; resolve('(no reply — try again)'); } }, 30000);
    });
  }

  sendPos(x, z, rotY) { this.send('pos', { x, z, rotY }); }

  claimSeat(seatId) { this.send('claimSeat', { seatId }); }
  claimLiveSeat(seatId, name) { this.send('claimLiveSeat', { seatId, name }); }
  endSession() { this.send('endSession'); }
  releaseSeat() { this.send('releaseSeat'); }
  setName(name) { this.send('setName', { name }); }
  setSettings(phaseSeconds) { this.send('setSettings', { phaseSeconds }); }
  startSeason() {
    // AI is powered server-side by the app's own shared key — see
    // party/server.js's effectiveApiKey getter.
    this.send('startSeason', { clientTime: Date.now() });
  }

  isHost() {
    return !!this.lastState?.isHost;
  }

  mySeatId() {
    return this.lastState?.mySeatId || null;
  }

  disconnect() {
    this._explicitDisconnect = true;
    this.socket && this.socket.close();
    this.socket = null;
  }

  // Reconnect the same room/name after an unexpected drop (does not reset
  // playerId, so the server reunites us with our existing seat).
  reconnect(name) {
    this.connect(this.code, name);
  }
}
