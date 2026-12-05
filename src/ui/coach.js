// The guided first week: one "Producer's note" per free-roam phase in week 1
// (and one when the jury starts), shown as a toast the first time the phase is
// reached. Read-only on the game apart from g.coachSeen, which only remembers
// which notes were shown. Players can switch the notes off for good.
import { showToast } from './ui.js';
import { nameOf } from '../game/state.js';
import { PLAYER_ID } from '../game/cast.js';

const OFF_KEY = 'bbjury.tips';
export const tipsEnabled = () => { try { return localStorage.getItem(OFF_KEY) !== 'off'; } catch { return true; } };
export function setTipsEnabled(on) { try { on ? localStorage.removeItem(OFF_KEY) : localStorage.setItem(OFF_KEY, 'off'); } catch {} }

function dayOnes(g) {
  const al = g.alliances.find((a) => !a.dead && a.formedWeek < 1 && a.members.includes(PLAYER_ID));
  const others = al ? al.members.filter((id) => id !== PLAYER_ID && !g.evicted.includes(id)) : [];
  return { al, names: others.map((id) => `<b>${nameOf(g, id)}</b>`) };
}

// Each note: [phase, when(g), html(g)]. Order matters only for readability.
const NOTES = {
  social_hoh: [(g) => g.week === 1, (g) => {
    const { al, names } = dayOnes(g);
    const allies = al && names.length ? `Your Day Ones in <b>${al.name}</b>, ${names.join(' and ')}, trust you most. Start there. ` : '';
    const hoh = g.hoh === PLAYER_ID ? 'You\'re HoH, so everyone will come to you. Decide who goes up.' : `<b>${nameOf(g, g.hoh)}</b> is HoH and names two nominees next. Find out who they're targeting, and make sure it isn't you.`;
    return `${allies}Click anyone to talk. ${hoh} Press <b>▶ Nomination Ceremony</b> when you're done.`;
  }],
  social_veto: [(g) => g.week === 1, () =>
    'Two people are on the block. The veto winner can pull one off, and the HoH then names a replacement. Talk to the nominees: someone desperate makes promises.'],
  veto_lobby: [(g) => g.week === 1, (g) =>
    g.vetoHolder === PLAYER_ID ? 'You hold the veto. Everyone will lobby you. Using it makes the HoH name someone new, so think about who that could be.' : `<b>${nameOf(g, g.vetoHolder)}</b> holds the veto. This is your window to lobby them before the ceremony.`],
  campaigning: [(g) => g.week === 1, () =>
    'Eviction night. Open <b>House Read</b> to see how the vote is leaning, then ask for votes. Every promise is remembered, and broken ones follow you to the jury.'],
  jury: [(g) => g.week === 2 && g.phase === 'social_hoh' && g.evicted.length > 0, (g) =>
    `<b>${nameOf(g, g.evicted[0])}</b> is the first juror. Everyone evicted from here votes for the winner, so how you get people out matters as much as getting them out.`],
};

export function maybeCoach(g) {
  if (!tipsEnabled() || document.getElementById('toast') || document.querySelector('.cinematic, #chat-panel')) return;
  g.coachSeen ||= [];
  for (const [key, [when, html]] of Object.entries(NOTES)) {
    const phase = key === 'jury' ? 'social_hoh' : key;
    if (g.phase !== phase || g.coachSeen.includes(key) || !when(g)) continue;
    g.coachSeen.push(key);
    showToast(`🎬 <b>Producer's note.</b> ${html(g)}`, [
      { label: 'Got it', onClick: () => {} },
      { label: 'No more tips', style: '', onClick: () => setTipsEnabled(false) },
    ]);
    return;
  }
}
