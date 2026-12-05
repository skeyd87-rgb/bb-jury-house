// Director: boots the world, runs the season, wires UI <-> engine <-> AI.

import { createScene, ROOMS } from './world/scene.js';
import { WorldController, LISTEN_R, SPOT_R } from './world/movement.js';
import { createCharacter } from './world/characters.js';
import { createBroadcast } from './ui/broadcast.js';
import { PLAYER_ID } from './game/cast.js';
import {
  newGame, loadGame, saveGame, clearSave,
  activeIds, activeNpcIds, nameOf, logEvent, sharedAlliance,
} from './game/state.js';
import {
  resolveComp, decideNominations, applyNominations, vetoPlayers,
  decideVetoUse, decideReplacement, applyVeto, applyVetoSave, applyReplacement,
  resolveEviction, applyEviction, nextPhase, evictionDesire, phaseLabel,
} from './game/season.js';
import { buildFinaleContext, countJuryVotes, winnerFromJuryVotes, playerPlacement } from './game/finale.js';
import { chooseApproacher, APPROACH_REASON_TEXT, allianceWillingness, formOfficialAlliance, leaveAlliance, applySpotted, applyEavesdrop, applyPulledAside } from './game/social.js';
import { pickHuddlePair, huddleIntel, recordIntel, houseReadView } from './game/intel.js';
import { showHouseRead } from './ui/houseread.js';
import { buildSeasonRecord, recordFilename } from './game/record.js';
import { showExport, keepLastRecord, lastRecord } from './ui/export.js';
import { logLine } from './game/state.js';
import { randomCompType, COMP_NAMES, runComp } from './game/comps.js';
import {
  npcChat, diaryChat, npcSpeech, jurorQuestion, opponentJuryAnswer, jurorVote, npcOpener,
  groupChat, postGameAnalysis,
} from './ai/dialogue.js';
import { onAiStatusChange, getAiStatus, setAiStatus } from './ai/status.js';
import { stripStamp } from './ai/prompts.js';
import {
  el, renderHud, resetHud, showToast, clearToast, openChatPanel, closeChatPanel,
  cinematic, cinematicWait, pickHouseguests, cinematicTextInput, confetti, titleScreen,
  openLiveGroupPanel, houseIntelPanel, lowerThird,
} from './ui/ui.js';
import { maybeCoach, tipsEnabled, setTipsEnabled, onlineSeen, saveOnlineSeen } from './ui/coach.js';
import { setMood, sting, setMusicEnabled, isMusicEnabled, stopMusic } from './audio/music.js';
import { speak, stopSpeaking, isVoiceOn, setVoiceOn, voiceSupported } from './audio/voice.js';
import { buildSeasonStats, archiveSeason, loadArchivedSeason, showStatsPage } from './ui/stats.js';

// ---------- Status chip: AI state + build stamp ----------
// One chip in the top-right corner rather than two specks in opposite ones:
// a colour-coded dot plus the build stamp. Vite replaces the version/stamp at
// config-evaluation time (see vite.config.js), so a stale stamp means the page
// came from cache rather than from the code on disk. Lives outside #hud so the
// frequent HUD rebuilds never wipe it.
const AI_STATUS_TEXT = {
  ai: 'Claude is answering',
  grounded: 'Claude answered, but the reply did not match the game record — the built-in writer wrote this line',
  offline: 'Offline — built-in dialogue engine',
  unknown: 'Waiting for the first AI reply…',
};
const versionMark = document.getElementById('version-mark');
const aiDot = document.createElement('span');
aiDot.id = 'ai-status-dot';
if (versionMark) {
  versionMark.textContent = '';
  versionMark.append(aiDot, document.createTextNode(`v${__APP_VERSION__} · ${__BUILD_STAMP__}`));
}
function paintAiStatus(status) {
  aiDot.className = `dot-${status}`;
  if (versionMark) {
    versionMark.title = `${AI_STATUS_TEXT[status]} · BB Jury House v${__APP_VERSION__}, built ${__BUILD_STAMP__}`;
  }
}
paintAiStatus(getAiStatus());
onAiStatusChange(paintAiStatus);

// ---------- Room code badge (online only) ----------
// A quiet top-right reminder of the code to rejoin with, in case the tab/app
// closes mid-season. Lives outside #hud so per-turn HUD rebuilds don't wipe it.
const roomCodeBadge = document.createElement('div');
roomCodeBadge.id = 'room-code-badge';
document.body.append(roomCodeBadge);
function showRoomCodeBadge(code) {
  roomCodeBadge.innerHTML = `Room <b>${code}</b>`;
  roomCodeBadge.style.display = 'block';
}

// ---------- Boot ----------

const canvas = document.getElementById('scene');
const overlayRoot = document.getElementById('overlay-root');
const { scene, camera, resize, updateFx, render: renderFrame, postfx } = createScene(canvas);
const world = new WorldController(scene, camera, canvas);
const broadcast = createBroadcast({ world, canvas });

let g = null; // game state
let busy = false; // an overlay/ceremony is running
let approachTimer = null;
let animationStarted = false;

function startAnimation() {
  if (animationStarted) return;
  animationStarted = true;
  animate();
}

function showTitle() {
  titleScreen({
    hasSave: !!loadGame(),
    archivedStats: loadArchivedSeason(),
    onShowStats: () => showStatsPage(loadArchivedSeason()),
    onNew: (name) => {
      clearSave();
      g = newGame(name, { shuffle: true });
      startWorld();
      weekIntro();
    },
    onContinue: () => {
      g = loadGame();
      startWorld();
      refresh();
      setMoodForPhase();
    },
    onOnline: () => openMultiplayer(),
    exportLabel: loadGame() ? 'Export saved season' : lastRecord() ? 'Export last season' : null,
    onExport: () => {
      const saved = loadGame();
      if (saved) return showExport(buildSeasonRecord(saved, { version: __APP_VERSION__ }), recordFilename(saved), 'the saved season');
      const last = lastRecord();
      if (last) showExport(last.text, last.filename, 'your last finished season');
    },
  });
}
showTitle();

// ---------- Multiplayer ----------
let room = null;
let onlineGame = null; // authoritative game snapshot from the server
let onlineMode = false;

// Which engine houseguest id does THIS player control?
function myEngineId() {
  if (onlineGame?.myEngineId) return onlineGame.myEngineId;
  const hs = onlineGame?.humanSeats || {};
  for (const [engineId, pid] of Object.entries(hs)) {
    if (pid === room?.playerId) return engineId;
  }
  return null;
}

// Phase 2 Step 1: enter the shared house rendered from the server's game state.
// The season loop (comps, ceremonies, chat) is wired in later steps.
let onlineSeasonStarted = false;
function startOnlineSeason(game) {
  if (onlineSeasonStarted) { onlineGame = game; return; } // one-time world bootstrap only
  onlineSeasonStarted = true;
  onlineGame = game;
  onlineMode = true;
  if (room?.code) showRoomCodeBadge(room.code);
  const meId = myEngineId();
  const active = game.houseguests.filter((h) => !game.evicted.includes(h.id));

  // Build the world from the server roster. No seat (meId is null) means
  // this connection is a spectator: everyone renders as an NPC, no avatar of
  // our own, and the camera auto-orbits (see WorldController.update()).
  const me = meId ? active.find((h) => h.id === meId) : null;
  if (me) {
    const player = createCharacter(me);
    scene.add(player);
    world.setPlayer(player);
  }
  const rooms = ['living', 'kitchen', 'bedroom', 'backyard'];
  let i = 0;
  for (const hg of active) {
    if (me && hg.id === me.id) continue;
    world.addNpc(createCharacter(hg), rooms[i++ % rooms.length]);
  }
  world.onNpcClick = me ? (id) => openOnlineChat(id) : () => {};
  startAnimation();
  renderOnlineHud();
  // Drive the interactive season from server turn broadcasts.
  room.onGame = (g) => handleOnlineTurn(g);
  // Incoming message from another human houseguest.
  room.onChatMsg = (from, fromName, text) => {
    if (openChatTargetId === from && openChatPanelRef) {
      openChatPanelRef.addTheirMsg(text);
      return;
    }
    showToast(`💬 <b>${fromName}</b>: "${text.slice(0, 80)}"`, [
      { label: 'Reply', style: 'gold', onClick: () => openOnlineChat(from) },
      { label: 'Later', style: '', onClick: () => {} },
    ]);
  };
  wireOnlineSocialHandlers();
  wireReconnectHandling();
  scheduleHuddles();
  try { setMusicEnabled(localStorage.getItem(ONLINE_MUSIC_KEY) !== '0'); } catch { /* keep the default: on */ }
  room.onHuddleIntel = (text) => {
    sting('chime');
    showToast(`<b>Overheard.</b> ${escHtml(text)}`, [
      { label: 'House Read', style: 'gold', onClick: () => openHouseReadOnline('intel') },
      { label: 'OK', style: '', onClick: () => {} },
    ]);
  };
  // The other person opened or closed their side of a conversation with us.
  // Without this, leaving was silent: their panel stayed open on the other
  // screen with nothing to say nobody was there any more.
  room.onChatPresence = (from, fromName, open) => {
    if (openChatTargetId !== from || !openChatPanelRef) return;
    openChatPanelRef.addSystemMsg(open
      ? `${fromName} is in the conversation.`
      : `${fromName} left the conversation. You can still leave them a message.`);
  };
  room.onNpcPos = (msg) => receiveNpcBatch(msg);
  room.onNpcHold = (id, on) => world.holdNpc(id, on);
  // A houseguest is on their way to a player. Every screen is told, because
  // whichever client is simulating the house has to do the walking.
  room.onNpcSummon = (id, to, on) => {
    if (!on) world.releaseNpc(id);
    else if (to === myEngineId()) world.summonNpc(id);
    else world.summonNpcTo(id, to);
  };
  room.onNpcLead = (id, x, z) => world.leadNpc(id, x + 1.1, z);
  room.onApproach = (msg) => offerOnlineApproach(msg);
  clearInterval(onlineApproachTimer);
  onlineApproachTimer = setInterval(() => {
    if (!room || !onlineGame || isSpectator() || onlineGame.turn?.kind !== 'social') return;
    if (onlineOverlay || compRunning || onlineApproach || privateWalk || document.getElementById('chat-panel')) return;
    room.send('approachRequest');
  }, 14000);
  room.onHuddleSpotted = (msg) => {
    sting('knock');
    showToast(`<b>${escHtml(msg.aName)}</b> and <b>${escHtml(msg.bName)}</b> go quiet the second they see you. They noticed.`);
  };
  // Live position updates from other connected humans.
  room.onPos = (id, x, z, rotY) => world.setNetTarget(id, x, z, rotY);
  // The server reports whether each reply was actually AI-generated or the
  // offline fallback — feeds the same tiny indicator single-player uses.
  room.onAiStatus = (usedAi) => setAiStatus(usedAi);
  room.onTakeoverNotice = (text) => showToast(escHtml(text));
  // Someone wants a houseguest whose player is offline. Usually it is that
  // same person on another browser; a seated player has to say so.
  room.onTakeoverRequest = (msg) => {
    sting('knock');
    showToast(`<b>${escHtml(msg.byName)}</b> wants to take over <b>${escHtml(msg.seatName)}</b>, whose player is offline. Allow it?`, [
      { label: 'Allow', style: 'gold', onClick: () => room.send('takeoverResponse', { reqId: msg.reqId, allow: true }) },
      { label: 'Decline', style: '', onClick: () => room.send('takeoverResponse', { reqId: msg.reqId, allow: false }) },
    ]);
  };
  if (room.lostIdentity) {
    room.lostIdentity = false;
    showToast('This browser no longer had its saved login for this room, so you came in as a new arrival. Use <b>Take Over</b> to ask for your houseguest back.');
  }
  handleOnlineTurn(game);
}

// Online 1-on-1 conversation with a houseguest (AI via server Claude/engine,
// or another human via relay). Tracked so an incoming message from the same
// person can be appended live instead of only surfacing as a toast.
let openChatTargetId = null;
let openChatPanelRef = null;

function openHouseReadOnline(tab = 'people') {
  if (onlineOverlay || compRunning || !onlineGame?.houseRead) return;
  closeChatPanel();
  showHouseRead(onlineGame.houseRead, tab);
}

// Online: the houseguests within earshot that the AI is playing. A person
// standing nearby does not receive the text, so they cannot overhear it.
function aiListeners(targetId) {
  return world.nearbyListeners(targetId, 6).filter((l) => !(onlineGame.humanSeats?.[l.id] && !seatOffline(onlineGame, l.id)));
}

// A houseguest came looking for this player (the server picked who and why).
let onlineApproach = null;
let onlineApproachTimer = null;
function endOnlineApproach(answer) {
  const ap = onlineApproach;
  if (!ap) return;
  clearTimeout(ap.timer);
  onlineApproach = null;
  if (answer === false) room.send('approachAnswer', { id: ap.id, accept: false });
}
function offerOnlineApproach(msg) {
  if (!onlineGame || onlineOverlay || compRunning || document.getElementById('chat-panel') || onlineGame.turn?.kind !== 'social') {
    room.send('approachAnswer', { id: msg.id, accept: false });
    return;
  }
  endOnlineApproach(false);
  const name = onlineGame.houseguests.find((h) => h.id === msg.npcId)?.name || 'Someone';
  const why = APPROACH_REASON_TEXT[msg.reason] || 'wants to talk';
  const ap = onlineApproach = { id: msg.id, npcId: msg.npcId };
  sting('knock');
  // If the player never responds, they give up rather than trailing them.
  ap.timer = setTimeout(() => { if (onlineApproach === ap) { endOnlineApproach(false); clearToast(); } }, 22000);
  showToast(`<b>${name}</b> ${why}...`, [
    { label: 'Talk', style: 'gold', onClick: () => {
      if (onlineApproach !== ap) return;
      endOnlineApproach();
      openOnlineChat(ap.npcId, { opener: `${name} came to find you. ${name} ${why}.`, firstLine: room.acceptApproach(ap.id, ap.npcId) });
    } },
    { label: 'Not now', style: '', onClick: () => { if (onlineApproach === ap) endOnlineApproach(false); } },
  ]);
}

// Walk somewhere quiet with an AI houseguest, then pick the conversation back up.
function takeItPrivateOnline(id) {
  if (privateWalk || onlineOverlay || compRunning) return;
  const spot = world.findQuietSpot(id);
  const witnesses = aiListeners(id);
  closeChatPanel(); // releases the hold and the close-up
  if (!spot || !world.goPrivate(id, spot.x, spot.z)) {
    openOnlineChat(id, { opener: 'There is nowhere quieter to go right now.' });
    return;
  }
  room.send('goPrivate', { targetId: id, x: spot.x, z: spot.z, witnesses: witnesses.map((w) => w.id) });
  const started = performance.now();
  const turn = onlineGame.turn;
  const nameOn = (x) => onlineGame.houseguests.find((h) => h.id === x)?.name || x;
  privateWalk = setInterval(() => {
    const timedOut = performance.now() - started > 16000;
    const interrupted = onlineGame.turn?.kind !== 'social' || onlineGame.turn?.next !== turn?.next || !!onlineOverlay || !world.npcs.has(id);
    if (!interrupted && !timedOut && !world.privateDone(id)) return;
    clearInterval(privateWalk);
    privateWalk = null;
    world.endPrivateWalk(id, false);
    if (interrupted) return;
    const label = ROOMS[spot.room]?.label || 'a quieter spot';
    const seen = witnesses.length ? ` ${witnesses.map((w) => nameOn(w.id)).join(', ')} watched you go.` : '';
    openOnlineChat(id, { opener: `You and ${nameOn(id)} step away to the ${label}.${seen}` });
  }, 200);
}

async function openOnlineChat(targetId, { opener = null, firstLine = null } = {}) {
  if (onlineOverlay || compRunning) return; // don't interrupt a ceremony/comp
  // Talk only in a social window, and only while you are still in the house.
  if (onlineGame?.turn?.kind !== 'social' || iAmEvicted()) return;
  endOnlineApproach(false);
  const hg = onlineGame.houseguests.find((h) => h.id === targetId);
  if (!hg || onlineGame.evicted.includes(targetId)) return;
  // A person only counts as one while they are connected; while they are away
  // the AI plays their houseguest, in conversation as everywhere else.
  const isHuman = !!(onlineGame.humanSeats && onlineGame.humanSeats[targetId]) && !seatOffline(onlineGame, targetId);
  if (world.inHuddle(targetId)) world.endHuddle(); // you walked up and broke it off (for you)
  // An AI houseguest stops for the conversation on every screen, not just this one.
  if (!isHuman) { world.holdNpc(targetId, true); room.send('npcHold', { id: targetId, on: true }); }
  else room.send('chatPresence', { targetId, open: true });
  world.freezeNpc(targetId, true);
  world.focusOn(targetId);
  // Human-human chat has real shared history server-side (unlike an AI
  // conversation, it can span multiple separate sessions on both ends) —
  // fetch it so the panel doesn't open blank every time.
  // A houseguest who came over speaks first: wait for that line so it is in
  // the history fetched below.
  if (firstLine) await firstLine;
  let thread = [];
  {
    const myId = myEngineId();
    const entries = await room.getChatThread(targetId);
    thread = entries.map((e) => ({ who: e.from === myId ? 'you' : 'them', text: stripStamp(e.text) }));
  }
  const earshotNow = isHuman ? [] : aiListeners(targetId);
  const prompts = isHuman ? null : chatPrompts(targetId, onlinePromptView(onlineGame));
  // Only offered when it would change something: somebody can hear you.
  if (prompts && earshotNow.length) prompts.unshift({ label: 'Go somewhere private', action: () => takeItPrivateOnline(targetId) });
  const panel = openChatPanel({
    title: hg.name,
    subtitle: `${hg.job}${isHuman ? ' · 🧑 human' : seatOffline(onlineGame, targetId) ? ' · 🤖 AI (player away)' : ' · 🤖 AI'}${onlineGame.hoh === targetId ? ' · HoH 👑' : ''}${onlineGame.nominees?.includes(targetId) ? ' · Nominated 🎯' : ''}`,
    color: hg.color,
    voice: { key: targetId, gender: hg.gender },
    thread,
    // A person does not need to be handed a line; a houseguest played by the
    // AI gets the same openers as single-player.
    prompts,
    onSend: async (text) => {
      // Who is in earshot BEFORE the exchange; the server rolls who caught it.
      const listeners = isHuman ? [] : aiListeners(targetId).map((l) => [l.id, +l.dist.toFixed(2)]);
      const { text: reply, note, overheard } = await room.sendChat(targetId, text, listeners);
      if (note) panel.addSystemMsg(note);
      for (const n of overheard || []) panel.addSystemMsg(`👂 ${n} was close enough to catch that.`);
      return reply;
    },
    onClose: () => {
      world.freezeNpc(targetId, false);
      world.clearFocus();
      if (!isHuman) { world.holdNpc(targetId, false); room.send('npcHold', { id: targetId, on: false }); }
      else room.send('chatPresence', { targetId, open: false });
      if (openChatTargetId === targetId) { openChatTargetId = null; openChatPanelRef = null; }
    },
  });
  openChatTargetId = targetId;
  openChatPanelRef = panel;
  const nameOn = (x) => onlineGame.houseguests.find((h) => h.id === x)?.name || x;
  if (opener) panel.addSystemMsg(opener);
  if (earshotNow.length) {
    panel.addSystemMsg(`👂 Not private — ${earshotNow.map((l) => nameOn(l.id)).join(', ')} ${earshotNow.length > 1 ? 'are' : 'is'} within earshot. Use "Go somewhere private" for a real secret.`);
  } else if (opener && /step away/.test(opener)) {
    panel.addSystemMsg('Nobody is within earshot.');
  }
}

// Online export: the server builds this player's record and hands it back.
async function exportOnline() {
  const rec = await room.requestExport();
  if (!rec?.text) {
    const why = rec?.error || 'The room did not send your record. Check your connection and try again.';
    showToast(why, [{ label: 'OK', style: '', onClick: () => {} }]);
    return;
  }
  // Kept on this device, so it can still be exported from the title screen
  // after the room closes (the host can end it for everyone).
  if (rec.full) keepLastRecord(rec.text, rec.filename);
  showExport(rec.text, rec.filename, rec.full ? 'this season' : 'this season so far, as you know it');
}

// At the finale every player's record is fetched and kept on their own
// device straight away, so anyone who had not tapped Export before the host
// ended the session can still export it from the title screen.
let keptFinaleRecord = null;
function keepFinaleRecord(t) {
  const key = (room?.code || '') + ':' + (t?.id || t?.winner || '');
  if (keptFinaleRecord === key) return;
  keptFinaleRecord = key;
  room.requestExport().then((rec) => { if (rec?.text && rec.full) keepLastRecord(rec.text, rec.filename); });
}

// ---- Online social tools (group chat, house meeting, alliances, diary) ----

let activeGroupId = null;
let groupPanel = null;

function wireOnlineSocialHandlers() {
  room.onGroupStart = (payload) => {
    activeGroupId = payload.groupId;
    const others = payload.members.filter((m) => m !== myEngineId());
    groupPanel = openLiveGroupPanel({
      title: payload.isHouseMeeting ? '📢 House Meeting' : `Group: ${payload.memberNames.filter((n, i) => payload.members[i] !== myEngineId()).join(', ')}`,
      subtitle: payload.isHouseMeeting ? 'Everyone. Everything on the record.' : 'All hear everything · /whisper <name> ... for a private aside',
      color: payload.isHouseMeeting ? 0xf5c542 : 0x7c5cff,
      onSend: (text) => room.sendGroupMsg(activeGroupId, text),
      // Closing the panel is stepping out; if you called it, it ends for all.
      onClose: () => { if (activeGroupId) room.leaveGroup(activeGroupId); activeGroupId = null; groupPanel = null; },
    });
    if (payload.founder !== myEngineId()) {
      groupPanel.addSystemMsg(payload.isHouseMeeting ? `${payload.founderName} calls a house meeting.` : `${payload.founderName} pulls you and ${others.length > 1 ? 'others' : 'someone else'} aside.`);
    }
  };
  room.onGroupEnd = (groupId) => {
    if (groupId !== activeGroupId) return;
    activeGroupId = null; // over on the server: closing the panel is not a leave
    setTimeout(() => { if (!activeGroupId) closeChatPanel(); }, 1800); // long enough to read why
  };
  room.onGroupMsg = (groupId, id, name, text) => {
    if (groupId !== activeGroupId || !groupPanel) return;
    groupPanel.addLine(name, text, id === myEngineId());
  };
  room.onGroupSystem = (groupId, text) => {
    if ((groupId && groupId !== activeGroupId) || !groupPanel) return;
    groupPanel.addSystemMsg(text);
  };
  room.onGroupWhisper = (from, fromName, text) => {
    showToast(`🤫 <b>${fromName}</b> whispers: "${text.slice(0, 100)}"`);
  };
  room.onAllianceResult = (msg) => {
    // A human invitee's response can land seconds to a minute after the
    // founder sent the invites (whatever they're doing by then) — this must
    // be non-blocking, never a cinematic, or it collides with/gets stuck
    // behind whatever overlay is already up (the same onlineOverlay-gating
    // bug class fixed earlier for Take Over).
    const bits = [];
    if (msg.accepted.length) {
      bits.push(`✅ In: <b>${msg.accepted.map((a) => a.name).join(', ')}</b>`);
      if (msg.alliance) bits.push(msg.alliance.existed ? 'already had this exact group' : `<b>"${msg.alliance.name}"</b> is official`);
    }
    for (const d of msg.declined) bits.push(`❌ <b>${d.name}</b> passed`);
    showToast(`🤝 ${bits.length ? bits.join(' · ') : 'Nobody committed to the alliance.'}`);
  };
  room.onAllianceInvite = (msg) => {
    showToast(`🤝 <b>${msg.fromName}</b> wants you in "${msg.name}"${msg.memberNames.length ? ` with ${msg.memberNames.join(', ')}` : ''}.`, [
      { label: 'Accept', style: 'gold', onClick: () => room.respondAllianceInvite(msg.inviteId, true) },
      { label: 'Decline', style: '', onClick: () => room.respondAllianceInvite(msg.inviteId, false) },
    ]);
  };
  room.onAllianceInviteSent = (msg) => {
    showToast(`🤝 Invite sent to <b>${msg.invitedNames.join(', ')}</b> for "${msg.name}" — waiting to hear back…`);
  };
  room.onAllianceLeft = (msg) => {
    cinematicWait({
      kicker: 'Alliance Dissolved', title: `You left "${msg.name}".`,
      bodyHtml: `<p class="muted">${msg.collapsed ? 'With you gone, the alliance collapsed entirely.' : `${msg.others.join(', ')} will remember this.`}</p>`,
      continueLabel: 'OK',
    });
  };
}

function groupChatFlowOnline(presetIds = null) {
  if (onlineOverlay || compRunning || activeGroupId) return;
  const myEngine = myEngineId();
  if (presetIds) {
    if (presetIds.length < 1) return;
    room.startGroup(presetIds, true);
    return;
  }
  pickHouseguests(onlineRenderGame(onlineGame), {
    kicker: 'Group Conversation', title: 'Pull some people aside',
    bodyHtml: `<p class="muted">Everything said here is heard — and remembered — by everyone present.</p>`,
    ids: onlineActiveIds(onlineGame).filter((id) => id !== myEngine),
    count: { min: 2, max: 4 }, confirmLabel: 'Gather Them', cancelable: true,
  }).then((picked) => { if (picked && picked.length >= 2) room.startGroup(picked, false); });
}

function formAllianceFlowOnline() {
  if (onlineOverlay || compRunning) return;
  const myEngine = myEngineId();
  pickHouseguests(onlineRenderGame(onlineGame), {
    kicker: 'Form an Alliance', title: 'Who do you want in?',
    bodyHtml: `<p class="muted">Each invitee decides for themselves.</p>`,
    ids: onlineActiveIds(onlineGame).filter((id) => id !== myEngine),
    count: { min: 1, max: 3 }, confirmLabel: 'Send the Invites', cancelable: true,
  }).then(async (picked) => {
    if (!picked || !picked.length) return;
    const name = await cinematicTextInput({
      kicker: 'Form an Alliance', title: 'Name it', quote: 'Every real alliance has a name.',
      placeholder: 'e.g. The Blindside Brigade', submitLabel: 'Lock It In',
    });
    room.formAlliance(picked, name);
  });
}

function leaveAllianceFlowOnline(allianceId) {
  if (onlineOverlay || compRunning) return;
  const c = cinematic({ kicker: 'Leave Alliance', title: 'Walk out?', bodyHtml: `<p class="muted">Quitting is a soft betrayal — they'll lose trust and hold a grudge.</p>` });
  c.setActions([
    { label: 'Walk Away', style: 'danger', onClick: () => { c.close(); room.leaveAllianceOnline(allianceId); } },
    { label: 'Stay', style: 'primary', onClick: () => c.close() },
  ]);
}

// ---- Reconnection UX ----------------------------------------------------
// Only an UNEXPECTED close (network drop) triggers this — an intentional
// Leave/disconnect (winner screen, "Leave Room") skips reconnecting.

let reconnectOverlay = null;
let reconnectAttempts = 0;

function wireReconnectHandling() {
  room.onClose = (wasUnexpected) => {
    if (wasUnexpected) showReconnecting();
  };
  room.onOpen = () => {
    if (reconnectOverlay) { reconnectOverlay.close(); reconnectOverlay = null; }
    reconnectAttempts = 0;
  };
}

function showReconnecting() {
  if (reconnectOverlay) return;
  reconnectOverlay = cinematic({
    kicker: 'Connection Lost', title: 'Reconnecting…',
    bodyHtml: `<p class="muted">The AI is covering your seat while you're disconnected. Trying to get you back in...</p>`,
  });
  reconnectOverlay.setActions([{ label: '🚪 Give Up & Leave', style: '', onClick: () => location.reload() }]);
  attemptReconnect();
}

function attemptReconnect() {
  reconnectAttempts++;
  try { room.reconnect(); } catch {}
  setTimeout(() => {
    if (!reconnectOverlay) return; // already reconnected
    if (room.socket && room.socket.readyState === 1) return; // open — onOpen will clear it
    if (reconnectAttempts < 30) attemptReconnect();
    else if (reconnectOverlay) {
      reconnectOverlay.setActions([{ label: 'Back to Title', style: 'gold', onClick: () => location.reload() }]);
    }
  }, 3000);
}

function openDiaryOnline() {
  if (onlineOverlay || compRunning) return;
  openChatPanel({
    title: 'Diary Room', subtitle: 'Private. Nothing said here leaves this room.',
    color: 0xb04a4a, isDiary: true, thread: [],
    onSend: async (text) => room.sendDiary(text),
  });
}

// A spectator (joined after the season started) can take over any still-active
// houseguest nobody has claimed — AI covered them until now.
// Houseguests this player could step into: anyone the AI is playing, plus
// anyone whose player is offline (asking for those needs another player's OK
// — see handleClaimLiveSeat on the server). The offline ones used to be left
// out entirely, so a player who lost their login could not even ask.
function seatOffline(game, id) {
  const seats = room?.lastState?.seats || {};
  return !!(game.humanSeats && game.humanSeats[id]) && !seats[id === PLAYER_ID ? 'newcomer' : id]?.connected;
}
function takeoverCandidates(game, offlineOnly = false) {
  const me = myEngineId();
  return onlineActiveIds(game).filter((id) => id !== me &&
    (seatOffline(game, id) || (!offlineOnly && !(game.humanSeats && game.humanSeats[id]))));
}

function takeOverFlowOnline(eligibleIds) {
  // Unlike the other online flows, spectators have no turn-critical overlay
  // of their own to protect — comps/results/ceremonies are all happening to
  // OTHER people. Gating this the same way silently no-op'd the button
  // almost any time a result screen was up, which is most of the time.
  // Must go through closeOnlineOverlay() (not a raw DOM clear) — it also
  // resets the onlineOverlay variable itself, or every other online flow
  // (chat, Diary Room, Group Talk...) stays silently blocked for the rest
  // of the session, since they all gate on that same now-stale reference.
  closeOnlineOverlay();
  pickHouseguests(onlineRenderGame(onlineGame), {
    kicker: 'Take Over', title: 'Choose a houseguest to play as',
    bodyHtml: `<p class="muted">You take over from the AI. A houseguest marked offline belongs to a player who dropped out — if that was you, pick them and another player will be asked to confirm.</p>`,
    ids: eligibleIds, count: 1, confirmLabel: 'Take Over', cancelable: true,
    meta: (id) => (seatOffline(onlineGame, id) ? 'Player offline — needs approval' : (onlineGame.houseguests.find((h) => h.id === id)?.job || '')),
  }).then(async (picked) => {
    if (!picked || !picked.length) return;
    const id = picked[0];
    const currentName = onlineGame.houseguests.find((h) => h.id === id)?.name || '';
    const typed = await cinematicTextInput({
      kicker: 'Take Over', title: 'Name your houseguest (or leave blank to keep it as-is)',
      placeholder: currentName, submitLabel: 'Confirm',
    });
    const name = typed === '(no answer)' ? currentName : typed;
    room.claimLiveSeat(id === PLAYER_ID ? 'newcomer' : id, name);
    // Claiming a seat mid-gate (week_ready/intro) doesn't change the turn
    // itself, so the next game broadcast would otherwise look identical to
    // handleOnlineTurn's dedup check and never re-render — leaving the
    // world wide open (chat, roaming) even though HOH still hasn't been
    // decided. Force the next broadcast through so the blocking splash
    // reappears for this now-non-spectator player, minus the Take Over
    // option they just used.
    lastTurnSig = null;
  });
}

// Once a spectator's claim goes through, myEngineId() resolves for the first
// time — swap the free-orbit spectator camera for a real controllable avatar.
function maybeUpgradeSpectator(game) {
  if (!onlineMode || world.player) return; // already have an avatar
  const meId = myEngineId();
  if (!meId) return; // still a spectator
  const hg = game.houseguests.find((h) => h.id === meId);
  if (!hg) return;
  if (world.npcs.has(meId)) world.removeNpc(meId); // was AI-driven as an NPC until now
  const player = createCharacter(hg);
  scene.add(player);
  world.setPlayer(player);
  world.onNpcClick = (id) => openOnlineChat(id);
  showToast(`🎮 You're now playing ${hg.name}!`);
}

// ---- Online turn renderer -------------------------------------------------
// Reacts to the server's authoritative `game.turn`, showing the right UI for
// THIS player (act if it's your move; watch otherwise) and sending actions.

let onlineOverlay = null;
let lastTurnSig = null;
let compRunning = false;

function closeOnlineOverlay() {
  if (onlineOverlay) { onlineOverlay.close(); onlineOverlay = null; }
  // Also clear any stale picker/cinematic modals (e.g. if the turn advanced
  // underneath us via a timer or host skip). Comps use .comp-box, not .cinematic.
  if (!compRunning) document.querySelectorAll('.cinematic').forEach((e) => e.remove());
}

function iAmHost() {
  return onlineGame && room && room.isHost && room.isHost();
}

let turnTimerInterval = null;
function updateTurnTimer(deadline) {
  if (turnTimerInterval) { clearInterval(turnTimerInterval); turnTimerInterval = null; }
  if (!deadline) return;
  const tick = () => {
    const timerEl = document.getElementById('online-timer');
    if (!timerEl) { clearInterval(turnTimerInterval); turnTimerInterval = null; return; }
    const remain = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    const mm = Math.floor(remain / 60), ss = remain % 60;
    timerEl.textContent = `⏱ ${mm}:${String(ss).padStart(2, '0')}`;
    timerEl.classList.toggle('urgent', remain <= 30);
    if (remain <= 0) { clearInterval(turnTimerInterval); turnTimerInterval = null; }
  };
  tick();
  turnTimerInterval = setInterval(tick, 1000);
}

// ---- AI houseguest positions ------------------------------------------------
// Each client used to walk the AI houseguests by itself, so no two screens
// agreed on where anyone was. Now exactly one client — the "driver" — runs
// that simulation and broadcasts it a few times a second; everyone else
// plays it back. The driver is the connected human with the lowest seat id:
// every client can work that out from the same roster, so there is no
// election, and if the driver leaves the next one takes over within a tick.
// If the batches stop (driver gone, or a room server too old to relay them),
// a follower's houseguests fall back to walking locally after 2.5 s.
function seatOfEngine(id) { return id === PLAYER_ID ? 'newcomer' : id; }
function drivingClient() {
  const me = myEngineId();
  if (!me || !onlineGame) return false;
  const seats = room?.lastState?.seats || {};
  const live = Object.keys(onlineGame.humanSeats || {}).filter((id) => seats[seatOfEngine(id)]?.connected).sort();
  return !live.length || live[0] === me;
}
let npcBatchSentAt = 0;
let npcBatchSeenAt = 0;
function sendNpcBatch(now) {
  if (now - npcBatchSentAt < 200 || !drivingClient()) return;
  npcBatchSentAt = now;
  const list = [];
  for (const [id, char] of world.npcs) {
    if (world.npcState.get(id)?.human) continue;
    list.push([id, +char.position.x.toFixed(2), +char.position.z.toFixed(2), +char.rotation.y.toFixed(2)]);
  }
  const h = world.huddle && !world.huddle.remote
    ? { a: world.huddle.a, b: world.huddle.b, x: +world.huddle.x.toFixed(2), z: +world.huddle.z.toFixed(2), ready: !!world.huddle.ready }
    : null;
  room.send('npcPos', { list, h });
}
function receiveNpcBatch(msg) {
  if (drivingClient()) return; // two drivers for a moment during a hand-over: trust our own
  npcBatchSeenAt = performance.now();
  for (const [id, x, z, rotY] of msg.list || []) world.setNetTarget(id, x, z, rotY);
  const sh = onlineGame?.turn?.kind === 'social' ? onlineGame.huddle : null;
  const h = msg.h;
  if (h && sh && sh.a === h.a && sh.b === h.b && sh.id !== spentHuddleId && !isSpectator()) {
    world.setRemoteHuddle(h);
    onlineHuddleId = sh.id;
  } else if (world.huddle?.remote) {
    world.endHuddle();
  }
}
const followingDriver = () => !drivingClient() && performance.now() - npcBatchSeenAt < 3000;

// Seat connection changes arrive on the lobby-state channel, not with a game
// snapshot, so this is also called from the periodic online tick.
function refreshHumans(game) {
  const seats = room?.lastState?.seats || {};
  world.setHumans(new Set(Object.keys(game?.humanSeats || {}).filter((id) => seats[id === PLAYER_ID ? 'newcomer' : id]?.connected)));
}

function syncOnlineWorld(game) {
  // Remove evicted houseguests from the 3D house.
  for (const id of game.evicted) {
    if (world.npcs.has(id)) world.removeNpc(id);
  }
  // Seats with a connected person in them are moved only by that person.
  refreshHumans(game);
  // Renames (Take Over, a late claim) need no repaint: nameplates read names
  // from the game state every frame (ui/broadcast.js).
  // HUD: week / phase / who's HoH & nominated.
  const meId = myEngineId();
  const me = game.houseguests.find((h) => h.id === meId);
  const h = resetHud();
  const top = el('div', 'hud-top');
  top.append(el('div', 'week', `<span class="live-dot"></span> Week ${String(game.week).padStart(2, '0')} · Online`));
  top.append(el('div', 'phase', phaseLabelOnline(game)));
  if (game.turn?.turnDeadline) {
    const timerEl = el('div', 'hud-timer', '');
    timerEl.id = 'online-timer';
    top.append(timerEl);
  }
  updateTurnTimer(game.turn?.turnDeadline || null);
  const bits = [];
  if (game.hoh) bits.push(`HoH: ${nm(game, game.hoh)}`);
  if (game.vetoHolder) bits.push(`Veto: ${nm(game, game.vetoHolder)}`);
  top.append(el('div', 'sub', `You are ${me ? me.name : '—'}${bits.length ? ' · ' + bits.join(' · ') : ''}`));
  h.append(top);
  // Same lower third as single-player (ui.js): house intel, with the live
  // phase strap stacked above it during social windows (renderOnlineTurn).
  const lower = lowerThird();
  const st = houseIntelPanel();
  if (game.nominees && game.nominees.length) {
    st.append(el('div', 'hud-line', `<span class="nom">On the block:</span> ${game.nominees.map((n) => nm(game, n)).join(' & ')}`));
  }
  if (game.jury && game.jury.length) {
    st.append(el('div', 'hud-line', `<b>Jury (${game.jury.length}):</b> ${game.jury.map((j) => nm(game, j)).join(', ')}`));
  }
  for (const a of (game.myAlliances || [])) {
    const line = el('div', 'hud-line', `<b>${a.name}:</b> ${a.memberNames.join(', ')} <span class="leave-al" title="Leave this alliance">✕</span>`);
    const x = line.querySelector('.leave-al');
    if (x) x.onclick = () => leaveAllianceFlowOnline(a.id);
    st.append(line);
  }
  for (const p of (game.myPromises || [])) {
    st.append(el('div', 'hud-line', `<span class="muted">${p.direction === 'made' ? `You promised ${p.withName}` : `${p.withName} promised you`}: "${p.text}"</span>`));
  }
  if (st.childNodes.length === 1) st.append(el('div', 'hud-line', 'No alliances yet. Start a conversation.'));
  lower.append(st);
  const strap = onlineSocialStrap(game);
  if (strap) lower.prepend(strap);
  h.append(lower);

  // Leave Room (drop-in/out: AI covers your seat; rejoin with the same code).
  // Positioned by style.css alongside the single-player dock, bottom right.
  const btns = el('div', 'hud-buttons online-persistent-buttons');
  const socialMenu = el('details', 'dock-menu');
  socialMenu.append(el('summary', '', 'Social game'));
  const socialActions = el('div', 'dock-popover');
  socialMenu.append(socialActions);
  const roomMenu = el('details', 'dock-menu');
  roomMenu.append(el('summary', '', 'Room'));
  const roomActions = el('div', 'dock-popover');
  roomMenu.append(roomActions);
  if (isSpectator()) {
    const eligible = takeoverCandidates(game);
    if (eligible.length) {
      const to = el('button', 'bb gold', 'Take Over a Houseguest');
      to.onclick = () => takeOverFlowOnline(eligible);
      btns.append(to);
    } else {
      // Not .hud-hint: that class is the controls hint, hidden whenever the
      // lower third is up — which, online, is always.
      btns.append(el('div', 'dock-note', 'Spectating'));
    }
  } else if (meId) {
    if (game.houseRead) { // absent until the room server is on 0.5
      const hr = el('button', 'bb', 'House Read');
      hr.title = 'Where you stand with everyone, the vote count, and what you have overheard';
      hr.onclick = () => openHouseReadOnline();
      btns.append(hr);
    }
    const dr = el('button', 'bb', 'Diary Room');
    dr.onclick = () => openDiaryOnline();
    btns.append(dr);
    const xp = el('button', 'bb', 'Export season');
    xp.title = 'Save or share your record of this season: your conversations, the comps, events and promises';
    // Not blocked by a ceremony card: for anyone but the host those stay up
    // until the host moves on, so the button used to do nothing for friends.
    xp.onclick = () => { if (!compRunning) exportOnline(); };
    roomActions.append(xp);
    const tb = el('button', 'bb', `Tips: ${tipsEnabled() ? 'On' : 'Off'}`);
    tb.title = "Producer's notes during your first week.";
    tb.onclick = (e) => { e.stopPropagation(); setTipsEnabled(!tipsEnabled()); tb.textContent = `Tips: ${tipsEnabled() ? 'On' : 'Off'}`; };
    roomActions.append(tb);
    if (!iAmEvicted()) { // the jury is out of the house
      const ga = el('button', 'bb', 'Form Alliance');
      ga.onclick = () => formAllianceFlowOnline();
      socialActions.append(ga);
      const gc = el('button', 'bb', 'Group Talk');
      gc.onclick = () => groupChatFlowOnline();
      socialActions.append(gc);
      const hm = el('button', 'bb', 'House Meeting');
      hm.onclick = () => groupChatFlowOnline(onlineActiveIds(game).filter((id) => id !== meId));
      socialActions.append(hm);
      btns.append(socialMenu);
    }
  }
  const leave = el('button', 'bb', 'Leave Room');
  leave.onclick = () => {
    if (isSpectator()) { room.disconnect(); location.reload(); return; }
    // Leaving must work even mid-ceremony (that's the point of drop-in/out) —
    // clear any showing overlay first so this doesn't stack on top of it.
    document.querySelectorAll('.cinematic').forEach((e) => e.remove());
    const c = cinematic({
      kicker: 'Step Away?',
      title: 'Leave the room',
      bodyHtml: `<p class="muted">The AI plays your houseguest while you're gone. Rejoin with code <b>${room?.code || ''}</b> to take back over.</p>`,
    });
    c.setActions([
      { label: '🚪 Leave (AI covers me)', style: 'gold', onClick: () => { try { room.disconnect(); } catch {} location.reload(); } },
      { label: 'Stay', style: 'primary', onClick: () => c.close() },
    ]);
  };
  // Already seated, but an offline player's houseguest is free to ask for:
  // the way back for someone who rejoined as a new arrival.
  if (meId) {
    const offline = takeoverCandidates(game, true);
    if (offline.length) {
      const back = el('button', 'bb', 'Reclaim a houseguest');
      back.title = 'Switch to a houseguest whose player is offline. Another player confirms.';
      back.onclick = () => takeOverFlowOnline(offline);
      roomActions.append(back);
    }
  }
  const music = el('button', 'bb', isMusicEnabled() ? '🔊 Music' : '🔇 Music');
  music.onclick = (e) => {
    e.stopPropagation();
    const on = !isMusicEnabled();
    setMusicEnabled(on);
    try { localStorage.setItem(ONLINE_MUSIC_KEY, on ? '1' : '0'); } catch { /* private mode */ }
    music.textContent = on ? '🔊 Music' : '🔇 Music';
    if (on && onlineGame?.turn) onlineMood(onlineGame, onlineGame.turn);
  };
  roomActions.append(music);
  roomActions.append(leave);
  if (iAmHost()) {
    const end = el('button', 'bb danger', 'End Session');
    end.onclick = () => endSessionFlowOnline();
    roomActions.append(end);
  }
  btns.append(roomMenu);
  for (const menu of [socialMenu, roomMenu]) {
    menu.addEventListener('toggle', () => {
      if (menu.open) for (const other of [socialMenu, roomMenu]) if (other !== menu) other.open = false;
    });
    menu.addEventListener('click', (event) => { if (event.target.closest('button')) menu.open = false; });
  }
  h.append(btns);
}

// Host-only hard shutdown: ends the room for everyone, not just this seat.
function endSessionFlowOnline() {
  document.querySelectorAll('.cinematic').forEach((e) => e.remove());
  const c = cinematic({
    kicker: 'End Session',
    title: 'End this session for everyone?',
    bodyHtml: '<p class="muted">Nobody will be able to rejoin this room afterward — this closes it for the whole house, not just you.</p>',
  });
  c.setActions([
    { label: '🛑 End for Everyone', style: 'danger', onClick: () => { room.endSession(); c.close(); } },
    { label: 'Cancel', style: 'primary', onClick: () => c.close() },
  ]);
}

function isSpectator() {
  return !myEngineId();
}

// Evicted: on the jury, out of the house. They watch, and come back in at the
// finale to ask their question and vote.
function iAmEvicted() {
  const me = myEngineId();
  return !!(me && onlineGame?.evicted?.includes(me));
}
let juryNoticeShown = false;
function noteMyEviction(game) {
  if (juryNoticeShown || !iAmEvicted()) return;
  juryNoticeShown = true;
  closeChatPanel();
  showToast("You've been evicted and joined the jury. Watch the rest of the season from here: at the finale you'll ask the finalists a question and cast your vote.");
}

function phaseLabelOnline(game) {
  const k = game.turn?.kind;
  const map = {
    week_ready: 'New Week', intro: 'New Week', comp: game.turn?.comp === 'hoh' ? 'HoH Competition' : game.turn?.comp === 'veto' ? 'Veto Competition' : 'Final HoH',
    comp_result: 'Results', nominate: 'Nominations', noms_result: 'Nominations',
    veto_decision: 'Veto Ceremony', veto_result: 'Veto Ceremony', replacement: 'Replacement',
    vote: 'Live Eviction', eviction_result: 'Eviction', final3_intro: 'Final 3',
    final_cut: 'Final Eviction', final_cut_result: 'Final Eviction', winner: 'The Finale',
    jury_question: 'Jury Q&A', jury_answer: 'Jury Q&A', jury_answer_result: 'Jury Q&A',
    jury_vote: 'The Jury Votes', jury_vote_result: 'The Jury Votes',
  };
  return map[k] || 'The House';
}

function nm(game, id) {
  return game.houseguests.find((h) => h.id === id)?.name || id;
}

// Live roster for the week_ready gate — reuses the same seat/connection data
// the pre-season lobby shows, so the host can visually confirm who's
// actually connected before locking the field in for the HoH comp.
function roomRosterHtml(game) {
  const seats = room?.lastState?.seats || {};
  const rows = game.houseguests
    .filter((h) => !game.evicted.includes(h.id))
    .map((h) => {
      const seatId = h.id === PLAYER_ID ? 'newcomer' : h.id;
      const seat = seats[seatId];
      const isHuman = !!(game.humanSeats && game.humanSeats[h.id]);
      const connected = !!seat?.connected;
      const status = isHuman ? (connected ? '🧑 Connected' : '🧑 Disconnected') : '🤖 AI';
      return `<div class="wr-row${isHuman && !connected ? ' offline' : ''}">` +
        `<span class="dot" style="background:#${h.color.toString(16).padStart(6, '0')}"></span>` +
        `<span class="wr-name">${h.name}</span><span class="wr-status">${status}</span></div>`;
    })
    .join('');
  return `<div class="week-ready-roster">${rows}</div>`;
}

// The free-roam strap: what this window is, and the host's advance button.
// Built with the rest of the HUD on every snapshot. It used to be added only
// when the turn changed, so the next snapshot inside the same social window
// (a chat, an alliance) rebuilt #hud and took the host's button with it.
function onlineSocialStrap(game) {
  const t = game.turn;
  if (t?.kind !== 'social') return null;
  const bar = el('div', 'online-social-bar');
  bar.id = 'online-social-bar';
  bar.append(el('span', '', iAmEvicted() ? `<b>${t.label}</b> — you're on the jury, watching.` : `<b>${t.label}</b> — tap a houseguest to talk.`));
  if (iAmHost()) {
    const adv = el('button', 'bb gold sm', t.next === 'nominations' ? '▶ Nominations' : t.next === 'veto_comp' ? '▶ Veto Comp' : '▶ Live Eviction');
    adv.onclick = () => room.send('advanceTurn', { turnId: t?.id });
    bar.append(adv);
  } else {
    bar.append(el('span', 'online-social-wait', 'Host advances when ready'));
  }
  return bar;
}

let seatedAs = null;
function handleOnlineTurn(game) {
  // This player now controls a different houseguest (an approved reclaim).
  // The world was built around the old one; rebuilding from a clean load is
  // far safer than re-rigging avatars in place. Rejoin lands on the new seat.
  const nowAs = game?.myEngineId || null;
  if (seatedAs && nowAs && nowAs !== seatedAs) { location.reload(); return; }
  if (nowAs) seatedAs = nowAs;
  onlineGame = game;
  if (!game || game.phase === 'lobby') return;
  if (onlineApproach && game.turn?.kind !== 'social') { endOnlineApproach(); clearToast(); world.releaseAllFollowers(); }
  maybeUpgradeSpectator(game);
  syncOnlineWorld(game);
  noteMyEviction(game);
  syncOnlineHuddle(game);
  const t = game.turn;
  if (!t) return;
  // Signature stable across waitingOn changes so we don't restart mid-action.
  const sig = [t.kind, game.week, game.phase, t.comp || '', (t.nominees || []).join(','), t.actor || '', t.winner || ''].join('|');
  const meActing = amIActing(game, t);
  const fullSig = sig + '|' + meActing;
  if (fullSig !== lastTurnSig) {
    lastTurnSig = fullSig;
    renderOnlineTurn(game, t);
  }
  syncOnlineMeeting(game);
}

// A house meeting gathers everyone in it, people and AI alike, in the living
// room on every screen, the way a ceremony does, and holds them there until it
// ends. Online meetings used to be only a chat panel: nobody moved.
let stagedMeeting = null; // member list currently gathered, as a key
function syncOnlineMeeting(game) {
  const m = game.turn?.kind === 'social' ? game.meeting : null;
  const ids = m ? m.members.filter((id) => !game.evicted.includes(id)) : [];
  const key = ids.join(',') || null;
  if (key === stagedMeeting) return;
  if (key) {
    world.releaseAllFollowers();
    world.beginStage(ids);
    if (!stagedMeeting) sting('reveal');
  } else if (game.turn?.kind === 'social') {
    world.endStage(); // a ceremony turn manages its own stage
  }
  stagedMeeting = key;
}

function amIActing(game, t) {
  const myPid = room?.playerId;
  const myEngine = myEngineId();
  if (typeof t.waitingOnMe === 'boolean') return t.waitingOnMe;
  if (t.waitingOn && t.waitingOn.includes(myPid)) return true;
  if (['nominate', 'veto_decision', 'replacement', 'final_cut'].includes(t.kind) && t.actor === myEngine) return true;
  return false;
}

// Turn kinds that are ceremonies: the house lines up in the living room and
// the card drops to a lower third, as in single-player.
const STAGED_TURNS = ['nominate', 'noms_result', 'veto_decision', 'veto_result', 'replacement', 'vote', 'eviction_result'];

function renderOnlineTurn(game, t) {
  if (t.kind !== 'comp' && compRunning) {
    // The comp ended without us (the host closed it): take the game off the
    // screen; its score, when it comes, is dropped (see the comp case).
    compRunning = false;
    overlayRoot.querySelectorAll('.comp-box').forEach((e) => e.remove());
  }
  // Everyone moves with the house. A conversation or house meeting left open
  // kept people talking through comps and ceremonies on their own screen while
  // the room waited on them.
  if (t.kind !== 'social') closeChatPanel();
  closeOnlineOverlay();
  world.releaseHolds(); // a new turn: nobody is left standing in a conversation that ended
  onlineMood(game, t);
  if (STAGED_TURNS.includes(t.kind)) {
    closeChatPanel();
    // Re-stage on every ceremony turn: someone may have been evicted or
    // saved since the last one, and the line-up should close the gap.
    world.beginStage(onlineActiveIds(game));
    document.body.classList.add('staging');
  } else {
    stageOff();
  }
  const myEngine = myEngineId();
  const host = iAmHost();

  const waitCard = (kicker, title, body) => {
    // Name the people the room is waiting on (an older server sends no names).
    const names = t.waitingOnNames || [];
    const who = names.length ? `<p class="muted">Waiting on ${names.map(escHtml).join(', ')}.</p>` : '';
    onlineOverlay = cinematic({ kicker, title, bodyHtml: (body || '<p class="muted">Waiting on the house…</p>') + who });
    const acts = [];
    if (host && isResultKind(t.kind)) acts.push({ label: 'Continue ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) });
    // The AI never plays for someone who is here. In a comp the host can close
    // it: anyone who has not played scores 0. Any other turn waits for them.
    const waiting = (t.waitingOnCount || 0) > 0 || (t.waitingOn && t.waitingOn.length);
    if (host && waiting && t.kind === 'comp') {
      acts.push({ label: '⏹ End comp now', style: 'primary', onClick: () => {
        if (confirm(`End the comp now? ${names.length ? names.join(', ') + (names.length === 1 ? ' has' : ' have') : 'Anyone who has'} not played and will score 0.`)) room.send('forceResolve', { turnId: t?.id });
      } });
    }
    onlineOverlay.setActions(acts);
  };

  // A spectator (nobody's controlling them yet) shouldn't be stuck watching
  // "Waiting for host…" behind a blocking splash — the whole point of the
  // pre-HoH-comp gates is to give latecomers a window to actually claim a
  // seat, not just observe one. Taking over doesn't touch chat/AI dialogue,
  // so it's safe to allow even while everything else on screen is blocked.
  const spectatorTakeOverAction = () => {
    if (!isSpectator()) return [];
    const eligible = takeoverCandidates(game);
    if (!eligible.length) return [];
    return [{ label: '🎮 Take Over a Houseguest', style: 'gold', onClick: () => takeOverFlowOnline(eligible) }];
  };

  switch (t.kind) {
    case 'week_ready':
      onlineOverlay = cinematic({
        kicker: `Week ${t.week}`,
        title: t.week === 1 ? 'The House Is Ready' : 'New Week',
        bodyHtml: `<p class="muted">${t.week === 1 ? "Confirm everyone's connected before the HoH comp locks the field in." : 'Everyone ready for the new week?'}</p>${roomRosterHtml(game)}`,
      });
      onlineOverlay.setActions(host
        ? [{ label: '▶ Start the Week', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }]
        : [...spectatorTakeOverAction(), { label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'intro':
      onlineOverlay = cinematic({ kicker: `Week ${t.week}`, title: t.week === 1 ? 'Welcome to the Jury Phase' : 'A New Week', bodyHtml: `<p>${t.message}</p>` });
      onlineOverlay.setActions(host
        ? [{ label: 'Play HoH Comp ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }]
        : [...spectatorTakeOverAction(), { label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'comp': {
      const inComp = t.players.includes(myEngine);
      const iSubmitted = t.scores && t.scores[myEngine] != null;
      const compName = { hoh: 'Head of Household', veto: 'Power of Veto', final_hoh: 'Final HoH' }[t.comp] || 'Competition';
      if (inComp && !iSubmitted && !compRunning) {
        compRunning = true;
        onlineOverlay = cinematic({ kicker: compName, title: COMP_NAMES[t.compType], bodyHtml: `<p class="muted">You're competing. Play for it!</p>` });
        onlineOverlay.setActions([{ label: 'Compete! ▶', style: 'gold', onClick: async () => {
          closeOnlineOverlay();
          const score = await runComp(t.compType, overlayRoot);
          // The comp closed while we played (the host ended it): the next turn is
          // already on screen, so report nothing and draw nothing.
          const now = onlineGame?.turn;
          if (!now || now.kind !== 'comp' || now.comp !== t.comp || onlineGame.week !== game.week) return;
          compRunning = false;
          room.send('compScore', { score });
          onlineOverlay = cinematic({ kicker: compName, title: `You scored ${Math.round(score)}`, bodyHtml: '<p class="muted">Waiting for the other competitors…</p>' });
          onlineOverlay.setActions([]);
        } }]);
      } else {
        waitCard(compName, COMP_NAMES[t.compType] || 'Competition', inComp ? '<p class="muted">Score submitted. Waiting for others…</p>' : '<p class="muted">You\'re not in this comp. Watching…</p>');
      }
      break;
    }

    case 'comp_result':
      onlineOverlay = cinematic({ kicker: 'Results', title: `${t.winnerName} wins ${t.comp === 'veto' ? 'the Veto' : t.comp === 'final_hoh' ? 'the Final HoH' : 'HoH'}!`,
        bodyHtml: `<p>${t.board.map((b) => `${b.id === t.winner ? '👑 ' : ''}${b.name} — ${Math.round(b.score)}`).join('<br>')}</p>` });
      onlineOverlay.setActions(host ? [{ label: 'Continue ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'nominate':
      if (t.actor === myEngine) {
        pickHouseguests(onlineRenderGame(game), {
          kicker: 'Nomination Ceremony', title: 'Nominate two houseguests', bodyHtml: '<p class="muted">Everyone will see who you put up.</p>',
          ids: onlineActiveIds(game).filter((id) => id !== myEngine), count: 2, confirmLabel: 'Lock in Nominations',
        }).then((ids) => room.send('nominate', { ids }));
      } else {
        waitCard('Nomination Ceremony', `${t.actorName} is nominating…`, '<p class="muted">The HoH is choosing two houseguests.</p>');
      }
      break;

    case 'noms_result':
      onlineOverlay = cinematic({ kicker: 'Nomination Ceremony', title: `${nm(game, t.hoh)} nominated ${t.names.join(' and ')}`, bodyHtml: `<p class="muted">${t.nominees.includes(myEngine) ? "You're on the block. Win the veto." : 'The veto could change everything.'}</p>` });
      onlineOverlay.setActions(host ? [{ label: 'Play Veto Comp ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'veto_decision':
      if (t.actor === myEngine) {
        const c = cinematic({ kicker: 'Veto Ceremony', title: 'You hold the Power of Veto', bodyHtml: `<p>On the block: <b>${t.names.join('</b> and <b>')}</b>.</p>` });
        onlineOverlay = c;
        c.setActions([
          ...t.nominees.map((n, i) => ({ label: `Save ${t.names[i]}`, style: 'primary', onClick: () => room.send('vetoDecision', { use: true, savedId: n }) })),
          { label: 'Do NOT use', style: 'danger', onClick: () => room.send('vetoDecision', { use: false }) },
        ]);
      } else {
        waitCard('Veto Ceremony', `${t.actorName} decides on the veto…`, '<p class="muted">The veto holder is deciding.</p>');
      }
      break;

    case 'replacement':
      if (t.actor === myEngine) {
        pickHouseguests(onlineRenderGame(game), {
          kicker: 'Replacement Nominee', title: 'Name the replacement', bodyHtml: `<p class="muted">${t.savedName} came down. Someone takes their seat.</p>`,
          ids: onlineActiveIds(game).filter((id) => id !== myEngine && !game.nominees.includes(id) && id !== t.savedId), count: 1, confirmLabel: 'Confirm',
        }).then((ids) => room.send('replacement', { id: ids[0] }));
      } else {
        waitCard('Replacement Nominee', `${t.actorName} names a replacement…`);
      }
      break;

    case 'veto_result':
      onlineOverlay = cinematic({ kicker: 'Veto Ceremony', title: t.used ? `Veto used on ${t.savedName}` : 'Veto NOT used', bodyHtml: t.used ? `<p><b>${t.replacementName}</b> is the replacement.</p>` : '<p class="muted">Nominations stay the same.</p>' });
      onlineOverlay.setActions(host ? [{ label: 'Go to Eviction ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'vote': {
      const amVoter = t.voters.includes(myEngine);
      const iVoted = t.votes && t.votes[myEngine] != null;
      if (amVoter && !iVoted) {
        pickHouseguests(onlineRenderGame(game), {
          kicker: 'Live Eviction', title: 'Vote to EVICT', bodyHtml: '<p class="muted">Both nominees will hear how it fell.</p>',
          ids: t.nominees, count: 1, confirmLabel: 'Cast Vote',
        }).then((ids) => room.send('vote', { target: ids[0] }));
      } else {
        waitCard('Live Eviction', 'The house is voting…', amVoter ? '<p class="muted">Vote cast. Waiting…</p>' : (game.nominees.includes(myEngine) ? '<p class="muted">You\'re on the block. Your fate is in their hands.</p>' : '<p class="muted">Waiting for votes…</p>'));
      }
      break;
    }

    case 'eviction_result': {
      // One ballot at a time, in the order the server recorded them, so
      // everyone in the room watches the same count build.
      // Secret ballots: each vote comes in without its voter. (An older server
      // sent voter names; show those votes the same way.)
      const ballots = (t.ballots || Object.values(t.votes || {})).map((target) => [null, target]);
      const sides = Object.keys(t.tally);
      const counts = Object.fromEntries(sides.map((n) => [n, 0]));
      const ov = onlineOverlay = cinematic({
        kicker: 'Live Eviction', title: 'The votes are in.',
        bodyHtml: `<div class="jury-tally">${sides.map((n, i) => `<div class="t" data-side="${i}">${escHtml(n)}: 0</div>`).join('')}</div><div class="votes-list"></div>`,
      });
      const list = ov.card.querySelector('.votes-list');
      const tied = sides.length === 2 && t.tally[sides[0]] === t.tally[sides[1]];
      let i = 0;
      const step = () => {
        if (onlineOverlay !== ov || !ov.el.isConnected) return; // the turn moved on
        if (i >= ballots.length) {
          ov.card.querySelector('h2').textContent = `${t.evictedName} has been evicted.`;
          list.insertAdjacentHTML('afterend', `<p class="muted">${tied ? 'A tie — the Head of Household broke it. ' : ''}${escHtml(t.evictedName)} joins the jury.</p>`);
          sting('reveal');
          ov.setActions(host ? [{ label: 'Continue ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
          return;
        }
        const [voter, target] = ballots[i++];
        counts[target] = (counts[target] || 0) + 1;
        list.append(el('div', 'v ev-in', `One vote to evict <b>${escHtml(target)}</b>`));
        list.scrollTop = list.scrollHeight;
        sides.forEach((n, k) => {
          const cell = ov.card.querySelector(`[data-side="${k}"]`);
          cell.textContent = `${n}: ${counts[n]}`;
          cell.classList.toggle('lead', counts[n] > counts[sides[1 - k]]);
        });
        sting('knock');
        setTimeout(step, 1150);
      };
      setTimeout(step, 900);
      break;
    }

    case 'final3_intro':
      onlineOverlay = cinematic({ kicker: 'Final 3', title: 'Three remain', bodyHtml: `<p>${t.three.join(' · ')}</p><p class="muted">One final HoH decides the Final 2.</p>` });
      onlineOverlay.setActions(host ? [{ label: 'Play Final HoH ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'final_cut':
      if (t.actor === myEngine) {
        pickHouseguests(onlineRenderGame(game), {
          kicker: 'Final Eviction', title: 'You won! Choose who to take to the end', bodyHtml: '<p class="muted">The one you cut becomes the final juror.</p>',
          ids: t.others, count: 1, confirmLabel: 'Evict',
        }).then((ids) => room.send('finalCut', { cutId: ids[0] }));
      } else {
        waitCard('Final Eviction', `${t.actorName} won the Final HoH…`, '<p class="muted">They\'re choosing who to take to the Final 2.</p>');
      }
      break;

    case 'final_cut_result':
      onlineOverlay = cinematic({ kicker: 'Final Eviction', title: `${t.finalHohName} evicts ${t.cutName}`, bodyHtml: `<p class="muted">${t.cutName} casts the final jury vote.</p>` });
      onlineOverlay.setActions(host ? [{ label: 'To the Jury Vote ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'jury_question':
      if (t.juror === myEngine) {
        cinematicTextInput({
          kicker: 'Jury Q&A', title: 'Ask the finalists one question',
          quote: `(Sent to both ${t.finalistNames.join(' and ')} — they'll each answer it in their own words.)`,
          placeholder: 'What do you want to know before you vote?',
          submitLabel: 'Ask',
        }).then((text) => room.send('juryQuestion', { text }));
      } else {
        waitCard('Jury Q&A', `${t.jurorName} is thinking of a question…`, `<p class="muted">Waiting on the juror.</p>`);
      }
      break;

    case 'jury_answer': {
      const q = t.questions[myEngine];
      const iAnswered = t.answers[myEngine] != null;
      if (t.finalists.includes(myEngine) && !iAnswered) {
        speak(q, t.juror);
        cinematicTextInput({
          kicker: `Juror: ${t.jurorName}`, title: `${t.jurorName} asks you:`, quote: `"${q}"`,
          placeholder: 'Own your game. This answer decides a vote...',
          submitLabel: 'Deliver Answer',
        }).then((text) => { stopSpeaking(); room.send('juryAnswer', { text }); });
      } else {
        waitCard(`Juror: ${t.jurorName}`, 'Waiting on the finalists to answer…');
      }
      break;
    }

    case 'jury_answer_result': {
      const [f1, f2] = t.finalists;
      const body = `<p><b>${nm(game, f1)}</b> was asked: "${t.questions[f1]}"<br>→ "${t.answers[f1]}"</p>
        <p><b>${nm(game, f2)}</b> was asked: "${t.questions[f2]}"<br>→ "${t.answers[f2]}"</p>`;
      onlineOverlay = cinematic({ kicker: `Juror: ${t.jurorName}`, title: 'Both finalists answered', bodyHtml: body });
      onlineOverlay.setActions(host ? [{ label: 'To the Vote ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;
    }

    case 'jury_vote':
      if (t.juror === myEngine) {
        const [f1, f2] = t.finalists;
        const c = cinematic({
          kicker: 'Cast Your Vote', title: 'Who wins Big Brother?',
          bodyHtml: `<p><b>${nm(game, f1)}</b>: "${t.answers[f1]}"</p><p><b>${nm(game, f2)}</b>: "${t.answers[f2]}"</p>`,
        });
        onlineOverlay = c;
        c.setActions(t.finalists.map((fid, i) => ({
          label: `Vote for ${t.finalistNames[i]}`, style: 'gold',
          onClick: () => room.send('juryVote', { vote: fid, reasoning: '' }),
        })));
      } else {
        waitCard('The Jury Votes', `${t.jurorName} is deciding…`);
      }
      break;

    case 'jury_vote_result':
      onlineOverlay = cinematic({ kicker: 'Vote Cast', title: `${t.jurorName} votes for ${t.voteName}`, bodyHtml: `<p class="quote">"${t.reasoning}"</p>` });
      onlineOverlay.setActions(host ? [{ label: 'Next ▶', style: 'gold', onClick: () => room.send('advanceTurn', { turnId: t?.id }) }] : [{ label: '⏳ Waiting for host…', style: '', onClick: () => {} }]);
      break;

    case 'social': {
      // Free roam — no modal. Walk the house and tap houseguests to talk.
      // The strap itself is part of the HUD (onlineSocialStrap, built by
      // syncOnlineWorld on every snapshot).
      onlineOverlay = null;
      break;
    }

    case 'winner': {
      const iWon = t.winner === myEngine;
      if (iWon) confetti();
      if (myEngine) keepFinaleRecord(t);
      const votes = t.votes.map((v) => `<div class="jury-vote-card"><div><b>${v.jurorName}</b> → <b>${v.voteName}</b><div class="r">"${v.reasoning}"</div></div></div>`).join('');
      const s = t.stats;
      const statsHtml = s ? `
        <p class="muted">${s.weeks} weeks · ${s.compRecord.length} competitions · ${s.alliancesFormed} alliance${s.alliancesFormed === 1 ? '' : 's'} formed</p>
        <p class="muted">Promises kept: ${s.promisesKept} · broken: ${s.promisesBroken}</p>
        <p class="muted">Eviction order: ${s.evictionOrder.join(' → ')}</p>
      ` : '';
      onlineOverlay = cinematic({ kicker: 'Season Finale', title: `🏆 ${t.winnerName} wins Big Brother! (${Object.values(t.tally).join('–')})`, cardCls: 'stats-card',
        bodyHtml: `<div>${votes}</div>${statsHtml}<p>${iWon ? 'You did it.' : 'Better luck next season.'}</p>` });
      onlineOverlay.setActions([
        ...(myEngine ? [{ label: 'Export season', style: 'primary', onClick: () => exportOnline() }] : []),
        { label: 'Back to Title', style: 'gold', onClick: () => { room.disconnect(); location.reload(); } },
      ]);
      break;
    }

    default:
      break;
  }
}

function isResultKind(kind) {
  return ['comp_result', 'noms_result', 'veto_result', 'eviction_result', 'final3_intro', 'final_cut_result', 'intro', 'jury_answer_result', 'jury_vote_result'].includes(kind);
}

// A minimal game-shaped object so the existing pickHouseguests (which reads
// g.houseguests + g.memory) works from the online snapshot.
function onlineRenderGame(game) {
  return {
    houseguests: game.houseguests,
    memory: {},
    promises: [],
    evicted: game.evicted,
  };
}
function onlineActiveIds(game) {
  return game.houseguests.map((h) => h.id).filter((id) => !game.evicted.includes(id));
}

function renderOnlineHud() {
  const meId = myEngineId();
  const me = onlineGame.houseguests.find((h) => h.id === meId);
  const humanCount = Object.keys(onlineGame.humanSeats || {}).length;
  const h = document.getElementById('hud');
  h.innerHTML = '';
  const top = el('div', 'hud-top');
  top.append(el('div', 'week', `Week ${onlineGame.week} — Online`));
  top.append(el('div', 'phase', 'The House'));
  top.append(el('div', 'sub', `You are ${me ? me.name : '—'} · ${humanCount} human${humanCount !== 1 ? 's' : ''} in the house`));
  h.append(top);
  const hint = el('div', 'hud-hint', 'You\'re in the shared house. <b>Tap</b> to move, <b>drag</b> to look. Comps, chat & ceremonies are coming online next.');
  h.append(hint);
}

async function openMultiplayer() {
  const { showMultiplayerEntry, showLobby } = await import('./ui/lobby.js');
  showMultiplayerEntry({
    onBack: () => showTitle(),
    onEnter: (r, state) => {
      room = r;
      // Fires whether we're still in the lobby or already mid-season —
      // the host force-ended the room for everyone.
      room.onRoomClosed = (reason) => {
        document.querySelectorAll('.cinematic').forEach((e) => e.remove());
        const c = cinematic({
          kicker: 'Session Ended', title: reason || 'The host ended this session.',
          bodyHtml: '<p class="muted">Returning to the title screen…</p>',
        });
        c.setActions([{ label: 'OK', style: 'gold', onClick: () => location.reload() }]);
        setTimeout(() => location.reload(), 4000);
      };
      showLobby(room, state, {
        onLeave: () => { room = null; showTitle(); },
        onStart: () => {
          // Season started server-side; wait for the authoritative game snapshot
          // then drop into the shared house.
          if (room.lastGame) startOnlineSeason(room.lastGame);
          else room.onGame = (game) => startOnlineSeason(game);
        },
      });
    },
  });
}

// Debug/test hook (harmless in normal play)
window.__bb = {
  get g() { return g; },
  get room() { return room; },
  get onlineGame() { return onlineGame; },
  openOnlineChat: (id) => openOnlineChat(id),
  world,
  postfx,
  tickHuddle: () => updateHuddle(),
  finale: () => runFinale(),
  refresh: () => refresh(),
  advance: () => advance(),
  openChat: (id, opener, reason) => openNpcChat(id, opener, reason),
  testReveal: (votes, finalistsOrOpp) => revealJuryVotes(votes, Array.isArray(finalistsOrOpp) ? finalistsOrOpp : [PLAYER_ID, finalistsOrOpp]),
  openDiary: () => openDiary(),
  // test helper: evict ids without ceremony, then jump to final 3
  ff: async (ids) => {
    for (const id of ids) {
      applyEviction(g, id, {});
      world.removeNpc(id);
    }
    refresh();
    if (activeIds(g).length <= 3) {
      g.phase = 'final3';
      busy = true;
      world.inputLocked = true;
      await runFinalThree();
      busy = false;
      world.inputLocked = false;
    }
  },
};

function startWorld() {
  const player = createCharacter(g.houseguests.find((h) => h.id === PLAYER_ID));
  scene.add(player);
  world.setPlayer(player);
  const rooms = ['living', 'kitchen', 'bedroom', 'backyard'];
  g.houseguests.forEach((hg, i) => {
    if (hg.id === PLAYER_ID) return;
    if (g.evicted.includes(hg.id)) return;
    world.addNpc(createCharacter(hg), rooms[i % rooms.length]);
  });
  world.onNpcClick = (id) => openNpcChat(id);
  startAnimation();
  scheduleApproaches();
  scheduleHuddles();
}

let lastPosSentAt = 0;
let lastPosSent = null;
function animate() {
  requestAnimationFrame(animate);
  resize();
  if (document.getElementById('title-screen') && !world.player) {
    // The real house is the title backdrop, so the first screen previews the game.
    camera.position.set(-24, 30, 39);
    camera.lookAt(2, 0, 1);
  } else {
    world.update();
  }
  updateHuddle();
  updateFx(world.clock.elapsedTime);
  renderFrame(world.clock.elapsedTime);
  broadcast.update(broadcastState());

  // Broadcast our own position to other connected humans (throttled).
  if (onlineMode && room && world.player) {
    const now = performance.now();
    const p = world.player.position;
    const moved = !lastPosSent || Math.hypot(p.x - lastPosSent.x, p.z - lastPosSent.z) > 0.08;
    // While moving: ~7 a second. Standing still: once a second, so someone
    // who joins or reconnects learns where we are without us having to move.
    sendNpcBatch(now);
    if ((moved && now - lastPosSentAt > 150) || now - lastPosSentAt > 1000) {
      lastPosSentAt = now;
      lastPosSent = { x: p.x, z: p.z };
      room.sendPos(p.x, p.z, world.player.rotation.y);
    }
  }
}

// ---------- HUD / shared ----------

function refresh() {
  renderHud(g, {
    onAdvance: () => advance(),
    onDiary: () => openDiary(),
    onHouseRead: () => {
      if (busy || document.querySelector('.cinematic')) return;
      closeChatPanel();
      showHouseRead(houseReadView(g));
    },
    onFormAlliance: () => formAllianceFlow(),
    onGroupChat: () => groupChatFlow(),
    onHouseMeeting: () => groupChatFlow(activeNpcIds(g)),
    onLeaveAlliance: (id) => leaveAllianceFlow(id),
    onExit: () => exitToTitleFlow(),
    onExport: () => {
      if (busy || document.querySelector('.cinematic')) return;
      showExport(buildSeasonRecord(g, { version: __APP_VERSION__ }), recordFilename(g));
    },
    tips: { get: tipsEnabled, set: setTipsEnabled },
    graphics: {
      label: () => (postfx.quality >= 4 ? 'High' : postfx.quality >= 2 ? 'Balanced' : 'Fast'),
      cycle: () => { postfx.quality = postfx.quality >= 4 ? 2 : postfx.quality >= 2 ? 0 : 4; },
    },
    onToggleMusic: () => {
      g.settings.musicOn = !g.settings.musicOn;
      setMusicEnabled(g.settings.musicOn);
      if (g.settings.musicOn) setMoodForPhase();
      refresh();
    },
  });
  saveGame(g);
  maybeCoach(g);
}

// A note that could not show at the phase change (a result card or a chat was
// up) shows as soon as the screen is clear.
setInterval(() => {
  if (!onlineMode) { if (g && !busy) maybeCoach(g); return; }
  const me = myEngineId();
  if (!room?.code || !me || onlineGame?.turn?.kind !== 'social' || onlineGame.evicted?.includes(me)) return;
  const seen = onlineSeen(room.code);
  if (maybeCoach(onlineGame, { me, seen, online: true })) saveOnlineSeen(room.code, seen);
}, 2000);

// What the nameplates and timecode need, from whichever game is live. Online
// play tracks progress by turn kind rather than phase, and has no proactive
// approaches.
function broadcastState() {
  if (onlineMode && onlineGame) {
    const turn = onlineGame.turn || {};
    return {
      houseguests: onlineGame.houseguests || [],
      hoh: onlineGame.hoh,
      vetoHolder: onlineGame.vetoHolder,
      nominees: onlineGame.nominees || [],
      approachId: onlineApproach?.npcId || null,
      huddleIds: world.huddle?.ready ? [world.huddle.a, world.huddle.b] : [],
      week: onlineGame.week,
      step: turn.kind === 'comp' ? (turn.comp === 'veto' ? 'veto_comp' : 'hoh_comp') : turn.kind,
    };
  }
  if (!g) return null;
  return {
    houseguests: g.houseguests,
    hoh: g.hoh,
    vetoHolder: g.vetoHolder,
    nominees: g.nominees || [],
    approachId: g.pendingApproach?.npcId || null,
    huddleIds: world.huddle?.ready ? [world.huddle.a, world.huddle.b] : [],
    week: g.week,
    step: g.phase,
  };
}

function setMoodForPhase() {
  if (!g.settings.musicOn) return;
  const map = {
    week_intro: 'house', social_hoh: 'house', social_veto: 'house',
    veto_lobby: 'house', renom_watch: 'tension', campaigning: 'tension',
    hoh_comp: 'comp', veto_comp: 'comp',
    nominations: 'tension', veto_ceremony: 'tension', eviction: 'eviction',
    final3: 'tension', final_hoh: 'comp', finale: 'finale',
  };
  setMood(map[g.phase] || 'house');
}

// A competition just ended. If you won it, the room is yours for a moment:
// the victory cue plays under the result card. Otherwise the comp music
// drops straight back to the house.
function resultMood(winner) {
  if (!g.settings.musicOn) return;
  setMood(winner === PLAYER_ID ? 'victory' : 'house');
}

// Online has no per-save setting, so the music switch lives in the browser.
const ONLINE_MUSIC_KEY = 'bbjury.musicOnline';
function onlineMood(game, t) {
  if (!isMusicEnabled()) return;
  const me = myEngineId();
  const k = t.kind;
  const mood =
    k === 'comp' ? 'comp'
    : k === 'comp_result' ? (me && t.winner === me ? 'victory' : 'house')
    : ['nominate', 'noms_result', 'veto_decision', 'veto_result', 'replacement', 'final3_intro'].includes(k) ? 'tension'
    : ['vote', 'eviction_result', 'final_cut', 'final_cut_result'].includes(k) ? 'eviction'
    : k.startsWith('jury_') ? 'finale'
    : k === 'winner' ? (me && t.winner === me ? 'victory' : 'finale')
    : 'house';
  setMood(mood);
}

// ---------- Conversations ----------

function openNpcChat(id, opener = null, approachReason = null) {
  if (busy) return;
  clearToast();
  // Any pending approacher stops trailing the moment a conversation starts.
  world.releaseAllFollowers();
  g.pendingApproach = null;
  if (world.inHuddle(id)) world.endHuddle(); // you walked up and broke it off
  world.freezeNpc(id, true);
  world.focusOn(id);
  const hg = g.houseguests.find((h) => h.id === id);
  const earshotNow = world.nearbyListeners(id, 6);
  const prompts = chatPrompts(id);
  // Only offered when it would change something: somebody can hear you.
  if (earshotNow.length) prompts.unshift({ label: 'Go somewhere private', action: () => takeItPrivate(id) });
  const panel = openChatPanel({
    prompts,
    title: hg.name,
    subtitle: `${hg.job}${g.hoh === id ? ' · HoH 👑' : ''}${g.nominees.includes(id) ? ' · Nominated 🎯' : ''}${g.vetoHolder === id ? ' · Veto 🛡️' : ''}`,
    color: hg.color,
    voice: { key: id, gender: hg.gender },
    thread: (g.threads[id] || []).map((t) => ({ ...t, text: stripStamp(t.text) })),
    onSend: async (text) => {
      // Who's in earshot BEFORE the exchange (positions are frozen during chat).
      const listeners = world.nearbyListeners(id, 6);
      const { reply, effects } = await npcChat(g, id, text);
      if (effects.promiseMade) { panel.addSystemMsg(`📋 Promise recorded: "${effects.promiseMade.text}"`); logLine(g, 'note', id, `Promise recorded (you → ${hg.name}): "${effects.promiseMade.text}"`); }
      if (effects.npcPromise) logLine(g, 'note', id, `${hg.name} gave their word: "${effects.npcPromise.text}"`);
      if (effects.suspicionOfLie) logLine(g, 'note', id, `${hg.name} did not seem to buy that.`);
      if (effects.npcPromise) panel.addSystemMsg(`📋 ${hg.name} gave you their word: "${effects.npcPromise.text}"`);
      if (effects.allianceSignal === 'accept') panel.addSystemMsg(`🤝 ${hg.name} is in. Check your alliances.`);
      if (effects.allianceSignal === 'propose' && !sharedAlliance(g, id, PLAYER_ID)) panel.addSystemMsg(`🤝 ${hg.name} is offering to work together. Nothing is agreed until you say yes.`);
      if (effects.suspicionOfLie) panel.addSystemMsg(`👀 ${hg.name} didn't seem to buy that...`);
      const overheardBy = applyEavesdrop(g, PLAYER_ID, id, listeners, text, effects);
      for (const eid of overheardBy) { panel.addSystemMsg(`👂 ${nameOf(g, eid)} was close enough to catch that.`); logLine(g, 'note', id, `${nameOf(g, eid)} overheard that.`); }
      refresh();
      return reply;
    },
    onClose: () => {
      world.freezeNpc(id, false);
      world.clearFocus();
    },
  });
  if (opener) panel.addSystemMsg(opener);
  if (earshotNow.length) {
    panel.addSystemMsg(`👂 Not private — ${earshotNow.map((l) => nameOf(g, l.id)).join(', ')} ${earshotNow.length > 1 ? 'are' : 'is'} within earshot. Use "Go somewhere private" for a real secret.`);
  } else if (opener && /step away/.test(opener)) {
    panel.addSystemMsg('Nobody is within earshot.');
  }
  if (approachReason) {
    panel.themSpeak(async () => {
      const reply = await npcOpener(g, id, approachReason);
      saveGame(g);
      return reply;
    });
  }
}

// Openers that fit this person at this point in the week. They only fill the
// input box; nothing is sent until the player sends it.
// `v` is the handful of facts the prompts depend on, so the same list serves
// single-player (from `g`) and online (from the server snapshot).
function soloPromptView() {
  return { hoh: g.hoh, nominees: g.nominees, vetoHolder: g.vetoHolder, phase: g.phase, me: PLAYER_ID, allied: (id) => sharedAlliance(g, id, PLAYER_ID) };
}
function onlinePromptView(game) {
  const allies = new Set((game.myAlliances || []).flatMap((a) => a.memberNames));
  return {
    hoh: game.hoh, nominees: game.nominees || [], vetoHolder: game.vetoHolder, phase: game.phase, me: myEngineId(),
    allied: (id) => allies.has(nm(game, id)),
  };
}
function chatPrompts(id, v = soloPromptView()) {
  const out = [];
  const nominated = v.nominees.includes(id);
  const meNominated = v.nominees.includes(v.me);
  const blockSet = v.nominees.length === 2;
  if (v.hoh === id && v.phase === 'social_hoh') out.push({ label: 'Ask for safety', text: 'Am I safe with you this week? Tell me where your head is at for nominations.' });
  if (v.hoh === v.me && v.phase === 'social_hoh') out.push({ label: 'Offer safety', text: "I'm not putting you up this week. You have my word." });
  if (v.hoh === id && v.phase === 'renom_watch') out.push({ label: 'Stay off the block', text: "Don't put me up as the replacement. Tell me what you need from me." });
  if (v.vetoHolder === id && meNominated && ['social_veto', 'veto_lobby'].includes(v.phase)) out.push({ label: 'Ask for the veto', text: 'I need you to use the veto on me. What would it take?' });
  if (v.vetoHolder === v.me && nominated && v.phase === 'veto_lobby') out.push({ label: 'Name your price', text: 'If I use the veto on you, what do I get?' });
  if (blockSet && meNominated && !nominated && v.hoh !== id) out.push({ label: 'Ask for their vote', text: 'I need your vote to stay. Keep me this week and I will not forget it.' });
  if (blockSet && !meNominated && nominated && v.hoh !== v.me) out.push({ label: 'Promise your vote', text: 'You have my vote to stay this week.' });
  if (blockSet && !nominated && v.hoh !== id) out.push({ label: 'Count their vote', text: 'Who are you voting to evict this week?' });
  if (!v.allied(id)) out.push({ label: 'Pitch an alliance', text: 'I think you and I should be working together. Are you in?' });
  // Asked of the sitting HoH, "if you win HoH next" got "I already won HoH
  // this week, remember?" (Flynn, BB-XDWN week 5). Ask about this week instead.
  if (v.hoh === id) {
    out.push(blockSet
      ? { label: 'Ask the backup plan', text: 'If the veto gets used, who are you putting up instead?' }
      : { label: 'Ask their target', text: 'Who are you thinking of putting up this week?' });
  } else {
    out.push({ label: 'Ask their target', text: 'If you win HoH next, who are you going after?' });
  }
  out.push({ label: 'Check in', text: 'How are you holding up in here?' });
  return out.slice(0, 4);
}

// ---------- Huddles: overhearing the house ----------
// Every so often two houseguests step aside to talk game (world.startHuddle).
// Stand inside the gold ring long enough and you catch one true thing from
// it (intel.js). Step inside the red ring — or linger and get unlucky — and
// they see you, which costs trust with both.

const SOCIAL_WINDOWS = ['social_hoh', 'social_veto', 'veto_lobby', 'renom_watch', 'campaigning'];
const LISTEN_SECONDS = 4;
let huddleTimer = null;
let listenFor = 0;
let huddleTickAt = 0;
let listenEl = null;

// Online, the room server picks the pair and holds the truth: it puts the
// huddle in everyone's snapshot, hands out the intel, and applies the cost of
// being caught. Each client walks the two houseguests to its own quiet spot —
// AI positions are not synced between clients (a pinned decision), so the
// spot does not need to be either.
let onlineHuddleId = null;   // the server huddle this client is currently showing
let spentHuddleId = null;    // one this player already heard or blew
function syncOnlineHuddle(game) {
  const h = game?.turn?.kind === 'social' ? game.huddle : null;
  if (!h) {
    if (onlineHuddleId) { world.endHuddle(); onlineHuddleId = null; }
    return;
  }
  if (h.id === onlineHuddleId || h.id === spentHuddleId || isSpectator()) return;
  if (followingDriver()) return; // the driver picks the spot; it arrives with the position batch
  if (!world.npcs.has(h.a) || !world.npcs.has(h.b)) return;
  world.endHuddle();
  if (world.startHuddle(h.a, h.b)) onlineHuddleId = h.id; // no free spot: retried on the next tick
}

function scheduleHuddles() {
  clearInterval(huddleTimer);
  huddleTimer = setInterval(() => {
    if (onlineMode) {
      if (onlineGame) refreshHumans(onlineGame);
      if (!room || !onlineGame || isSpectator() || onlineGame.turn?.kind !== 'social') return;
      syncOnlineHuddle(onlineGame);
      if (!onlineGame.huddle && !onlineOverlay && Math.random() < 0.45) room.send('huddleRequest');
      return;
    }
    if (busy || !g || world.huddle) return;
    if (!SOCIAL_WINDOWS.includes(g.phase)) return;
    if (document.querySelector('.cinematic, #chat-panel')) return;
    if (Math.random() > 0.45) return;
    const pair = pickHuddlePair(g, Math.random, g.pendingApproach ? [g.pendingApproach.npcId] : []);
    if (pair) world.startHuddle(pair[0], pair[1]);
  }, 5000);
}

function paintListen(frac, inRange) {
  if (!listenEl) {
    listenEl = document.createElement('div');
    listenEl.id = 'listen-meter';
    listenEl.innerHTML = '<span>Listening in</span><div><i></i></div>';
    document.body.append(listenEl);
  }
  listenEl.classList.toggle('on', inRange);
  listenEl.querySelector('i').style.width = `${Math.round(Math.min(1, frac) * 100)}%`;
}

function updateHuddle() {
  const now = performance.now();
  const dt = Math.min(0.1, (now - huddleTickAt) / 1000);
  huddleTickAt = now;
  const h = world.huddle;
  const live = onlineMode ? (onlineGame && onlineHuddleId && !onlineOverlay && !compRunning) : (g && !busy);
  if (!live || !h || !h.ready || !world.player || document.querySelector('#chat-panel, .cinematic')) {
    listenFor = 0;
    if (listenEl) paintListen(0, false);
    return;
  }
  const nameIn = (id) => escHtml(onlineMode ? nm(onlineGame, id) : nameOf(g, id));
  const tipSeen = onlineMode ? !!safeLocal('bbjury.tip.huddle') : !!g.tips?.huddle;
  if (!tipSeen && !document.getElementById('toast')) {
    if (onlineMode) safeLocal('bbjury.tip.huddle', '1'); else g.tips = { ...(g.tips || {}), huddle: true };
    showToast(`<b>${nameIn(h.a)}</b> and <b>${nameIn(h.b)}</b> have stepped aside to talk game. Stand inside the <b>gold ring</b> to listen in. Cross the <b>red ring</b> and they will see you.`);
  }
  const p = world.player.position;
  const d = Math.hypot(p.x - h.x, p.z - h.z);
  if (d < SPOT_R) return huddleSpotted(h);
  if (d < LISTEN_R) {
    listenFor += dt;
    // Lingering is a risk even at a distance: roughly one time in eight.
    if (Math.random() < dt * 0.035) return huddleSpotted(h);
  } else {
    listenFor = Math.max(0, listenFor - dt * 1.5);
  }
  paintListen(listenFor / LISTEN_SECONDS, d < LISTEN_R);
  if (listenFor >= LISTEN_SECONDS) huddleHeard(h);
}

const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function safeLocal(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* private mode */ }
  return null;
}

// Online: tell the server and stop showing this huddle. The intel (or the
// news that you were seen) comes back as its own message.
function reportOnlineHuddle(type) {
  room.send(type, { id: onlineHuddleId });
  spentHuddleId = onlineHuddleId;
  onlineHuddleId = null;
  world.endHuddle();
  listenFor = 0;
  paintListen(0, false);
}

function huddleHeard(h) {
  if (onlineMode) return reportOnlineHuddle('huddleHeard');
  const item = recordIntel(g, huddleIntel(g, h.a, h.b));
  world.endHuddle();
  listenFor = 0;
  paintListen(0, false);
  sting('chime');
  refresh(); // before the toast: a HUD rebuild clears it
  showToast(`<b>Overheard.</b> ${item.text}`, [
    { label: 'House Read', style: 'gold', onClick: () => showHouseRead(houseReadView(g), 'intel') },
    { label: 'OK', style: '', onClick: () => {} },
  ]);
}

function huddleSpotted(h) {
  if (onlineMode) return reportOnlineHuddle('huddleSpotted');
  applySpotted(g, h.a, h.b);
  world.endHuddle();
  listenFor = 0;
  paintListen(0, false);
  sting('knock');
  refresh();
  showToast(`<b>${nameOf(g, h.a)}</b> and <b>${nameOf(g, h.b)}</b> go quiet the second they see you. They noticed.`);
}

// ---------- Staged ceremonies ----------
// Ceremonies happen in the living room, on camera: the house lines up, the
// shot cuts wide, and the ceremony card drops to a lower third so the room
// stays in view (body.staging in style.css). Idempotent both ways.
function stageOn() {
  if (!world.player) return;
  world.beginStage(activeIds(g));
  document.body.classList.add('staging');
}
function stageOff() {
  world.endStage();
  document.body.classList.remove('staging');
}

// The eviction vote, one ballot at a time.
function revealEvictionVotes(votes, n1, n2) {
  const ballots = Object.entries(votes).filter(([v]) => !v.endsWith('_tiebreak'));
  if (!ballots.length) return Promise.resolve();
  for (let i = ballots.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ballots[i], ballots[j]] = [ballots[j], ballots[i]];
  }
  const nm = (id) => (id === PLAYER_ID ? 'You' : nameOf(g, id));
  return new Promise((resolve) => {
    const counts = { [n1]: 0, [n2]: 0 };
    const c = cinematic({
      kicker: 'Live Eviction',
      title: 'The votes are in.',
      bodyHtml: `<div class="jury-tally"><div class="t" id="ev-${n1}">${nm(n1)}: 0</div><div class="t" id="ev-${n2}">${nm(n2)}: 0</div></div><div class="votes-list" id="ev-list"></div>`,
    });
    const list = c.card.querySelector('#ev-list');
    let i = 0;
    const step = () => {
      if (!c.el.isConnected) return resolve();
      if (i >= ballots.length) {
        c.setActions([{ label: 'The Result', style: 'gold', onClick: () => { c.close(); resolve(); } }]);
        return;
      }
      const [voter, target] = ballots[i++];
      counts[target]++;
      // Secret ballots, as on the show: the count builds, the voters stay unknown.
      const row = el('div', 'v ev-in', `One vote to evict <b>${nm(target)}</b>`);
      list.append(row);
      list.scrollTop = list.scrollHeight;
      for (const n of [n1, n2]) {
        const t = c.card.querySelector(`#ev-${CSS.escape(n)}`);
        t.textContent = `${nm(n)}: ${counts[n]}`;
        t.classList.toggle('lead', counts[n] > counts[n === n1 ? n2 : n1]);
      }
      sting('knock');
      setTimeout(step, 1150);
    };
    setTimeout(step, 900);
  });
}

// ---------- Somewhere private ----------
// The two of you walk to the quietest spot in the house and pick the
// conversation up there. It is automatic — the player does not have to steer —
// but it is not free: everyone who was in earshot watched you leave together.
let privateWalk = null;
function takeItPrivate(id) {
  if (busy || privateWalk) return;
  const spot = world.findQuietSpot(id);
  const witnesses = world.nearbyListeners(id, 6);
  closeChatPanel(); // unfreezes them and releases the close-up
  if (!spot || !world.goPrivate(id, spot.x, spot.z)) {
    openNpcChat(id, 'There is nowhere quieter to go right now.');
    return;
  }
  applyPulledAside(g, PLAYER_ID, id, witnesses.map((w) => w.id));
  const started = performance.now();
  const phase = g.phase;
  privateWalk = setInterval(() => {
    const timedOut = performance.now() - started > 16000;
    const interrupted = busy || g.phase !== phase || !world.npcs.has(id);
    if (!interrupted && !timedOut && !world.privateDone(id)) return;
    clearInterval(privateWalk);
    privateWalk = null;
    world.endPrivateWalk(id, busy);
    if (interrupted) return;
    const label = ROOMS[spot.room]?.label || 'a quieter spot';
    const seen = witnesses.length ? ` ${witnesses.map((w) => nameOf(g, w.id)).join(', ')} watched you go.` : '';
    openNpcChat(id, `You and ${nameOf(g, id)} step away to the ${label}.${seen}`);
    refresh();
  }, 200);
}

function openDiary() {
  if (busy) return;
  clearToast();
  world.releaseAllFollowers();
  g.pendingApproach = null;
  openChatPanel({
    title: 'Diary Room',
    subtitle: 'Private. Nothing said here leaves this room.',
    color: 0xb04a4a,
    isDiary: true,
    thread: g.diary,
    onSend: async (text) => {
      const reply = await diaryChat(g, text);
      saveGame(g);
      return reply;
    },
  });
}

// ---------- Form Alliance ----------

async function formAllianceFlow() {
  if (busy) return;
  closeChatPanel();
  clearToast();
  world.releaseAllFollowers();
  g.pendingApproach = null;
  const picked = await pickHouseguests(g, {
    kicker: 'Form an Alliance',
    title: 'Who do you want in?',
    bodyHtml: `<p class="muted">Each invitee decides for themselves — they weigh their trust in you AND in everyone else on the list.</p>`,
    ids: activeNpcIds(g),
    count: { min: 1, max: 3 },
    confirmLabel: 'Send the Invites',
    meta: (id) => metaLine(id),
    cancelable: true,
  });
  if (!picked || !picked.length) return;

  const name = await cinematicTextInput({
    kicker: 'Form an Alliance',
    title: 'Name it',
    quote: 'Every real alliance has a name. Make it iconic.',
    placeholder: 'e.g. The Blindside Brigade',
    submitLabel: 'Lock It In',
  });

  // Each invitee decides, knowing the full member list
  const accepts = [], declines = [];
  for (const id of picked) {
    const w = allianceWillingness(g, id, picked.filter((x) => x !== id));
    (w.willing ? accepts : declines).push({ id, reason: w.reason });
  }

  let bodyHtml = '';
  if (accepts.length) {
    const result = formOfficialAlliance(g, accepts[0].id, name, accepts.slice(1).map((a) => a.id));
    bodyHtml += `<p>✅ In: <b>${accepts.map((a) => nameOf(g, a.id)).join(', ')}</b></p>`;
    bodyHtml += result.existed
      ? `<p class="muted">You already had this exact group — deepened, not duplicated.</p>`
      : `<p><b>"${result.alliance.name}"</b> is official.</p>`;
  }
  for (const d of declines) {
    bodyHtml += `<p>❌ <b>${nameOf(g, d.id)}</b> passed — ${d.reason}.</p>`;
  }
  if (!accepts.length) bodyHtml += `<p class="muted">Nobody committed. Build more trust first — or pitch them one-on-one.</p>`;
  if (declines.length) bodyHtml += `<p class="muted">The ones who said no now know you're building something.</p>`;

  // Decliners get suspicious — you showed your hand
  for (const d of declines) {
    const r = g.social[d.id][PLAYER_ID];
    r.threat = Math.min(100, r.threat + 6);
  }

  sting(accepts.length ? 'chime' : 'knock');
  await cinematicWait({ kicker: 'Alliance Invites', title: accepts.length ? 'The word comes back...' : 'Crickets.', bodyHtml });
  refresh();
}

async function leaveAllianceFlow(allianceId) {
  if (busy) return;
  const al = g.alliances.find((a) => a.id === allianceId);
  if (!al) return;
  const others = al.members.filter((m) => m !== PLAYER_ID).map((m) => nameOf(g, m)).join(', ');
  const confirmed = await new Promise((resolve) => {
    const c = cinematic({
      kicker: 'Leave Alliance',
      title: `Walk out of "${al.name}"?`,
      bodyHtml: `<p>You'd be quitting on <b>${others}</b>.</p><p class="muted">Quitting is a soft betrayal — they'll lose trust and hold a grudge, the loyal ones most of all. Word gets around.</p>`,
    });
    c.setActions([
      { label: 'Walk Away', style: 'danger', onClick: () => { c.close(); resolve(true); } },
      { label: 'Stay', style: 'primary', onClick: () => { c.close(); resolve(false); } },
    ]);
  });
  if (!confirmed) return;
  const res = leaveAlliance(g, allianceId);
  sting('knock');
  await cinematicWait({
    kicker: 'Alliance Dissolved',
    title: `You left "${res.name}".`,
    bodyHtml: `<p class="muted">${res.collapsed ? 'With you gone, the alliance collapsed entirely.' : `${res.others.map((id) => nameOf(g, id)).join(', ')} will remember this.`}</p>`,
  });
  refresh();
}

// ---------- Group conversations ----------

async function groupChatFlow(presetIds = null) {
  if (busy) return;
  closeChatPanel();
  clearToast();
  world.releaseAllFollowers();
  g.pendingApproach = null;
  const isHouseMeeting = !!presetIds;
  const picked = presetIds || await pickHouseguests(g, {
    kicker: 'Group Conversation',
    title: 'Pull some people aside',
    bodyHtml: `<p class="muted">Everything said here is heard — and remembered — by everyone present. Promise carefully.</p>`,
    ids: activeNpcIds(g),
    count: { min: 2, max: 4 },
    confirmLabel: 'Gather Them',
    meta: (id) => metaLine(id),
    cancelable: true,
  });
  if (!picked || picked.length < 2) return;

  // A house meeting gathers the whole house in the living room, as online
  // does (syncOnlineMeeting) and as a ceremony does, and holds it there until
  // the meeting ends. A smaller group just walks over to you.
  if (isHouseMeeting) world.beginStage(activeIds(g));
  else for (const id of picked) world.summonNpc(id);
  const history = [];
  const names = isHouseMeeting ? 'THE WHOLE HOUSE' : picked.map((id) => nameOf(g, id)).join(', ');
  if (isHouseMeeting) {
    sting('reveal');
    logEvent(g, 'house_meeting', `${g.playerName} called a house meeting.`, picked);
  }

  const panel = openChatPanel({
    title: isHouseMeeting ? '📢 House Meeting' : `Group: ${names}`,
    subtitle: isHouseMeeting
      ? 'Everyone. Everything on the record. No takebacks.'
      : 'All hear everything · /whisper <name> ... for a private aside',
    color: isHouseMeeting ? 0xf5c542 : 0x7c5cff,
    voice: { lookupGender: (name) => g.houseguests.find((h) => h.name === name)?.gender || null },
    thread: [],
    onSend: async (text) => {
      // Whisper: /whisper <name> <message> — only that member truly hears it,
      // but the rest of the room notices the huddle and grows suspicious.
      const wm = text.match(/^\/(?:whisper|w)\s+(\S+)\s+([\s\S]+)/i);
      if (wm) {
        const targetId = picked.find((id) => nameOf(g, id).toLowerCase() === wm[1].toLowerCase());
        if (!targetId) {
          panel.addSystemMsg(`(No one named "${wm[1]}" is in this group.)`);
          return [];
        }
        const secret = wm[2];
        history.push({ who: 'you', text: `🤫 (to ${nameOf(g, targetId)}) ${secret}` });
        const { reply } = await npcChat(g, targetId, secret);
        history.push({ who: 'them', id: targetId, text: reply });
        // Everyone else clocks the whispering
        for (const id of picked) {
          if (id === targetId) continue;
          const r = g.social[id][PLAYER_ID];
          r.threat = Math.min(100, r.threat + 5);
          r.trust = Math.max(0, r.trust - 3);
          g.memory[id].gossipHeard.push({
            text: `caught ${g.playerName} whispering with ${nameOf(g, targetId)} in a group — didn't like it`,
            aboutId: PLAYER_ID, fromId: id, week: g.week, believed: true,
          });
        }
        panel.addSystemMsg(`🤫 You whispered to ${nameOf(g, targetId)}. ${picked.length > 1 ? 'The others noticed.' : ''}`);
        refresh();
        return [{ name: nameOf(g, targetId), text: reply }];
      }

      history.push({ who: 'you', text });
      const { replies, proposal, promiseMade } = await groupChat(g, picked, text, history);
      for (const r of replies) history.push({ who: 'them', id: r.id, text: r.reply });
      if (promiseMade) panel.addSystemMsg(`📋 Everyone here heard that promise: "${promiseMade.text}"`);
      if (proposal) {
        if (proposal.accepted) {
          const accepters = picked.filter((id) => !proposal.decliners.includes(id));
          if (accepters.length) {
            const result = formOfficialAlliance(g, accepters[0], proposal.name, accepters.slice(1));
            panel.addSystemMsg(`🤝 "${result.alliance.name}" is official: you + ${accepters.map((id) => nameOf(g, id)).join(', ')}${proposal.decliners.length ? ` (out: ${proposal.decliners.map((id) => nameOf(g, id)).join(', ')})` : ''}`);
          }
        } else {
          panel.addSystemMsg(`🚫 The room didn't commit. They'll remember you asked.`);
        }
      }
      refresh();
      return replies.map((r) => ({ name: nameOf(g, r.id), text: r.reply }));
    },
    onClose: () => {
      world.releaseAllFollowers();
      if (isHouseMeeting) world.endStage();
    },
  });
  panel.addSystemMsg(
    isHouseMeeting
      ? `You call everyone to the living room. ${picked.map((id) => nameOf(g, id)).join(', ')} gather around. The floor is yours.`
      : `You pull ${names} aside. They're all listening.`
  );
}

// ---------- Exit to title ----------

function exitToTitleFlow() {
  // Guard against stacking on top of a ceremony/intro cinematic that's showing
  // even when `busy` isn't set (e.g. the week-intro screen awaiting a click).
  if (busy || document.querySelector('.cinematic')) return;
  closeChatPanel();
  const c = cinematic({
    kicker: 'Take a Break?',
    title: 'Exit to the title screen',
    bodyHtml: `<p class="muted">Your season auto-saves every phase — "Continue Season" picks up right here.</p>`,
  });
  c.setActions([
    { label: '💾 Exit (season saved)', style: 'gold', onClick: () => { saveGame(g); location.reload(); } },
    { label: '🗑️ Abandon season', style: 'danger', onClick: () => { clearSave(); location.reload(); } },
    { label: 'Keep playing', style: 'primary', onClick: () => c.close() },
  ]);
}

// ---------- Proactive approaches ----------

function scheduleApproaches() {
  clearInterval(approachTimer);
  approachTimer = setInterval(() => {
    if (busy || !g) return;
    if (!['social_hoh', 'social_veto', 'veto_lobby', 'renom_watch', 'campaigning', 'week_intro'].includes(g.phase)) return;
    if (document.getElementById('chat-panel')) return;
    if (g.pendingApproach) return;
    const ap = chooseApproacher(g);
    if (!ap) return;
    g.pendingApproach = ap;   // their nameplate shows "→ YOU" while this is set
    world.summonNpc(ap.npcId);
    sting('knock');

    // If the player never responds, the NPC gives up rather than trailing them.
    const clearApproach = () => {
      if (g.pendingApproach !== ap) return; // already handled
      g.pendingApproach = null;
      world.releaseNpc(ap.npcId);
    };
    const expireTimer = setTimeout(() => {
      clearApproach();
      clearToast();
    }, 22000);

    showToast(`<b>${nameOf(g, ap.npcId)}</b> ${APPROACH_REASON_TEXT[ap.reason] || 'wants to talk'}...`, [
      {
        label: 'Talk',
        style: 'gold',
        onClick: () => {
          clearTimeout(expireTimer);
          g.pendingApproach = null;
          openNpcChat(ap.npcId, `${nameOf(g, ap.npcId)} came to find you. ${nameOf(g, ap.npcId)} ${APPROACH_REASON_TEXT[ap.reason] || 'wants to talk'}.`, ap.reason);
        },
      },
      {
        label: 'Not now',
        style: '',
        onClick: () => {
          clearTimeout(expireTimer);
          clearApproach();
        },
      },
    ]);
  }, 14000);
}

// ---------- Phase advancement ----------

async function advance() {
  if (busy) return;
  busy = true;
  world.inputLocked = true;
  closeChatPanel();
  world.clearFocus();
  for (const [id] of world.npcs) world.freezeNpc(id, false);
  world.releaseAllFollowers();
  world.endHuddle();
  clearToast();
  g.pendingApproach = null;
  try {
    if (g.phase === 'week_intro') await runWeekIntroSplash();
    else if (g.phase === 'social_hoh') await runNominations();
    else if (g.phase === 'social_veto') await runVetoComp();
    else if (g.phase === 'veto_lobby') await runVetoCeremony();
    else if (g.phase === 'renom_watch') await runRenomCeremony();
    else if (g.phase === 'campaigning') await runEviction();
  } catch (err) {
    console.error('phase error', err);
  }
  stageOff();
  busy = false;
  world.inputLocked = false;
  refresh();
  setMoodForPhase();
}

// Entry into a new week: a blocking splash gate before the "Welcome"/new-week
// splash, mirroring the online week_ready turn. Must be a real cinematic (not
// just the persistent HUD button) — cinematics are full-screen overlays that
// cover the whole DOM, including the 3D world and HUD buttons underneath, so
// this is what actually keeps the house non-interactive until HOH exists.
// Skipping the cinematic here once let the world stay fully clickable before
// HOH was decided, so NPCs got asked about an HOH that didn't exist yet.
function weekIntro() {
  refresh();
  setMoodForPhase();
  cinematicWait({
    kicker: `Week ${g.week}`,
    title: g.week === 1 ? 'The House Is Ready' : 'New Week',
    bodyHtml: `<p class="muted">${g.week === 1 ? 'Nine houseguests are moving in.' : 'Everyone ready for the new week?'}</p>`,
    continueLabel: '▶ Start the Week',
  }).then(() => advance());
}

// Fires once "▶ Start the Week" is clicked: the "Welcome"/new-week splash,
// then straight into the HoH comp.
async function runWeekIntroSplash() {
  await cinematicWait({
    kicker: `Week ${g.week}`,
    title: g.week === 1 ? 'Welcome to the Jury Phase' : 'A New Week Begins',
    bodyHtml:
      g.week === 1
        ? `<p>Nine houseguests remain. From this point on, everyone evicted joins the <b>jury</b> — and the jury decides who wins the $750,000.</p><p class="muted">Talk to people. Make deals. Every conversation is remembered.</p>`
        : `<p>${activeIds(g).length} houseguests remain. The house resets — new HoH, new targets, old grudges.</p>`,
    continueLabel: 'Play HoH Comp',
  });
  await runHohComp();
}

// ---------- HoH comp ----------

async function runHohComp() {
  g.phase = 'hoh_comp';
  refresh();
  setMoodForPhase();
  const outgoing = g.lastHoh && !g.evicted.includes(g.lastHoh) ? g.lastHoh : null;
  const exclude = outgoing ? [outgoing] : [];
  const type = randomCompType();

  const playerOut = outgoing === PLAYER_ID;
  await cinematicWait({
    kicker: 'Head of Household',
    title: COMP_NAMES[type],
    bodyHtml: `<p>${exclude.length ? `As outgoing HoH, <b>${playerOut ? 'YOU' : nameOf(g, outgoing)}</b> sit${playerOut ? '' : 's'} this one out.` : 'Everyone competes.'}</p><p class="muted">Win, and you control nominations. Lose, and you'd better have friends.</p>`,
    continueLabel: playerOut ? 'Watch the Comp' : 'Compete!',
  });

  const playerScore = playerOut ? 0 : await runComp(type, overlayRoot);
  const { winner, scores } = resolveComp(g, playerScore, { excludeIds: exclude });
  g.hoh = winner;
  g.compHistory.push({ week: g.week, type: 'hoh', winner, scores });
  logEvent(g, 'hoh', `${nameOf(g, winner)} won HoH.`, [winner]);
  sting(winner === PLAYER_ID ? 'win' : 'reveal');
  resultMood(winner);

  const board = Object.entries(scores)
    .filter(([, s]) => s >= 0)
    .sort((a, b) => b[1] - a[1])
    .map(([id, s]) => `${id === winner ? '👑 ' : ''}${nameOf(g, id)} — ${Math.round(s)}`)
    .join('<br>');
  await cinematicWait({
    kicker: 'Results',
    title: `${nameOf(g, winner)} is the new Head of Household!`,
    bodyHtml: `<p>${board}</p>` + (winner === PLAYER_ID
      ? `<p class="muted">The house will come to you now. Listen to the pitches — then nominate two.</p>`
      : `<p class="muted">Time to get in ${nameOf(g, winner)}'s ear before nominations.</p>`),
  });

  g.phase = 'social_hoh';
}

// ---------- Nominations ----------

async function runNominations() {
  g.phase = 'nominations';
  refresh();
  setMoodForPhase();
  stageOn();
  let nominees;
  if (g.hoh === PLAYER_ID) {
    nominees = await pickHouseguests(g, {
      kicker: 'Nomination Ceremony',
      title: 'Nominate two houseguests',
      bodyHtml: `<p class="muted">Promises you break here will follow you to the jury.</p>`,
      ids: activeNpcIds(g),
      count: 2,
      confirmLabel: 'Lock in Nominations',
      meta: (id) => metaLine(id),
    });
    applyNominations(g, PLAYER_ID, nominees);
    sting('reveal');
    await cinematicWait({
      kicker: 'Nomination Ceremony',
      title: `You nominated ${nominees.map((n) => nameOf(g, n)).join(' and ')}.`,
      bodyHtml: `<p class="muted">The house heard it. The nominees felt it. Expect visitors.</p>`,
    });
  } else {
    nominees = decideNominations(g, g.hoh);
    applyNominations(g, g.hoh, nominees);
    const speech = await npcSpeech(g, g.hoh, 'nomination', { nominees });
    sting('reveal');
    await cinematicWait({
      kicker: 'Nomination Ceremony',
      title: `${nameOf(g, g.hoh)} nominates ${nominees.map((n) => nameOf(g, n)).join(' and ')}${nominees.includes(PLAYER_ID) ? ' — including YOU' : ''}.`,
      quote: `"${speech}"`,
      bodyHtml: nominees.includes(PLAYER_ID)
        ? `<p class="muted">You're on the block. Win the veto, or start campaigning.</p>`
        : `<p class="muted">The veto can still change everything.</p>`,
    });
  }
  g.phase = 'social_veto';
}

function metaLine(id) {
  const grudges = g.memory[id]?.grudges.filter((x) => x.againstId === PLAYER_ID).length || 0;
  const promised = g.promises.some((p) => p.status === 'open' && p.from === PLAYER_ID && p.to === id);
  const bits = [];
  if (promised) bits.push('you promised them');
  if (grudges) bits.push(`${grudges} grudge${grudges > 1 ? 's' : ''}`);
  return bits.join(' · ') || g.houseguests.find((h) => h.id === id).job;
}

// ---------- Veto ----------

async function runVetoComp() {
  g.phase = 'veto_comp';
  refresh();
  setMoodForPhase();
  const players = vetoPlayers(g);
  const type = randomCompType();
  const playerIn = players.includes(PLAYER_ID);

  await cinematicWait({
    kicker: 'Power of Veto',
    title: COMP_NAMES[type],
    bodyHtml: `<p>Playing: ${players.map((p) => nameOf(g, p)).join(', ')}</p><p class="muted">${playerIn ? 'You drew a spot. Play for the gold.' : 'You were not drawn. Watch and pray.'}</p>`,
    continueLabel: playerIn ? 'Compete!' : 'Watch the Comp',
  });

  let playerScore = 0;
  if (playerIn) playerScore = await runComp(type, overlayRoot);
  const notPlaying = activeIds(g).filter((id) => !players.includes(id));
  const { winner, scores } = resolveComp(g, playerScore, { excludeIds: notPlaying, playerPlays: playerIn });
  g.vetoHolder = winner;
  g.compHistory.push({ week: g.week, type: 'veto', winner, scores });
  logEvent(g, 'veto_win', `${nameOf(g, winner)} won the Power of Veto.`, [winner]);
  sting(winner === PLAYER_ID ? 'win' : 'reveal');
  resultMood(winner);

  const holderIsYou = winner === PLAYER_ID;
  await cinematicWait({
    kicker: 'Veto Results',
    title: `${nameOf(g, winner)} wins the Power of Veto!`,
    bodyHtml: `<p>${Object.entries(scores).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]).map(([id, s]) => `${id === winner ? '🛡️ ' : ''}${nameOf(g, id)} — ${Math.round(s)}`).join('<br>')}</p>` +
      (holderIsYou
        ? `<p class="muted">The house will come lobbying before you decide. Go work the room, then hold the ceremony.</p>`
        : `<p class="muted">Time to get in ${nameOf(g, winner)}'s ear before the ceremony.</p>`),
  });

  // Social window: lobby the veto holder before the ceremony.
  g.phase = 'veto_lobby';
}

async function runVetoCeremony() {
  g.phase = 'veto_ceremony';
  refresh();
  setMoodForPhase();
  stageOn();
  const holder = g.vetoHolder;

  if (holder === PLAYER_ID) {
    // Final 4: saving someone else would put YOU up as the only replacement —
    // unless you're the HoH (the HoH can never be nominated).
    const finalFourTrap = activeIds(g).length <= 4 && !g.nominees.includes(PLAYER_ID) && g.hoh !== PLAYER_ID;
    const choice = await new Promise((resolve) => {
      const c = cinematic({
        kicker: 'Veto Ceremony',
        title: 'You hold the Power of Veto',
        bodyHtml: `<p>On the block: <b>${g.nominees.map((n) => nameOf(g, n)).join('</b> and <b>')}</b>.</p><p class="muted">${finalFourTrap ? 'With four left, saving a nominee would put YOU on the block as the only replacement.' : "Use it, and the HoH names a replacement. Don't, and the nominations stay."}</p>`,
      });
      const acts = [
        ...(finalFourTrap ? [] : g.nominees.filter((n) => n !== PLAYER_ID).map((n) => ({
          label: `Save ${nameOf(g, n)}`,
          style: 'primary',
          onClick: () => { c.close(); resolve({ use: true, savedId: n }); },
        }))),
        ...(g.nominees.includes(PLAYER_ID)
          ? [{ label: 'Save MYSELF', style: 'gold', onClick: () => { c.close(); resolve({ use: true, savedId: PLAYER_ID }); } }]
          : []),
        { label: 'Do not use the Veto', style: 'danger', onClick: () => { c.close(); resolve({ use: false }); } },
      ];
      c.setActions(acts);
    });

    if (choice.use) {
      applyVetoSave(g, holder, choice.savedId);
      sting('reveal');
      await cinematicWait({
        kicker: 'Veto Ceremony',
        title: `You used the Veto on ${choice.savedId === PLAYER_ID ? 'yourself' : nameOf(g, choice.savedId)}.`,
        bodyHtml: g.hoh === PLAYER_ID
          ? `<p class="muted">Now you must name a replacement — but the house gets one last scramble first.</p>`
          : `<p class="muted"><b>${nameOf(g, g.hoh)}</b> must name a replacement. Expect a scramble.</p>`,
      });
      startRenomWatch(holder, choice.savedId);
      return;
    }
    applyVeto(g, holder, false);
    await cinematicWait({ kicker: 'Veto Ceremony', title: 'You kept the nominations the same.', bodyHtml: `<p class="muted">Two people just took notes.</p>` });
  } else {
    const d = decideVetoUse(g, holder);
    if (d.use) {
      const speech = await npcSpeech(g, holder, 'veto_use', { saved: d.savedId });
      applyVetoSave(g, holder, d.savedId);
      sting('reveal');
      await cinematicWait({
        kicker: 'Veto Ceremony',
        title: `${nameOf(g, holder)} used the Veto on ${d.savedId === holder ? 'themselves' : nameOf(g, d.savedId)}!`,
        quote: `"${speech}"`,
        bodyHtml: g.hoh === PLAYER_ID
          ? `<p class="muted">As HoH, you'll name the replacement — after the house makes its case.</p>`
          : `<p class="muted"><b>${nameOf(g, g.hoh)}</b> must now name a replacement.</p>`,
      });
      startRenomWatch(holder, d.savedId);
      return;
    }
    const speech = await npcSpeech(g, holder, 'veto_nouse');
    applyVeto(g, holder, false);
    await cinematicWait({
      kicker: 'Veto Ceremony',
      title: `${nameOf(g, holder)} did NOT use the Power of Veto.`,
      quote: `"${speech}"`,
    });
  }
  g.phase = 'campaigning';
}

// Social window after a veto is used, before the replacement is named.
function startRenomWatch(holder, savedId) {
  g.pendingRenom = { holder, savedId };
  g.phase = 'renom_watch';
}

async function runRenomCeremony() {
  const { holder, savedId } = g.pendingRenom || {};
  g.phase = 'veto_ceremony';
  refresh();
  stageOn();
  let replacement;
  if (g.hoh === PLAYER_ID) {
    [replacement] = await pickHouseguests(g, {
      kicker: 'Replacement Nominee',
      title: 'Name the replacement nominee',
      bodyHtml: `<p class="muted">${nameOf(g, savedId)} is safe. Someone has to take that seat.</p>`,
      ids: activeNpcIds(g).filter((id) => !g.nominees.includes(id) && id !== savedId && id !== g.hoh),
      count: 1,
      confirmLabel: 'Confirm Replacement',
      meta: (id) => metaLine(id),
    });
  } else {
    replacement = decideReplacement(g, g.hoh, [...g.nominees, savedId, holder]);
  }
  applyReplacement(g, replacement);
  g.pendingRenom = null;
  sting('reveal');
  await cinematicWait({
    kicker: 'Replacement Nominee',
    title: `${nameOf(g, replacement)}${replacement === PLAYER_ID ? ' (YOU)' : ''} ${replacement === PLAYER_ID ? 'take' : 'takes'} the seat.`,
    bodyHtml: `<p>Final nominees: <b>${g.nominees.map((n) => nameOf(g, n)).join('</b> and <b>')}</b>${g.hoh !== PLAYER_ID ? `, courtesy of ${nameOf(g, g.hoh)}` : ''}.</p>`,
  });
  g.phase = 'campaigning';
}

// ---------- Eviction ----------

async function runEviction() {
  g.phase = 'eviction';
  refresh();
  setMoodForPhase();
  stageOn();
  const [n1, n2] = g.nominees;
  const playerVotes = !g.nominees.includes(PLAYER_ID) && g.hoh !== PLAYER_ID;

  let playerVote = null;
  if (playerVotes) {
    [playerVote] = await pickHouseguests(g, {
      kicker: 'Live Eviction',
      title: 'Cast your vote to EVICT',
      bodyHtml: `<p class="muted">Both nominees will hear how the votes fell. Jurors remember who wrote their name down.</p>`,
      ids: [n1, n2],
      count: 1,
      confirmLabel: 'Cast Vote',
      meta: (id) => metaLine(id),
    });
  }

  let { votes, evicted, tally, tiedBrokenByHoh } = resolveEviction(g, playerVote);
  g.voteHistory.push({ week: g.week, votes: { ...votes }, tally: { ...tally } });

  if (tiedBrokenByHoh && evicted === null) {
    // Player is HoH and must break the tie
    [evicted] = await pickHouseguests(g, {
      kicker: 'Live Eviction',
      title: `It's a TIE. As HoH, you decide.`,
      bodyHtml: `<p>${tally[n1]} votes ${nameOf(g, n1)}, ${tally[n2]} votes ${nameOf(g, n2)}.</p><p class="muted">This one is entirely, publicly, on you.</p>`,
      ids: [n1, n2],
      count: 1,
      confirmLabel: 'Evict',
    });
    votes = { ...votes, [PLAYER_ID + '_tiebreak']: evicted };
  }

  // Reveal votes one by one
  await revealEvictionVotes(votes, n1, n2);
  sting('reveal');
  const goodbyeQuote = evicted !== PLAYER_ID ? await npcSpeech(g, evicted, 'eviction_goodbye') : null;

  applyEviction(g, evicted, Object.fromEntries(Object.entries(votes).filter(([v]) => !v.endsWith('_tiebreak'))));

  await cinematicWait({
    kicker: 'Live Eviction',
    title: `By a vote of ${tally[evicted]} to ${tally[evicted === n1 ? n2 : n1]}${tiedBrokenByHoh ? ' (tie broken by HoH)' : ''}...`,
    bodyHtml: `<h2>${nameOf(g, evicted)}, you have been evicted.</h2>` +
      (goodbyeQuote ? `<div class="quote">"${goodbyeQuote}"</div>` : '') +
      `<p class="muted">${nameOf(g, evicted)} heads to the jury house — and remembers everything.</p>`,
    continueLabel: evicted === PLAYER_ID ? 'Face the Music' : 'Continue',
  });

  stageOff();
  if (evicted === PLAYER_ID) return continueAsJuror();

  world.removeNpc(evicted);

  if (activeIds(g).length <= 3) {
    g.phase = 'final3';
    await runFinalThree();
  } else {
    nextPhase(g); // -> week_intro (increments week)
    weekIntro();
  }
}

async function continueAsJuror() {
  sting('lose');
  const place = getOrdinal(playerPlacement(g));
  await cinematicWait({
    kicker: 'Jury House',
    title: `You were evicted in ${place} place.`,
    bodyHtml: `<p>Your game for the money is over, but your season is not. You join the jury and will question the Final 2 before casting a vote.</p>
      <p class="muted">The remaining houseguests will play out the rest of the season without you.</p>`,
    continueLabel: 'Watch the Rest Unfold',
  });

  simulateNpcSeasonToFinalThree();
  if (activeIds(g).length <= 2) await runFinale();
  else await runFinalThree();
}

function simulateNpcSeasonToFinalThree() {
  while (activeIds(g).length > 3) {
    g.phase = 'hoh_comp';
    const outgoing = g.lastHoh && !g.evicted.includes(g.lastHoh) ? g.lastHoh : null;
    const hoh = resolveComp(g, 0, { excludeIds: outgoing ? [outgoing] : [], playerPlays: false });
    g.hoh = hoh.winner;
    g.compHistory.push({ week: g.week, type: 'hoh', winner: hoh.winner, scores: hoh.scores });
    logEvent(g, 'hoh', `${nameOf(g, hoh.winner)} won HoH.`, [hoh.winner]);

    g.phase = 'nominations';
    applyNominations(g, g.hoh, decideNominations(g, g.hoh));

    g.phase = 'veto_comp';
    const vp = vetoPlayers(g);
    const notPlaying = activeIds(g).filter((id) => !vp.includes(id));
    const veto = resolveComp(g, 0, { excludeIds: notPlaying, playerPlays: false });
    g.vetoHolder = veto.winner;
    g.compHistory.push({ week: g.week, type: 'veto', winner: veto.winner, scores: veto.scores });
    const d = decideVetoUse(g, g.vetoHolder);
    if (d.use) {
      const replacement = decideReplacement(g, g.hoh, [...g.nominees, d.savedId, g.vetoHolder]);
      applyVeto(g, g.vetoHolder, true, d.savedId, replacement);
    } else {
      applyVeto(g, g.vetoHolder, false);
    }

    g.phase = 'eviction';
    const { votes, evicted, tally } = resolveEviction(g, null);
    g.voteHistory.push({ week: g.week, votes: { ...votes }, tally: { ...tally } });
    applyEviction(g, evicted, votes);
    world.removeNpc(evicted);
    nextPhase(g);
  }
  refresh();
}

async function showAnalysis(stats) {
  const c = cinematic({
    kicker: 'Post-Game Analysis',
    title: 'The analyst reviews the tape...',
    bodyHtml: `<p class="muted">Reading every week of your season.</p>`,
  });
  let text = stats.analysis;
  if (!text) {
    text = await postGameAnalysis(g, stats);
    stats.analysis = text;
    archiveSeason(stats); // keep it with the season record
  }
  c.card.querySelector('div').innerHTML = text
    .split(/\n+/)
    .map((p) => `<p style="text-align:left">${p}</p>`)
    .join('');
  c.card.querySelector('h2').textContent = '🧠 Your Season, Diagnosed';
  c.setActions([{ label: 'Close', style: 'primary', onClick: () => c.close() }]);
}

function getOrdinal(n) {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// ---------- Final 3 ----------

async function runFinalThree() {
  refresh();
  setMoodForPhase();
  const three = activeIds(g);
  const playerActive = three.includes(PLAYER_ID);
  await cinematicWait({
    kicker: 'Final 3',
    title: 'Three remain. One final HoH.',
    bodyHtml: `<p>${three.map((id) => nameOf(g, id)).join(' · ')}</p><p class="muted">The final Head of Household chooses who to take to the end — and who to send to the jury they'll face.</p>`,
    continueLabel: playerActive ? 'Play the Final HoH' : 'Watch the Final HoH',
  });

  g.phase = 'final_hoh';
  refresh();
  setMood('comp');
  let winner, scores;
  if (playerActive) {
    const type = randomCompType();
    const playerScore = await runComp(type, overlayRoot);
    ({ winner, scores } = resolveComp(g, playerScore, { excludeIds: [] }));
  } else {
    ({ winner, scores } = resolveComp(g, 0, { excludeIds: [], playerPlays: false }));
  }
  g.hoh = winner;
  logEvent(g, 'final_hoh', `${nameOf(g, winner)} won the Final HoH.`, [winner]);
  sting(winner === PLAYER_ID ? 'win' : 'reveal');
  resultMood(winner);

  let cut;
  if (winner === PLAYER_ID) {
    [cut] = await pickHouseguests(g, {
      kicker: 'Final HoH',
      title: 'You won the Final HoH. Evict one houseguest.',
      bodyHtml: `<p class="muted">Whoever you cut becomes the 7th juror. Choose who you can beat.</p>`,
      ids: three.filter((id) => id !== PLAYER_ID),
      count: 1,
      confirmLabel: 'Evict',
      meta: (id) => metaLine(id),
    });
  } else {
    const others = three.filter((id) => id !== winner);
    // Winner cuts the bigger threat-to-win: uses evictionDesire between the two
    cut = evictionDesire(g, winner, others[0], others[1]) >= 0 ? others[0] : others[1];
  }

  recordFinalCut(winner, cut);
  const goodbye = cut !== PLAYER_ID ? await npcSpeech(g, cut, 'eviction_goodbye') : null;
  applyEviction(g, cut, {});
  world.removeNpc(cut);

  await cinematicWait({
    kicker: 'Final Eviction',
    title: `${nameOf(g, winner)} evicts ${cut === PLAYER_ID ? 'YOU' : nameOf(g, cut)}.`,
    quote: goodbye ? `"${goodbye}"` : null,
    bodyHtml: `<p class="muted">${nameOf(g, cut)} becomes the final member of the jury.</p>`,
    continueLabel: cut === PLAYER_ID ? 'Join the Jury' : 'To the Finale',
  });

  await runFinale();
}

function recordFinalCut(winner, cut) {
  if (cut !== PLAYER_ID && g.memory[cut]) {
    g.memory[cut].grudges.push({
      againstId: winner,
      reason: 'cut me at the Final 3',
      week: g.week,
      severity: 3,
    });
  }
  logEvent(g, 'final_cut', `${nameOf(g, winner)} evicted ${nameOf(g, cut)} at the Final 3.`, [winner, cut]);
}

// ---------- Finale: Jury Q&A + vote ----------

async function runFinale() {
  g.phase = 'finale';
  refresh();
  setMood('finale');
  const { finalists, jurors, playerRole } = buildFinaleContext(g);
  const playerIsFinalist = playerRole === 'finalist';
  const [f1, f2] = finalists;
  // Any promise still standing between the finalists was honored to the end.
  for (const p of g.promises) {
    if (p.status === 'open' && p.kind !== 'info') p.status = 'kept';
  }

  await cinematicWait({
    kicker: 'The Finale',
    title: `Final 2: ${finalistName(f1)} and ${finalistName(f2)}.`,
    bodyHtml: playerIsFinalist
      ? `<p>The jury — ${jurors.map((j) => nameOf(g, j)).join(', ')} — will question you both, then vote.</p><p class="muted">They remember every promise, every vote, every betrayal. Answer for your game.</p>`
      : `<p>The jury — ${jurors.map((j) => nameOf(g, j)).join(', ')} — will question the Final 2, then vote.</p><p class="muted">You are on the jury now. Your question and vote still matter.</p>`,
    continueLabel: playerIsFinalist ? 'Face the Jury' : 'Begin Jury Questioning',
  });

  // The finale is a two-shot: the finalists in the living room, on the wide
  // ceremony camera. Left alone, the camera kept following wherever the
  // player's avatar had last been standing, at whatever zoom they had left it.
  world.clearFocus();
  world.beginStage(finalists);

  // ---- Everything the jury will say is prepared in the background -----------
  // Each question, answer and vote is an AI call plus its fact-check. Done one
  // at a time, in order, that was a wait before every single card and a long
  // silence before the votes. They are started now, a few at a time, and each
  // card simply waits for its own piece — usually already there by the time
  // you have read the one before it.
  const run = taskPool(3);
  const npcJurors = jurors.filter((j) => !(j === PLAYER_ID && !playerIsFinalist));
  const questionOf = {}, answerOf = {}, voteOf = {};
  for (const j of npcJurors) {
    questionOf[j] = run(() => jurorQuestion(g, j, finalists));
    for (const f of finalists) {
      if (f === PLAYER_ID) continue;
      answerOf[`${j}:${f}`] = questionOf[j].then((q) => run(() => opponentJuryAnswer(g, f, j, f === f1 ? q.questionForF1 : q.questionForF2)));
    }
  }

  const qaByJuror = {};
  for (const j of jurors) {
    const jHg = g.houseguests.find((h) => h.id === j);
    const lastJuror = jurors.indexOf(j) === jurors.length - 1;

    if (j === PLAYER_ID && !playerIsFinalist) {
      const question = await cinematicTextInput({
        kicker: 'Your Jury Question',
        title: `Ask ${nameOf(g, f1)} and ${nameOf(g, f2)} one question`,
        placeholder: 'Example: Explain the move you made that deserves my vote...',
        submitLabel: 'Ask the Final 2',
      });
      const [f1Answer, f2Answer] = await waitingCard(
        Promise.all([opponentJuryAnswer(g, f1, PLAYER_ID, question), opponentJuryAnswer(g, f2, PLAYER_ID, question)]),
        'Your Jury Question', 'The Final 2 consider their answers…');
      speak(f1Answer, f1, g.houseguests.find((h) => h.id === f1)?.gender);
      speak(f2Answer, f2, g.houseguests.find((h) => h.id === f2)?.gender);
      await cinematicWait({
        kicker: 'Your Jury Question',
        title: 'The Final 2 answer you',
        quote: `"${question}"`,
        bodyHtml: `<p><b>${nameOf(g, f1)}:</b> "${f1Answer}"</p><p><b>${nameOf(g, f2)}:</b> "${f2Answer}"</p>`,
        continueLabel: lastJuror ? 'The Jury Votes' : 'Next Juror',
      });
      stopSpeaking();
      qaByJuror[j] = { questionForF1: question, questionForF2: question, f1Answer, f2Answer };
      saveGame(g);
      continue;
    }

    const q = await waitingCard(questionOf[j], `Juror: ${nameOf(g, j)}`, `${nameOf(g, j)} stands to speak…`);
    const answers = {};
    for (const f of finalists) {
      const question = f === f1 ? q.questionForF1 : q.questionForF2;
      const last = f === f2;
      // Whatever is spoken belongs to the card on screen: it starts when the
      // card appears and is cut when the card goes. An answer used to be
      // queued after its card had closed, so it played over the next juror.
      if (f === PLAYER_ID) {
        speak(question, j, jHg?.gender);
        answers[f] = await cinematicTextInput({
          kicker: `Juror: ${nameOf(g, j)} (${q.toneNote || 'measured'})`,
          title: `${nameOf(g, j)} asks you:`,
          quote: `"${question}"`,
          placeholder: 'Own your game. This answer decides a vote...',
          submitLabel: 'Deliver Answer',
        });
      } else {
        const answer = await waitingCard(answerOf[`${j}:${f}`], `Juror: ${nameOf(g, j)}`, `${nameOf(g, f)} considers the question…`);
        answers[f] = answer;
        speak(question, j, jHg?.gender);
        speak(answer, f, g.houseguests.find((h) => h.id === f)?.gender);
        await cinematicWait({
          kicker: `Juror: ${nameOf(g, j)}`,
          title: `${nameOf(g, j)} ${f === f1 ? 'asks' : 'turns to'} ${nameOf(g, f)}${f === f1 ? ':' : ':'}`,
          quote: `"${question}"`,
          bodyHtml: `<p><b>${nameOf(g, f)}:</b> "${answer}"</p>`,
          continueLabel: !last ? 'Next Answer' : lastJuror ? 'The Jury Votes' : 'Next Juror',
        });
      }
      stopSpeaking();
    }
    qaByJuror[j] = { questionForF1: q.questionForF1, questionForF2: q.questionForF2, f1Answer: answers[f1], f2Answer: answers[f2] };
    // This juror has heard both answers: they can make up their mind while
    // the next one is still asking.
    voteOf[j] = run(() => jurorVote(g, j, finalists, qaByJuror[j]));
    saveGame(g);
  }
  stopSpeaking();

  // Votes
  const votes = [];
  for (const j of jurors) {
    if (j === PLAYER_ID && !playerIsFinalist) {
      const [vote] = await pickHouseguests(g, {
        kicker: 'Jury Vote',
        title: 'Cast your vote for the winner',
        bodyHtml: '<p class="muted">You are voting for the finalist you want to win Big Brother.</p>',
        ids: finalists,
        count: 1,
        confirmLabel: 'Lock Vote',
        meta: (id) => `${nameOf(g, id)} - finalist`,
      });
      votes.push({ juror: j, vote, reasoning: `My vote is for ${nameOf(g, vote)}. They gave me the better answer and earned the win from where I sat.` });
    }
  }
  const cast = await waitingCard(Promise.all(npcJurors.map((j) => voteOf[j])), 'The Jury Votes', 'The jurors lock in their keys…');
  npcJurors.forEach((j, i) => votes.push({ juror: j, ...cast[i] }));
  votes.sort((a, b) => jurors.indexOf(a.juror) - jurors.indexOf(b.juror));
  g.finale = { finalists, qa: qaByJuror, votes };
  saveGame(g);

  // Reveal one by one
  await revealJuryVotes(votes, finalists);
}

// Run at most `n` async jobs at once. The jury's lines are prepared in the
// background; all at once they would blow through the server's per-minute
// limit and every one past it would fall to the offline writer.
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

// Await something that is being prepared. If it is not ready almost at once,
// say so on a card instead of leaving a frozen screen.
async function waitingCard(promise, kicker, title) {
  let card = null;
  const timer = setTimeout(() => {
    card = cinematic({ kicker, title, bodyHtml: '<p class="muted">One moment.</p>' });
  }, 450);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    if (card) card.close();
  }
}

function revealJuryVotes(votes, finalists) {
  return new Promise((resolve) => {
    setMood('tension');
    const need = Math.floor(votes.length / 2) + 1;
    const c = cinematic({
      kicker: 'The Jury Votes',
      title: `First to ${need} keys wins Big Brother.`,
      bodyHtml: `<div class="jury-tally">${finalists.map((id, i) => `<div class="t" id="tally-${i}">${finalistName(id)}: 0</div>`).join('')}</div><div id="reveal-status"></div><div id="vote-cards"></div>`,
    });
    const cards = c.card.querySelector('#vote-cards');
    const statusEl = c.card.querySelector('#reveal-status');
    const counts = Object.fromEntries(finalists.map((id) => [id, 0]));
    let i = 0, decided = false, busyKey = false;

    function preLine() {
      const nums = finalists.map((id) => counts[id]);
      if (nums.every((n) => n === need - 1)) return `${nums.join('-')}. It all comes down to this key.`;
      if (nums.some((n) => n === need - 1)) return 'This key could seal it...';
      if (votes.length - i === 1) return 'The final key.';
      return '';
    }

    function next() {
      if (busyKey) return;
      if (i >= votes.length) return finish();
      busyKey = true;
      c.setActions([]);
      statusEl.textContent = preLine();
      const v = votes[i++];
      sting('reveal');
      const hg = g.houseguests.find((h) => h.id === v.juror);
      const card = document.createElement('div');
      card.className = 'jury-vote-card';
      card.innerHTML = `<span class="dot" style="background:#${hg.color.toString(16).padStart(6, '0')}"></span>
        <div><b>${hg.name}</b><div class="r">"${v.reasoning}"</div>
        <div class="key-line">votes for <b class="key-vote">…</b></div></div>`;
      cards.append(card);
      cards.scrollTop = cards.scrollHeight;
      speak(v.reasoning, v.juror, hg.gender);

      setTimeout(() => {
        card.querySelector('.key-vote').textContent = finalistVoteName(v.vote);
        card.classList.add('revealed');
        counts[v.vote]++;
        for (const [idx, id] of finalists.entries()) {
          const tallyEl = c.card.querySelector(`#tally-${idx}`);
          tallyEl.textContent = `${finalistName(id)}: ${counts[id]}`;
          tallyEl.classList.toggle('lead', counts[id] === Math.max(...Object.values(counts)));
        }

        const currentWinner = winnerFromJuryVotes(finalists, votes.slice(0, i));
        if (!decided && counts[currentWinner] >= need) {
          decided = true;
          sting(currentWinner === PLAYER_ID ? 'win' : 'reveal');
          statusEl.textContent = `That's ${need}. ${finalistName(currentWinner)} has won Big Brother!`;
        } else if (!decided) {
          const nums = Object.values(counts);
          statusEl.textContent = nums.every((n) => n === nums[0]) ? `Tied at ${nums.join('-')}.` : '';
        }

        busyKey = false;
        c.setActions([{
          label: i >= votes.length ? 'Crown the Winner' : decided ? 'Reveal the Remaining Keys' : 'Pull the Next Key',
          style: 'gold',
          onClick: next,
        }]);
      }, 1300);
    }

    function finish() {
      setTimeout(() => {
        c.close();
        showWinner(winnerFromJuryVotes(finalists, votes), countJuryVotes(finalists, votes), finalists, votes);
        resolve();
      }, 400);
    }

    c.setActions([{ label: 'Pull the First Key', style: 'gold', onClick: next }]);
  });
}

function showWinner(winner, counts, finalists, juryVoteList = []) {
  world.endStage();
  stopMusic();
  const playerIsFinalist = finalists.includes(PLAYER_ID);
  const won = winner === PLAYER_ID;
  sting(won ? 'win' : 'reveal');
  if (g.settings.musicOn) setMood(won ? 'victory' : 'finale');
  if (won) confetti();

  const [f1, f2] = finalists;
  const f1Votes = counts[f1] || 0;
  const f2Votes = counts[f2] || 0;
  const loser = finalists.find((id) => id !== winner);
  const playerOpponent = finalists.find((id) => id !== PLAYER_ID);

  const stats = buildSeasonStats(g, playerIsFinalist ? {
    result: won ? 'winner' : 'runner-up',
    place: won ? '1st' : '2nd',
    tally: { you: counts[PLAYER_ID] || 0, opp: counts[playerOpponent] || 0, oppName: nameOf(g, playerOpponent) },
    juryVotes: juryVoteList.map((v) => {
      const hg = g.houseguests.find((h) => h.id === v.juror);
      return {
        name: hg.name,
        color: '#' + hg.color.toString(16).padStart(6, '0'),
        vote: v.vote === PLAYER_ID ? 'you' : nameOf(g, v.vote),
        reasoning: v.reasoning,
      };
    }),
  } : {
    result: 'evicted',
    place: getOrdinal(playerPlacement(g)),
  });
  archiveSeason(stats);
  // The finished season stays exportable after New Season clears the save.
  g.finale = { ...(g.finale || { finalists, votes: juryVoteList }), winner };
  saveGame(g);
  const recordText = buildSeasonRecord(g, { version: __APP_VERSION__ });
  keepLastRecord(recordText, recordFilename(g));

  const c = cinematic({
    kicker: 'Season Finale',
    title: playerIsFinalist
      ? (won
        ? `🏆 By a vote of ${counts[PLAYER_ID] || 0}–${counts[loser] || 0}, YOU are the winner of Big Brother!`
        : `By a vote of ${counts[winner] || 0}–${counts[PLAYER_ID] || 0}, ${nameOf(g, winner)} wins Big Brother.`)
      : `By a vote of ${counts[winner] || 0}–${counts[loser] || 0}, ${nameOf(g, winner)} wins Big Brother.`,
    bodyHtml: playerIsFinalist
      ? (won
        ? `<p>$750,000. The jury respected your game — promises kept: ${g.promises.filter((p) => p.from === PLAYER_ID && p.status === 'kept').length}, promises broken: ${g.promises.filter((p) => p.from === PLAYER_ID && p.status === 'broken').length}.</p>`
        : `<p>Second place, $75,000. The jury had their reasons — ${counts[winner] || 0} of them.</p><p class="muted">Promises broken: ${g.promises.filter((p) => p.from === PLAYER_ID && p.status === 'broken').length}. The jury remembered.</p>`)
      : `<p>You finished ${getOrdinal(playerPlacement(g))}, joined the jury, questioned the Final 2, and cast your vote.</p><p class="muted">Final tally: ${nameOf(g, f1)} ${f1Votes}, ${nameOf(g, f2)} ${f2Votes}.</p>`,
  });
  c.setActions([
    { label: '📊 Season Stats', style: 'primary', onClick: () => showStatsPage(stats) },
    { label: '🧠 Post-Game Analysis', style: 'primary', onClick: () => showAnalysis(stats) },
    { label: 'Export season', style: 'primary', onClick: () => showExport(recordText, recordFilename(g)) },
    { label: 'New Season', style: 'gold', onClick: () => { clearSave(); location.reload(); } },
  ]);
}

function finalistName(id) {
  return id === PLAYER_ID ? 'You' : nameOf(g, id);
}

function finalistVoteName(id) {
  return id === PLAYER_ID ? 'YOU' : nameOf(g, id);
}

// Start one render loop for both the title backdrop and the active season.
startAnimation();
