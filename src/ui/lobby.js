// Multiplayer lobby UI (Phase 1): host/join entry, seat claiming, room code,
// host controls. Renders live from server state broadcasts.

import { el } from './ui.js';
import { Room, makeRoomCode, normalizeCode, getRecentRooms, rememberRoom, forgetRoom } from '../net/room.js';

function colorHex(c) {
  return '#' + (c || 0xffffff).toString(16).padStart(6, '0');
}

// "2m ago", "3h ago", "5d ago" — coarse enough that we don't need a library.
function relativeTime(ts) {
  const mins = Math.max(1, Math.round((Date.now() - ts) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

// Entry: choose Host or Join. Your name is chosen per-houseguest when you
// claim a seat in the lobby (see the seat card's rename box), not up front —
// there's no separate "account name" anymore.
export function showMultiplayerEntry({ onEnter, onBack }) {
  const wrap = el('div', 'title-screen');
  const card = el('div', 'title-card');
  card.append(el('span', 'brand-eye lobby-eye'));
  card.append(el('h1', '', 'PLAY <span>ONLINE</span>'));
  card.append(el('div', 'tag', 'Host a house, or join with a code.'));

  const codeInput = el('input');
  codeInput.placeholder = 'Room code (to join)';
  codeInput.maxLength = 10;
  codeInput.style.textTransform = 'uppercase';
  card.append(codeInput);

  const status = el('div', 'keynote', 'Enter a room code to join, or host a new house.');
  card.append(status);

  // Quick-rejoin: rooms you've been in before, one click instead of retyping
  // the code — the thing you actually want right after "Leave Room".
  const recent = getRecentRooms();
  if (recent.length) {
    card.append(el('div', 'recent-rooms-label', 'Rejoin a recent session:'));
    const recentBox = el('div', 'recent-rooms');
    for (const r of recent) {
      const row = el('div', 'recent-room-row');
      const btn = el('button', 'bb sm', `${r.code} · ${relativeTime(r.lastSeen)}`);
      btn.onclick = () => begin(r.code);
      const forget = el('button', 'bb sm recent-room-forget', '✕');
      forget.title = 'Remove from this list';
      forget.onclick = (e) => {
        e.stopPropagation();
        forgetRoom(r.code);
        row.remove();
        if (!recentBox.childElementCount) {
          recentBox.previousElementSibling?.remove();
          recentBox.remove();
        }
      };
      row.append(btn, forget);
      recentBox.append(row);
    }
    card.append(recentBox);
  }

  const row = el('div', 'cine-actions');
  const hostBtn = el('button', 'bb gold', '＋ Host New House');
  const joinBtn = el('button', 'bb primary', '→ Join with Code');
  const backBtn = el('button', 'bb', '← Back');
  row.append(hostBtn, joinBtn, backBtn);
  card.append(row);
  wrap.append(card);
  document.body.append(wrap);

  function begin(code) {
    status.textContent = 'Connecting…';
    const room = new Room();
    let entered = false;
    room.onState = (state) => {
      if (!entered) {
        entered = true;
        rememberRoom(code);
        wrap.remove();
        onEnter(room, state);
      }
    };
    room.onClose = () => {
      if (!entered) status.innerHTML = '<span style="color:#ff8f8f">Could not connect. Is the server running?</span>';
    };
    room.connect(code);
  }

  hostBtn.onclick = () => begin(makeRoomCode());
  joinBtn.onclick = () => {
    const raw = codeInput.value.trim();
    if (!raw) {
      status.innerHTML = '<span style="color:#ff8f8f">Enter a room code to join.</span>';
      return;
    }
    begin(normalizeCode(raw));
  };
  backBtn.onclick = () => {
    wrap.remove();
    onBack && onBack();
  };
}

// The live lobby. Re-renders on every server state push.
export function showLobby(room, initialState, { onStart, onLeave }) {
  // A player can connect (or reconnect) after the season has already
  // started — e.g. a friend joining mid-week. The seat-claim grid below only
  // makes sense pre-season (claimSeat is server-rejected once phase !==
  // 'lobby'), so route straight into the game instead of showing a lobby
  // screen whose "Claim" buttons silently do nothing. Once there, they land
  // as a spectator with "Take Over a Houseguest" (claimLiveSeat), the actual
  // mid-season claim path.
  if (initialState.phase === 'playing') {
    onStart && onStart(initialState);
    return;
  }

  const wrap = el('div', 'title-screen');
  wrap.id = 'lobby-screen';
  const card = el('div', 'title-card lobby-card');
  wrap.append(card);
  document.body.append(wrap);

  function render(state) {
    const isHost = !!state.isHost;
    const mySeat = state.mySeatId || null;
    const seated = Object.values(state.seats).filter((s) => s.occupied);

    card.innerHTML = '';
    card.append(el('span', 'brand-eye lobby-eye'));
    const code = el('div', 'lobby-code', `ROOM CODE: <b>${state.code}</b>`);
    card.append(code);

    // Copy-invite: puts a ready-to-paste message on the clipboard.
    const gameUrl = location.href.split('#')[0].split('?')[0];
    const invite = `Join my Big Brother house! 👁️\nGo to ${gameUrl}\nTap "Play with friends" and enter room code: ${state.code}`;
    const inviteBtn = el('button', 'bb primary sm', '📋 Copy Invite');
    inviteBtn.style.margin = '4px auto 0';
    inviteBtn.onclick = async () => {
      let ok = false;
      try {
        await navigator.clipboard.writeText(invite);
        ok = true;
      } catch {
        // Fallback for browsers/contexts without the async clipboard API
        const ta = document.createElement('textarea');
        ta.value = invite;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.append(ta);
        ta.select();
        try { ok = document.execCommand('copy'); } catch {}
        ta.remove();
      }
      inviteBtn.textContent = ok ? '✓ Invite Copied!' : '⚠ Copy failed — code above';
      setTimeout(() => (inviteBtn.textContent = '📋 Copy Invite'), 2200);
    };
    card.append(inviteBtn);

    card.append(el('div', 'tag', `${seated.length}/9 seats claimed · share the code to invite`));

    const grid = el('div', 'seat-grid');
    for (const seat of Object.values(state.seats)) {
      const mine = !!seat.mine;
      const occupied = !!seat.occupied;
      const s = el('div', 'seat-card' + (occupied ? ' taken' : '') + (mine ? ' mine' : ''));
      const dot = el('span', 'dot', '');
      dot.style.background = colorHex(seat.color);
      const head = el('div', 'seat-head');
      head.append(dot, el('span', 'seat-name', seat.occupantName || seat.name));
      s.append(head);
      s.append(el('div', 'seat-sub', occupied ? (mine ? '⭐ You' : '🧑 Human') : '🤖 AI if unclaimed'));
      if (!occupied && !mySeat) {
        const claim = el('button', 'bb primary sm', 'Claim');
        claim.onclick = () => room.claimSeat(seat.id);
        s.append(claim);
      } else if (mine) {
        // Whoever claims a seat can rename that houseguest — whether it's the
        // nameless Newcomer or an established cast member like Rae.
        const renameRow = el('div', 'seat-rename');
        const nameInput = el('input');
        nameInput.value = seat.occupantName || '';
        nameInput.maxLength = 20;
        nameInput.placeholder = 'Houseguest name';
        const renameBtn = el('button', 'bb sm', 'Rename');
        renameBtn.onclick = () => {
          const v = nameInput.value.trim();
          if (v) room.setName(v);
        };
        nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') renameBtn.click(); });
        renameRow.append(nameInput, renameBtn);
        s.append(renameRow);
        const leave = el('button', 'bb sm', 'Leave seat');
        leave.onclick = () => room.releaseSeat();
        s.append(leave);
      }
      grid.append(s);
    }
    card.append(grid);

    // Host controls
    if (isHost) {
      const ctrl = el('div', 'lobby-ctrl');
      const label = el('label', '', 'Social phase length: ');
      const sel = el('select');
      for (const [secs, txt] of [[300, '5 min'], [600, '10 min'], [1200, '20 min'], [3600, '1 hour'], [7200, '2 hours']]) {
        const o = el('option', '', txt);
        o.value = secs;
        if (secs === state.settings.phaseSeconds) o.selected = true;
        sel.append(o);
      }
      sel.onchange = () => room.setSettings(Number(sel.value));
      label.append(sel);
      ctrl.append(label);
      const start = el('button', 'bb gold', '▶ Start the Season');
      start.disabled = seated.length < 1;
      start.onclick = () => room.startSeason();
      ctrl.append(start);
      card.append(ctrl);
      card.append(el('div', 'keynote', 'You are the host. Unclaimed seats are played by AI. You can start whenever.'));
    } else if (!mySeat && seated.length >= 9) {
      card.append(el('div', 'keynote', `All 9 seats are taken — you'll watch as a spectator once the season starts.`));
    } else {
      card.append(el('div', 'keynote', `Waiting for the host to start…`));
    }

    const leaveRow = el('div', 'cine-actions');
    const leave = el('button', 'bb', '← Leave Room');
    leave.onclick = () => {
      room.disconnect();
      wrap.remove();
      onLeave && onLeave();
    };
    leaveRow.append(leave);
    if (isHost) {
      const end = el('button', 'bb danger', '🛑 End Session for Everyone');
      end.onclick = () => {
        if (confirm('End this session for everyone in the room?')) room.endSession();
      };
      leaveRow.append(end);
    }
    card.append(leaveRow);
  }

  render(initialState);
  room.onState = (state) => {
    if (state.phase === 'playing') {
      wrap.remove();
      room.onState = null; // one-shot: once we're in the game, later state
      // broadcasts (someone else joining, etc.) must not re-trigger onStart —
      // that was duplicating every houseguest into the 3D scene each time.
      onStart && onStart(state);
    } else {
      render(state);
    }
  };
}
