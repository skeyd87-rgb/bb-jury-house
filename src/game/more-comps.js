// Three more competitions: estimation (Blind Pour), perception (Odd One Out)
// and endurance (Hold Steady). Same contract as the rest: Promise<0-100>,
// touch and keyboard, every timer and listener gone when the game ends.
import { stage, tile } from './new-comps.js';

const clamp01 = (v) => Math.max(0, Math.min(1, v));

// --- Blind Pour: hold to fill, the gauge goes dark, let go on the line ------
export function pourComp(root) {
  return new Promise((resolve) => {
    const { box, board, status } = stage(root, 'BLIND POUR',
      'Hold to pour (press and hold, or hold SPACE). The tank goes dark at 40%. Let go on the gold line. One pour per round, three rounds.');
    board.classList.add('pour-board');
    const tank = document.createElement('div'); tank.className = 'pour-tank';
    const fill = document.createElement('div'); fill.className = 'pour-fill';
    const line = document.createElement('div'); line.className = 'pour-line';
    const shown = document.createElement('div'); shown.className = 'pour-result';
    tank.append(fill, line, shown); board.append(tank);
    const tap = tile('Hold to pour', () => {}); tap.classList.add('pour-tap'); box.append(tap);

    let round = 0, total = 0, level = 0, target = 0, rate = 0, pouring = false, ready = false, raf = 0, last = 0;
    function setup() {
      round++; level = 0; pouring = false; ready = true;
      target = 0.55 + Math.random() * 0.35;
      rate = 0.32 + Math.random() * 0.2; // tank per second; changes so it can't be memorised
      line.style.bottom = target * 100 + '%';
      shown.style.display = 'none'; tank.classList.remove('dark');
      paint(); status.textContent = `Round ${round} of 3 · line at ${Math.round(target * 100)}%`;
    }
    function paint() { fill.style.height = level * 100 + '%'; tank.classList.toggle('dark', level >= 0.4 && pouring); }
    function frame(t) {
      if (!box.isConnected) { cleanup(); return; }
      level = Math.min(1, level + rate * (t - last) / 1000); last = t; paint();
      if (level >= 1) { stop(); return; }
      raf = requestAnimationFrame(frame);
    }
    function start() {
      if (!ready || pouring) return;
      pouring = true; ready = false; last = performance.now(); raf = requestAnimationFrame(frame);
    }
    function stop() {
      if (!pouring) return;
      pouring = false; cancelAnimationFrame(raf); tank.classList.remove('dark'); paint();
      const err = Math.abs(level - target);
      const score = level >= 1 ? 0 : Math.max(0, 100 - err * 400);
      total += score;
      shown.style.display = ''; shown.style.bottom = level * 100 + '%';
      shown.textContent = `${Math.round(level * 100)}%`;
      status.textContent = level >= 1 ? `Overflow! +0` : `${err < 0.025 ? 'Dead on!' : err < 0.08 ? 'Close.' : 'Off the mark.'} ${Math.round(level * 100)}% vs ${Math.round(target * 100)}% · +${Math.round(score)}`;
      setTimeout(() => {
        if (round >= 3) { cleanup(); resolve(Math.round(total / 3)); }
        else setup();
      }, 1300);
    }
    const down = (e) => { e.preventDefault(); start(); };
    const up = () => stop();
    tap.addEventListener('pointerdown', down);
    tank.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    // A host can close the comp under us (online): drop the listeners on the
    // next event instead of swallowing keys in the chat that follows.
    const kd = (e) => { if (!box.isConnected) { cleanup(); return; } if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) start(); } };
    const ku = (e) => { if (!box.isConnected) { cleanup(); return; } if (e.code === 'Space') { e.preventDefault(); stop(); } };
    window.addEventListener('keydown', kd); window.addEventListener('keyup', ku);
    function cleanup() {
      cancelAnimationFrame(raf);
      window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      window.removeEventListener('keydown', kd); window.removeEventListener('keyup', ku);
      box.remove();
    }
    setup();
  });
}

// --- Odd One Out: one tile differs; find as many as you can ----------------
const ODD_PAIRS = [['O', 'Q'], ['E', 'F'], ['b', 'd'], ['6', '9'], ['M', 'N'], ['◆', '◇'], ['▲', '△'], ['8', 'B'], ['C', 'G'], ['V', 'Y'], ['★', '☆'], ['P', 'R'], ['●', '◉'], ['u', 'v']];
export function oddComp(root, { seconds = 20 } = {}) {
  return new Promise((resolve) => {
    const { box, board, status } = stage(root, 'ODD ONE OUT',
      `One symbol on each board is different. Tap it. ${seconds} seconds, as many boards as you can. A wrong tap costs 2 seconds.`);
    board.classList.add('odd-board');
    let found = 0, active = false, began = 0, penalty = 0, timer = 0, odd = -1;
    const start = tile('Start', () => {
      start.remove(); active = true; began = performance.now(); deal();
      timer = setInterval(tick, 100); tick();
    });
    box.append(start);
    function left() { return Math.max(0, seconds - (performance.now() - began) / 1000 - penalty); }
    function tick() { if (!box.isConnected) { active = false; clearInterval(timer); return; } const l = left(); status.textContent = `${found} found · ${l.toFixed(1)}s`; if (l <= 0) finish(); }
    function deal() {
      const side = found < 3 ? 3 : found < 7 ? 4 : 5;
      const [a, b] = ODD_PAIRS[Math.floor(Math.random() * ODD_PAIRS.length)];
      const [common, rare] = Math.random() < 0.5 ? [a, b] : [b, a];
      odd = Math.floor(Math.random() * side * side);
      board.style.gridTemplateColumns = `repeat(${side},1fr)`;
      board.replaceChildren(...Array.from({ length: side * side }, (_, i) => {
        const t = tile(i === odd ? rare : common, () => pick(i, t));
        t.setAttribute('aria-label', `Symbol ${i + 1}: ${i === odd ? rare : common}`);
        return t;
      }));
    }
    function pick(i, t) {
      if (!active) return;
      if (i === odd) { found++; deal(); }
      else { penalty += 2; t.classList.add('wrong'); setTimeout(() => t.classList.remove('wrong'), 250); }
      tick();
    }
    function finish() {
      if (!active) return; active = false; clearInterval(timer);
      board.querySelectorAll('button').forEach((b, i) => { b.disabled = true; if (i === odd) b.classList.add('lit'); });
      status.textContent = `Time! ${found} found.`;
      setTimeout(() => { box.remove(); resolve(Math.min(100, found * 9)); }, 900);
    }
  });
}

// --- Hold Steady: keep the marker in the band while the wind shoves it -----
export function steadyComp(root, { seconds = 25 } = {}) {
  return new Promise((resolve) => {
    const { box, board, status } = stage(root, 'HOLD STEADY',
      `Wind pushes the marker along the beam. Hold ◀ / ▶ (or the arrow keys) to keep it in the gold band for ${seconds} seconds. Fall off the end and you're out.`);
    board.classList.add('steady-board');
    const beam = document.createElement('div'); beam.className = 'steady-beam';
    const band = document.createElement('div'); band.className = 'steady-band';
    const mark = document.createElement('div'); mark.className = 'steady-mark';
    beam.append(band, mark); board.append(beam);
    const controls = document.createElement('div'); controls.className = 'steady-controls';
    const lb = tile('◀', () => {}), rb = tile('▶', () => {});
    lb.setAttribute('aria-label', 'Push left'); rb.setAttribute('aria-label', 'Push right');
    controls.append(lb, rb); box.append(controls);
    const BAND = 0.28;
    let x = 0, v = 0, wind = 0, windGoal = 0, nextGust = 0, inBand = 0, elapsed = 0, active = false, raf = 0, last = 0;
    const held = { l: false, r: false, kl: false, kr: false };
    const start = tile('Step on the beam', () => { start.remove(); active = true; last = performance.now(); raf = requestAnimationFrame(frame); });
    box.append(start);
    function frame(t) {
      if (!box.isConnected) { cleanup(); return; }
      const dt = Math.min(0.05, (t - last) / 1000); last = t; elapsed += dt;
      const strength = 0.8 + elapsed / seconds * 1.2; // the wind gets meaner
      if (elapsed >= nextGust) { windGoal = (Math.random() * 2 - 1) * strength; nextGust = elapsed + 0.8 + Math.random() * 1.2; }
      wind += (windGoal - wind) * Math.min(1, dt * 2.5);
      const input = ((held.r || held.kr) ? 1 : 0) - ((held.l || held.kl) ? 1 : 0);
      v += (wind + input * 1.8) * dt; v *= Math.pow(0.35, dt); x += v * dt;
      if (Math.abs(x) <= BAND) inBand += dt;
      mark.style.left = clamp01((x + 1) / 2) * 100 + '%';
      mark.classList.toggle('out', Math.abs(x) > BAND);
      const l = Math.max(0, seconds - elapsed);
      status.textContent = `${l.toFixed(1)}s · ${Math.round(inBand / Math.max(elapsed, 0.001) * 100)}% in the band`;
      if (Math.abs(x) >= 1) { finish(true); return; }
      if (elapsed >= seconds) { finish(false); return; }
      raf = requestAnimationFrame(frame);
    }
    function finish(fell) {
      if (!active) return; active = false; cancelAnimationFrame(raf);
      const score = Math.round(inBand / seconds * 100);
      status.textContent = fell ? `You fell off at ${elapsed.toFixed(1)}s · ${score} points` : `Still standing! ${score} points`;
      setTimeout(() => { cleanup(); resolve(Math.max(0, Math.min(100, score))); }, 1000);
    }
    const press = (k, on) => (e) => { e.preventDefault(); held[k] = on; };
    for (const [b, k] of [[lb, 'l'], [rb, 'r']]) {
      b.addEventListener('pointerdown', press(k, true));
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, press(k, false));
    }
    const key = (on) => (e) => {
      if (!box.isConnected) { cleanup(); return; }
      const k = e.code === 'ArrowLeft' || e.code === 'KeyA' ? 'kl' : e.code === 'ArrowRight' || e.code === 'KeyD' ? 'kr' : null;
      if (k) { e.preventDefault(); held[k] = on; }
    };
    const kd = key(true), ku = key(false);
    window.addEventListener('keydown', kd); window.addEventListener('keyup', ku);
    function cleanup() { window.removeEventListener('keydown', kd); window.removeEventListener('keyup', ku); box.remove(); }
    status.textContent = 'Ready when you are.';
  });
}
