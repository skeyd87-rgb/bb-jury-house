# Playing BB Jury House Online

A season with friends: each person plays one houseguest, the AI plays the rest. Everyone needs a browser and the game link. Nothing to install.

## 1. Before anyone joins (host, one time)

The game and the room server are already live:

- **Game:** served by the same Cloudflare Worker (https://bb-jury-house.skeyd87.workers.dev/), deployed from `main`.
- **Room server + AI:** the Cloudflare Worker at `bb-jury-house.skeyd87.workers.dev`. Redeploy it with `npx wrangler deploy` (Node 22.12+) after any change under `party/` or `src/game/`.

The AI runs on the operator's Anthropic key (`npx wrangler secret put ANTHROPIC_API_KEY`). Spending on it is capped at **$10 a day** (`DAILY_AI_BUDGET_USD`, resets at 7 PM Eastern). Past the cap, or with no key set, the built-in offline writer voices the houseguests and the game carries on.

The dot on the status chip (top right) says who wrote the last line: **green** means the AI, **amber** means the AI answered but its line was refused by the fact-check so the offline writer stepped in, and **grey** means the AI couldn't be reached.

## 2. Getting everyone into a room

1. Open the game and choose **Play with friends ↗** on the title screen.
2. The host clicks **＋ Host New House** and lands in a lobby with a code like `BB-XY4Q`.
3. The host clicks **📋 Copy Invite** and sends it in the group chat. It has the link and the code.
4. Everyone else opens the link, chooses **Play with friends ↗**, types the code and clicks **→ Join with Code**.

Rooms you've been in show up under **Rejoin a recent session**: one tap, no typing.

## 3. The lobby

- There are **9 seats**, the 8 cast houseguests plus one **Newcomer**. Tap **Claim** on any open seat.
- Once you've claimed a seat you can **rename** that houseguest, whichever seat it is. **Leave seat** gives it back.
- **Unclaimed seats are played by the AI** all season. Two people is a fine game.
- More than 9 people? Whoever has no seat watches as a **spectator**.
- **Host only:** pick the **Social phase length** (5 min to 2 hours), then **▶ Start the Season**. You need at least one claimed seat.
- **Host only:** **🛑 End Session for Everyone** closes the room for good.

## 4. How a week runs

Week 1 opens with a **The House Is Ready** screen that lists who's connected. The host presses **▶ Start the Week** once everyone's in.

Each week then runs: **HoH comp → free roam → nominations → free roam → veto comp → free roam → veto ceremony → (replacement, if the veto is used) → campaigning → live eviction.**

**The only clock is in free roam.** The house moves as one, and the AI never acts for someone who's connected:

| Part of the week | What happens |
|---|---|
| **Free roam** | Runs for the host's social phase length. The strap at the top says which window it is. The host can end it early (**▶ Nominations**, **▶ Veto Comp**, **▶ Live Eviction**). |
| **Comps** | Players in the comp get **Compete!** and play the mini-game. The comp waits for everyone. The host can press **⏹ End comp now**, and anyone who hasn't played scores 0. |
| **Decisions** (nominations, veto, replacement, votes) | Only the person deciding gets the prompt. Everyone else sees who the house is waiting on. These wait for that person. |
| **Result screens** | Everyone sees them. Only the host has **Continue ▶**. |

**Eviction votes are secret, as on the show.** The reveal reads the count ("One vote to evict Marcus"), never who cast which ballot. Houseguests only know their own vote, unless the vote was unanimous.

## 5. Free roam: what you can do

Walk the house and tap a houseguest to talk 1-on-1. A person replies themselves; an AI houseguest replies in character and remembers it.

- **People overhear.** If an AI houseguest is within earshot, the chat says so. **Go somewhere private** walks the two of you somewhere nobody can hear.
- **Houseguests come to you.** An AI houseguest may walk over with something to say. Their nameplate shows **→ YOU**.
- **Huddles.** Two AI houseguests sometimes talk privately. Stand close enough and you'll hear what they said, but get too close and they'll spot you, which costs trust.
- **House Read** shows where you stand with everyone, how the vote is leaning, and what you've overheard. It only shows what you'd actually know.
- **Social menu:** **Form Alliance** (each person accepts or declines), **Group Talk** (pick 2 to 4 others; type `/whisper <name> <msg>` for a private aside that the others notice), **House Meeting** (the whole house, gathered in one spot on every screen).
- **Diary Room:** private, and never changes the game.
- **Room menu:** **Export season** saves your own record of the season (your conversations, comps, events and promises; everything once the season ends), plus **Music**, **Leave Room**, and for the host, **End Session**.

## 6. Dropping out and coming back

- **Leave Room** any time, even mid-comp. The AI plays your houseguest while you're gone, including their conversations.
- If your connection just drops (phone locks, Wi-Fi blips), the game shows **Reconnecting…** and retries by itself.
- **To come back**, open the game and tap the room under **Rejoin a recent session** (or type the code). You get your seat back.
- **New phone or cleared browser?** You'll come in as a new arrival. Use **Reclaim a houseguest** (or **Take Over** if you're spectating) and pick yours. Another player who's online confirms it's you. If nobody else is online, you get it straight away.
- **Joined after the season started?** You land as a spectator. **🎮 Take Over a Houseguest** lets you take any houseguest nobody's playing, from that moment on.

## 7. Jury and finale

Every evicted houseguest joins the jury and watches the rest of the season. At the finale each juror questions the finalists (people type their own questions and answers) and then votes. AI jurors judge from what they knew when they were evicted. The winner screen has **Export season** for everyone.

## 8. Formats that work

- **Game night:** everyone in one room on their own phone or laptop, 5 to 10 minute social phases. A full season in an evening.
- **Slow-burn:** 1 to 2 hour social phases over a day or two. Decisions and comps wait for the person, so check in when your phone buzzes in the group chat.
- **Small house:** 2 to 4 people, AI filling the rest. The easiest way to try it.
