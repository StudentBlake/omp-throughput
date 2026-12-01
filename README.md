# omp-throughput

A live throughput (tokens-per-second) meter for [omp](https://oh-my-pi). It renders a small,
permanent panel above the editor that shows how fast your model is streaming, a session-level
TPS history, and one row per running task subagent.

- **Zero configuration.** Drop it in and it runs.
- **Zero disk I/O.** All state lives in process memory and is discarded when the process exits.
- **Sees stalls, not just speed.** A request awaiting its first token and a stream that stops both get a
  live clock instead of an empty gauge, plus `ttft` and prefill speed per response.
- **O(1) stats.** Mean and p95 are maintained incrementally (a P² streaming sketch), not recomputed per frame.
- **Task-subagent aware.** One row per in-flight worker, tagged with its agent type (`scout` / `task` / `designer` / `reviewer` / `librarian` / `sonic`).

> **Works on vanilla pi too.** The extension is written against the vanilla pi extension API,
> so in [pi](https://github.com/earendilworks/pi-coding-agent) the **main-agent** throughput
> (gauge, sparkline, μ, p95) works fully. The task-subagent rows and agent badges are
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
the session fingerprint (sparkline of the last 12 completed responses, mean μ, p95, and the timing
means), and each worker gets a row with its agent-type badge, live gauge, and latency:

![omp-throughput subagents running](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-subagents.png)

**On vanilla pi** — main-agent panel only (no subagent rows or badges):

![omp-throughput on vanilla pi](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-pi.png)

### Row anatomy

```
 ⠸ IndexPools     task      zai/glm-5.2:max  ▕█████····▏ 42 tps · ttft 1.2s · prefill 4.2k tps · cache 88% · 780 tok
 ↑ ↑              ↑         ↑                ↑           ↑        ↑           ↑                  ↑           ↑
 └─ phase icon: ⠸ streaming · ◇ in a tool · ✓ done · · waiting    │           │                  │           │
   └─ worker name (the task name)            │           │        │           │                  │           │
                  └─ agent-type badge (scout / task / design / review / libr / sonic)            │           │
                            └─ model + thinking level    │        │           │                  │           │
                                             └─ live TPS gauge, filled against the fastest row   │           │
                                                         └─ TPS right now, or a clock: wait / stall          │
                                                                  └─ time to the first thing rendered, last response
                                                                              └─ prompt tokens per second before the first token
                                                                                                 └─ share of the prompt served from the prefix cache
                                                                                                             └─ tokens for this message or session
```

The name and model columns take exactly the width their widest entry needs (name 8 to 24 columns,
model 14 to 32), so nothing is truncated while there is room; a row gives width back only when the
whole row would otherwise overflow the terminal, and it gives up its timing text before it truncates a
name or a model (see [Latency stats](#latency-stats)). The stats and the token total start one space
behind a shared column, the widest activity text the panel has drawn, so they line up across rows and
stay next to the rate rather than being pinned to the terminal edge.

### When the model stops producing tokens

A stalled model is not a slow model, so it is never shown as one. While no tokens arrive, the rate cell
becomes a clock:

| Row | Meaning |
| --- | --- |
| `⠹ ProbeCache ⋯ ▕·········▏ wait 47.3s` | request sent, first token not back yet: queued, prefilling, or hung |
| `⠹ ProbeCache ⋯ ▕·········▏ prefill 12.4s` | the provider opened the response but no token landed, on providers that announce the message first |
| `⠹ main ⋯ ▕·········▏ stall 6.2s · 58 tps` | the stream went silent mid-response; `58 tps` is the rate it stalled at |

`⋯` stands for the badge and model columns, elided here for width. A stalled row keeps its spinner but
colors it amber, and a response gap past 1 s is what triggers it: the gauge empties, the row stops
contributing to `tps total`, and the clock goes green → amber → red as it grows. Tokens resuming
restores the gauge on the next frame. A row also keeps its `ttft`/`prefill`/`cache` text while a clock is
up: the clock widens its own row, and the other rows pay with a wider gap in front of their stats. The
panel holds the layout it has already drawn, too: while a session is running columns only widen and
stats only leave, so a worker arriving and going away does not shuffle the columns, and a stat that did
not fit is not offered back a second later. The layout recalibrates on a terminal resize or after the
panel has been completely idle for 30 s.

![omp-throughput stalled main and queued worker](https://raw.githubusercontent.com/StudentBlake/omp-throughput/main/docs/img/throughput-stalled.png)

### Latency stats

Measured per response from the provider's own request timestamp:

- **`ttft`**: request sent until the first delta that renders, text or a tool call. Thinking tokens do not
  end the window because they are nothing you can read yet.
- **`prefill`**: prompt tokens (input + cache read + cache write) over the time until the model produced
  *anything*, so a thinking model's reasoning time does not deflate the rate.
- **`cache`**: `cacheRead` over that same prompt, the share the prefix cache served. A backend that reports
  no caching shows nothing rather than a false `0%`.

`ttft` is a duration (`1.8s`), `prefill` carries the `tps` suffix like the decode rate (`3.1k tps`), and
`cache` is a percentage. Every row keeps the values from its last response, and the header carries the
session means of the two timing stats (`ttft μ`, `prefill μ`). `ttft` and the clocks update live while
`prefill` and `cache` land when the response completes, because providers report prompt size and cache
usage only on the finished message. The header keeps its means compact (`prefill μ 3.1k`) without the
unit suffix because the header is the tightest line on the screen.

A tight terminal shows fewer of them: a row gives up `cache`, then `prefill`, then `ttft`, and only then
does it narrow its columns, so the token total is never the thing cut off. Below 108 columns the rows
carry no timing text at all and spend the width on the rate and the clock.

### Header anatomy

```
 Throughput ▇▃█▁▅▃▇▂▆▄▇▄ 77 tps · μ 79 · ttft μ 1.8s · prefill μ 3.1k · 4 active · 3 streaming · 149 tps total · 2.9k tok
            ↑            ↑        ↑      ↑                              ↑          ↑             ↑               ↑
            └─ sparkline of the last 12 completed responses             │          │             │               │
                         └─ TPS of the most recent completed response   │          │             │               │
                                  └─ mean TPS over completed responses  │          │             │               │
                                         └─ mean time to first rendered token, then mean prefill speed           │
                                                                        └─ sessions with a live request          │
                                                                                   └─ sessions currently producing tokens
                                                                                                 └─ sum of the live rates, stalled rows excluded
                                                                                                                 └─ tokens across all sessions
```

The history group appears once the main agent has completed at least one response, the timing group
once a response has produced a first token. The header is trimmed rather than wrapped: when the
terminal is tight, groups leave in the order `tps total` → `streaming` → `active` → sparkline → `tok` →
`μ` → last tps, and only then `prefill μ` and `ttft μ`. A row that still does not fit after giving up its
timing text is clipped at the terminal edge.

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
- **Main stats are incremental.** Each completed main response records its TPS into a 12-sample ring (the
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
│   └── throughput.ts     # the extension (single file, ~1000 lines)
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
  [Header anatomy](#header-anatomy)) and any row that still overflows is clipped at the terminal edge.
