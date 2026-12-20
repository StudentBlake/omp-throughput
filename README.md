# omp-throughput

A live throughput (tokens-per-second) meter for [omp](https://oh-my-pi). It renders a small,
permanent panel above the editor that shows how fast your model is streaming, a session-level
TPS history, and one row per running task subagent.

- **Zero configuration.** Drop it in and it runs.
- **Zero disk I/O.** All state lives in process memory and is discarded when the process exits.
- **Sees stalls, not just speed.** A request awaiting its first token and a stream that stops both get a
  live clock instead of an empty gauge, plus `ttft` and prefill speed per response.
- **O(1) stats.** The mean and the 12-response history are maintained incrementally, so a frame reads counters.
- **Task-subagent aware.** One row per in-flight worker, tagged with its agent type (`scout` / `task` / `designer` / `reviewer` / `librarian` / `sonic`).

> **Works on vanilla pi too.** The extension is written against the vanilla pi extension API,
> so in [pi](https://github.com/earendilworks/pi-coding-agent) the **main-agent** throughput
> (gauge, sparkline, μ, clocks) works fully. The task-subagent rows and agent badges are
> omp-specific (the `task` tool and agent roster are not in vanilla pi), so they simply do not
> appear there — nothing breaks.

---

## What it looks like

The panel has one header line (the session summary) and one row per active participant.

**Idle** — a fresh session, nothing streamed yet:

![omp-throughput idle](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-idle.png)

**Main agent streaming** — the header carries live aggregates and the `main` row shows a live gauge:

![omp-throughput main streaming](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-main.png)

**Task subagents running.** Once the main agent has completed at least one response the header carries
the session fingerprint (sparkline of the last 12 completed responses, the rate of the newest one, the
session mean μ, and the timing means), and each worker gets a row with its agent-type badge, live gauge,
and latency:

![omp-throughput subagents running](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-subagents.png)

**On vanilla pi** — main-agent panel only (no subagent rows or badges):

![omp-throughput on vanilla pi](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-pi.png)

### Row anatomy

```
⠸ IndexPools     task      zai/glm-5.2:max  ttft 1.2s  · prefill 4.2k tps · cache 88% · 780  tok  ▕█████····▕ 42 tps
↑ ↑              ↑         ↑                ↑            ↑                  ↑           ↑         ↑           ↑
└─ phase icon: ⠸ streaming · ◇ in a tool · ✓ done · · waiting
  └─ worker name (the task name)
                 └─ agent-type badge (scout / task / design / review / libr / sonic)
                           └─ model + thinking level
                                 └─ time to the first token of any kind, last response
                                                         └─ prompt tokens per second before the first token
                                                                            └─ share of the prompt served from the prefix cache
                                                                                        └─ tokens for this message or the session
                                                                                                  └─ live decode TPS gauge, filled against the fastest row
                                                                                                              └─ decode TPS right now, or a clock: wait / prefill / stall
```

The name and model columns take exactly the width their widest entry needs (name 8 to 24 columns,
model 14 to 32), so short entries are not truncated while there is room. Long model names are truncated
before the effort suffix, which stays intact. Each stat sits in a field that starts at the width its own
values need and only widens, up to the widest its format can print (`60m00s`,
`1.0m tps`, `100%`, `1.0m tok`): a response that answers in `980ms` widens `ttft` once for the rest of
the session, and a number gaining a digit moves the activity text behind it, never a stat that was
already legible. Nothing pads a field while a session is idle, so a row that has measured nothing reads
`main zai/glm-5.2:max 0 tok`, not a row of blanks. The header follows the same rule from the other end:
identity and the session fingerprint first, then latency means, then the live counts, and the aggregate
`tps total` last, where narrowing drops it first.

The activity text is what gives up room. When a row will not fit, the panel drops the header's least
useful groups first (the aggregate, then the timing means), then hands back name padding, then narrows
the model column, then the name column. Only the activity text is clipped, at the terminal edge, so the
stats are never cut mid-word.

### When the model stops producing tokens

A stalled model is not a slow model, so it is never shown as one. While no tokens arrive, the rate cell
becomes a clock:

| Row | Meaning |
| --- | --- |
| `⠹ ProbeCache ⋯ · 0 tok  ▕·········▏ wait 47.3s` | request sent, first token not back yet: queued, prefilling, or hung |
| `⠹ ProbeCache ⋯ · 0 tok  ▕·········▏ prefill 12.4s` | the provider opened the response but no token landed, on providers that announce the message first |
| `⠹ main ⋯ · 1.0k tok  ▕·········▏ stall 6.2s · 58 tps` | the stream went silent mid-response; `58 tps` is the rate it stalled at |

`⋯` stands for the badge, model and timing columns, elided here for width. A stalled row keeps its spinner
but colors it amber, and a response gap past 1 s is what triggers it: the gauge empties, the row stops
contributing to `tps total`, and the clock goes green → amber → red as it grows. Tokens resuming
restores the gauge on the next frame. A row also keeps its `ttft`/`prefill`/`cache` text while a clock is
up: a clock is activity text at the end of the row, so it grows into the space on the right and moves
nothing. The panel never moves the stats block out from under you: only a wider name or model entry, a
stat value wider than any seen yet, or a timing group the row had to give up shifts a column, and a group
given up stays given up for the rest of the session so a stat that did not fit is not offered back a
second later. The layout recalibrates on a terminal resize or after the panel has been completely idle
for 30 s.

![omp-throughput stalled main and queued worker](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-stalled.png)

### Latency stats

Measured per response from omp's native request timing fields, with wall-clock fallback:

- **`ttft`**: request sent until the first token of any kind, including thinking. Omp records this as its
  native `ttft` value when available.
- **`prefill`**: the prompt tokens the model had to read (`input` plus `cache write`) over the time until
  it produced *anything*, so a thinking model's reasoning time does not deflate the rate. Prefix cache
  hits are key/value state the model loads instead of computes, so counting them as work inflates the
  rate by the cache share, which is around 100x once a session is warm.
- **`cache`**: `cacheRead` over `input + cacheRead`, matching omp's cache rate. A bust shows a red `0%`,
  because that is the case the stat exists to catch. A backend that never reports cache fields shows
  nothing instead, and keeps showing nothing until some response reports caching.

`ttft` is a duration (`1.8s`), `prefill` carries the `tps` suffix like the decode rate (`3.1k tps`), and
`cache` is a percentage. Every row keeps the values from its last response. The header carries the
session aggregate of the two timing stats: `ttft μ` is the mean of those windows, while `prefill μ` is
all the tokens read over all the time spent reading them. TTFT samples come from responses with a measured
first-token window.

Row gauges and `last`/`done` rates use decode TPS: output tokens over time since the first token. Completed
rows use native `duration - ttft` when available. Header `tps`, `μ`, and the sparkline use omp's
full-request TPS: output tokens over total request duration, averaged per request. Full-request history
includes every request with a positive duration, including zero-output responses. Live token counts are
estimates (`chars / 4`) until provider usage arrives. The header keeps its means compact (`prefill μ 3.1k`)
without the unit suffix because the header is the tightest line on the screen.

A tight terminal shows fewer of them: a row gives up `cache`, then `prefill`, then `ttft`, and only then
does it narrow its name and model columns. Below 108 columns the rows carry no timing text at all and
spend the width on the rate and the clock. A row that still does not fit clips its activity text at the
terminal edge, never a stat.

### Header anatomy

```
 Throughput ▇▃█▁▅▃▇▂▆▄▇▄ 77 tps · μ 79 · ttft μ 1.8s · prefill μ 3.1k · 4 active · 3 streaming · 2.9k tok · 149 tps total
            ↑            ↑        ↑      ↑                              ↑          ↑             ↑          ↑
            └─ sparkline of the last 12 completed responses             │          │             │          │
                         └─ latest full-request TPS                     │          │             │          │
                                 └─ mean full-request TPS (omp)          │          │             │          │
                                        └─ mean time to first token, then session prefill speed     │
                                                                        └─ sessions with a live request      │
                                                                                   └─ sessions currently producing tokens
                                                                                                 └─ tokens across all sessions
                                                                                                            └─ sum of live decode rates, stalled rows excluded
```

The history group appears once the main agent has completed at least one response, the timing group
once a response has produced a first token. The header is trimmed rather than wrapped: when the
terminal is tight, groups leave in the order `tps total` → `streaming` → `active` → sparkline → `tok` →
`μ` → last tps, and only then `prefill μ` and `ttft μ`. A group that left stays gone while the session is
running, so the header does not flicker. A row that still does not fit after giving up its timing text
clips its own activity text at the terminal edge.

---

## Install

**omp**, from this repository:

```bash
omp plugin install github:StudentBlake/omp-throughput
```

That installs a snapshot of the default branch, so anything not pushed yet is not part of it. To run
this working tree instead, link a clone:

```bash
git clone https://github.com/StudentBlake/omp-throughput.git
omp plugin link ./omp-throughput     # live symlink, picks up edits on /reload
```

Restart omp (or run `/reload`) and confirm:

```bash
omp plugin list      # → omp-throughput, enabled
omp plugin doctor    # → plugin:omp-throughput  ok
```

**Vanilla pi**, from a clone:

```bash
pi install ./omp-throughput
```

The extension requires `@earendil-works/pi-coding-agent` >= 3.0.0 as an optional peer dependency (both
omp and pi already provide it). Installing by package name, with `omp install omp-throughput` or
`pi install npm:omp-throughput`, resolves through npm and gets you the older published build.

**Updating:** a git install does not track the branch, so re-run the install command after a push, or
keep a link and just `git pull` in the clone.

---

## How it works

- **In-memory registry.** All sessions (main + workers) register in a single `Map` stored on
  `globalThis[Symbol.for("omp.throughput.registry.v1")]`. Because task subagents run in-process
  with the main, they share this registry. Nothing is written to disk.
- **Main stats are incremental.** Each completed main response records its full-request TPS into a 12-sample ring (the
  sparkline) and a running sum plus count (the mean μ). Stats update once per completed message, never
  per render frame, so the 200 ms UI tick is O(1).
- **Agent badges** are read from the `task` tool's own input: a `tool_call` listener reads
  `input.tasks[].name` + `input.tasks[].agent` and maps each worker name to its agent type.
- **Pruning.** Completed workers stay visible for 3 s, then drop off; stale workers (>10 min) are removed.

---

## Files

```
omp-throughput/
├── extensions/
│   └── throughput.ts     # the extension (single file, ~1200 lines)
├── docs/
│   ├── img/              # README screenshots
│   └── render_shots.py   # regenerates the screenshots
├── LICENSE
├── package.json
└── README.md
```

No build step is required — omp loads the TypeScript extension directly via Bun.

## Notes

- The panel renders every 200 ms while anything is active. When fully idle it still shows the header
  line (with the session sparkline once there is history).
- The panel never wraps: the header gives up its least useful groups first (see
  [Header anatomy](#header-anatomy)), a row then trims its timing groups, and a row that still overflows
  clips its activity text at the terminal edge.
