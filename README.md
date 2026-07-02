# claude-token-xray

**See where your Claude Code tokens actually go.**

Every "token efficiency" tool for Claude Code today is a rules file telling the model to be terse. That optimizes **output tokens** — which are typically **less than 1% of your total usage**. Here's a real 30-day profile from a heavy Claude Code user:

```
Total: 494.7M tokens · $417 · 4,456 API calls
▪ cache reads       472.0M   95.4%
▪ cache writes       18.4M    3.7%
▪ uncached input    217.4K    0.0%
▪ output              4.1M    0.8%   ← this is all a rules file can touch
```

The other 99% is **input**: file reads, bash output, cache writes. That's where the money goes — and it's fully measurable, because Claude Code already writes complete session transcripts (with exact per-call `usage` data) to `~/.claude/projects/`.

`claude-token-xray` is a profiler for those transcripts. Think flame graph, but for your Claude Code spend.

## Quick start

```bash
npx claude-token-xray
```

That's it. No install, no config, no API key. **Everything runs locally — nothing is sent anywhere.**

## What it shows you

```
CLAUDE TOKEN X-RAY  last 30 days · 63 sessions · 71 transcripts
────────────────────────────────────────────────────────────────
Total: 494.7M tokens · $417 · 4,456 API calls
cache hit rate: 96.2%

⚠ WASTE DETECTED
Re-read files (same session): 1.3M duplicate tokens
  src/components/OnboardingWizard.tsx  ×35 reads, ~54.3K tok wasted
  supabase/functions/_shared/inngest-functions.ts  ×22 reads, ~71.2K tok
Oversized tool outputs: 437.5K tokens
Cache expiries (idle > 5 min): 4× — $2.31 wasted

TOOL OUTPUT (context tokens fed back per tool)
Read                 861 calls  ~2.3M tok
Bash                2759 calls  ~778K tok

FIXES (ranked by estimated savings)
1. ~1.3M tok — 101 files re-read in the same session...
2. ~437K tok — 63 tool outputs over 6.3K tokens each...
3. ~233K tok — Bash produced 778K tokens of output...
```

- **Cost breakdown** — per model, per project, per session, computed from the actual `usage` fields in your transcripts (not estimates)
- **Cache health** — hit rate, plus detection of cache expiries caused by idle gaps longer than the 5-minute TTL (each one re-writes your entire context at 1.25× price)
- **Waste detection**
  - Files read multiple times in the same session (duplicate context)
  - Oversized tool outputs (whole-file reads, unfiltered bash logs)
  - Which tools feed the most tokens back into context
- **Ranked fixes** — concrete changes with estimated token savings

## Options

```
--days <n>       Analyze the last n days (default: 30)
--project <str>  Only projects whose name contains <str>
--dir <path>     Transcript directory (default: ~/.claude/projects)
--top <n>        Show top n sessions / waste items (default: 5)
--json           Machine-readable output (pipe into your own dashboards)
--no-color       Disable ANSI colors
```

## How it works (and why the numbers are right)

1. **Streams** every `*.jsonl` transcript under `~/.claude/projects/` (line-by-line, so 100+ MB of transcripts is fine).
2. **Deduplicates streamed API messages.** Claude Code writes multiple lines per API call as the response streams — the same `message.id` appears 2–6× with cumulative usage. Naive counting overstates usage ~2×. X-ray keeps only the final line per message ID.
3. **Counts images correctly.** Screenshot reads are billed as image tokens (capped ~1,600/image), not as their base64 length — counting base64 chars would overstate them ~20×.
4. **Prices with the real cache multipliers** — cache read 0.1× input price, 5-min cache write 1.25×, 1-hour write 2×. Unknown model IDs fall back to sonnet-tier pricing and are flagged in the report.

Exact token/cost figures come straight from the API `usage` fields. Waste estimates (re-reads, oversized outputs) use a ~4 chars/token approximation and are labeled as estimates.

## What to do with the findings

| Finding | Fix |
|---|---|
| Same file read many times per session | Put frequently-needed reference files (or a summary) in `CLAUDE.md` — loaded once, then cached at 0.1× |
| Huge bash outputs | Use quiet flags (`npm --silent`, `pytest -q`, `git log --oneline`), pipe through `head`/`grep` |
| Whole-file reads of large files | Ask Claude for targeted reads; it supports offset/limit |
| Cache expiries from idle gaps | Answer permission prompts promptly; long pauses past the 5-min TTL re-write your whole context at 1.25× |
| Low cache hit rate overall | Avoid changing model/config mid-session — it invalidates the entire prefix cache |

## Requirements

- Node.js ≥ 18
- Claude Code (the transcripts it writes are the data source)

## Privacy

Your transcripts contain your code and conversations. `claude-token-xray` reads them **locally only** — zero network calls, zero dependencies, ~400 lines of auditable code in [`bin/xray.js`](bin/xray.js).

## License

MIT
