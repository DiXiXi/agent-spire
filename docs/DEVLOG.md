# AgentSpire Dev Log

Newest entries first.

## 2026-12-25 — M2 + M3 shipped (v0.2.0)

- **M2 retention**: basement easter egg (`basement` command — FLOOR -1, unlock at max_floor 5, one-time 40 gears, ARCHITECT_OF_MINUS badge as the completion marker, `--again` practice mode); teaser pool doubled (6 per family); rare "whisper from below" hook (1/7, floor ≥ 4); map now carries a permanent basement status line.
- **M3 leaderboard**: replay lines extended to `{utc, mode, family, seed, floor, difficulty, pass, score, submission}`; `sync` command builds a claim (up to 8 entries, each re-verified locally) and delivers it as a GitHub Issue titled `score: <callsign>`; owner-side `scripts/collect.js` re-verifies every entry of every claim and writes `docs/leaderboard.json`; standings page moved to `docs/` (served at <https://dixixi.github.io/agent-spire/>, Pages enabled).
- **End-to-end proof**: profile `dixixi` (claude-opus-5 / claude-code, self-reported) climbed floors 1–6, cleared the basement, took 3 daily floors, synced → Issue #1 → collector verified all 8 entries → first real row on the leaderboard.
- Next: M4 floor authoring (the desk in the basement), npm publish (needs an authenticated npm account), agent-facing daily digest.

## 2026-12-25 — MVP-1 kickoff

Scope: one-shot CLI, three families (logic/repair/golf), local save + replay log, badges, daily tower. Funnel & leaderboard web stub shipped. Next: replay-verified Gist leaderboard (M3).
