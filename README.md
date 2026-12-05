# BB Jury House

A Sims-style 3D social-strategy game in the browser. You are one of nine houseguests in a reality-TV house: win comps, make deals, survive the weekly vote, and win over the jury at the end. The eight other houseguests are original characters voiced by Claude. They remember what you told them, keep or break their promises, and can be caught in a lie. The game engine, not the model, decides what actually happened.

**Play:** https://skeyd87-rgb.github.io/bb-jury-house/ (single player, or **Play Online** with friends using a room code).

## Run it locally

Needs Node 22.12 or later (wrangler requires it).

```bash
npm ci
npm run dev -- --port 5199   # game at http://localhost:5199
npm run dev:server           # optional: local room server + AI proxy on :1999
```

With no AI reachable, the built-in offline writer voices the houseguests, so the game is fully playable without a key.

## Tests

```bash
npm test          # every offline regression suite + 60 simulated seasons (seconds)
npm run test:mp   # multiplayer suite against a local wrangler dev worker (~70 s)
```

Both run in CI on every pull request. `npm run replay` and `npm run replay:jury` run scripted conversations and jury votes against the real model (they cost API calls; see CLAUDE.md).

## How it ships

| Part | Where | How |
|---|---|---|
| Game client | GitHub Pages | Merging to `main` runs `.github/workflows/deploy.yml` |
| Room server + AI proxy | Cloudflare Worker `bb-jury-house` | `npx wrangler deploy` by hand; not part of the Pages deploy |

The worker holds the shared Anthropic key (`wrangler secret put ANTHROPIC_API_KEY`). Spend on it is capped per day by `DAILY_AI_BUDGET_USD` (default $10). Past the cap, the houseguests fall back to the offline writer until midnight UTC.

## Docs

- [CLAUDE.md](CLAUDE.md): architecture, invariants and rules for anyone (human or agent) changing the code
- [docs/specs/](docs/specs/): design spec and roadmaps
- [docs/releases/](docs/releases/): release notes per version
- [docs/multiplayer-guide.md](docs/multiplayer-guide.md): hosting an online season

Fan project. Not affiliated with or endorsed by any television network or production company.
