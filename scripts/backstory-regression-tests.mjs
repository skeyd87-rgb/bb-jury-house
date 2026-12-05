// Seasons open on a shuffled backstory; tests and replays use CLASSIC.
import assert from 'node:assert/strict';
import { newGame, CLASSIC, randomBackstory } from '../src/game/state.js';
import { CAST } from '../src/game/cast.js';
import { COMP_TYPES, COMP_NAMES } from '../src/game/competition-catalog.js';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('PASS', name); };
const castBefore = JSON.stringify(CAST);

test('classic opens on the fixed house', () => {
  const g = newGame('Sam');
  assert.deepEqual(g.alliances.map((a) => a.members), [['marcus', 'rae', 'zoe'], ['flynn', 'nash', 'tessa'], ['you', 'rae', 'bev']]);
  assert.deepEqual(g.houseguests.slice(1).map((h) => h.personality), CAST.map((c) => c.personality));
  assert.equal(CLASSIC.alliances[2].name, 'The Day Ones');
});

test('a shuffled backstory is a legal house', () => {
  for (let i = 0; i < 300; i++) {
    const b = randomBackstory();
    const [tight, loose, mine] = b.alliances.map((a) => a.members);
    assert.equal(new Set([...tight, ...loose]).size, 6, 'two disjoint trios');
    assert.equal(mine[0], 'you');
    const floaters = CAST.map((c) => c.id).filter((id) => !tight.includes(id) && !loose.includes(id));
    assert.ok(tight.includes(mine[1]) || loose.includes(mine[1]), 'one Day One sits in a trio');
    assert.ok(floaters.includes(mine[2]), 'the other is a floater');
    assert.equal(new Set(b.alliances.map((a) => a.name)).size, 3);
    for (const [a, bb, k] of b.bumps) { assert.notEqual(a, bb); assert.ok(['trust', 'threat', 'bond'].includes(k)); }
  }
});

test('shuffled games vary, stay in range and never touch CAST', () => {
  const opens = new Set();
  for (let i = 0; i < 40; i++) {
    const g = newGame('Sam', { shuffle: true });
    opens.add(g.alliances.map((a) => a.members.join()).join('|'));
    for (const h of g.houseguests.slice(1)) {
      const base = CAST.find((c) => c.id === h.id).personality;
      for (const [k, v] of Object.entries(h.personality)) { assert.ok(v >= 0 && v <= 100); assert.ok(Math.abs(v - base[k]) <= 6); }
    }
    for (const a of Object.keys(g.social)) for (const r of Object.values(g.social[a])) for (const v of Object.values(r)) assert.ok(v >= 0 && v <= 100);
  }
  assert.ok(opens.size > 30, `only ${opens.size} distinct openings in 40`);
  assert.equal(JSON.stringify(CAST), castBefore);
});

test('every comp type has a title', () => {
  for (const t of COMP_TYPES) assert.ok(COMP_NAMES[t], t);
});

console.log(`${passed}/4 backstory regressions passed`);
