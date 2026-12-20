#!/usr/bin/env python3
"""Render faithful omp-throughput panel PNGs for the README.

Mirrors extensions/throughput.ts: the same color bands, number formats, gauge
arithmetic, column sizing, header trim ladder and row clipping, so a shot is what the
panel draws in a terminal of the same width. The panel targets `columns - 1` because the
widget is indented by one column, so the indent is added while drawing and counted in the
width check, never while fitting.

Uses omp's real theme colors (sampled from a live omp session):
  accent #00B4FF, dim #6B7280, success #00FF88, bg #0F1216, text #E8ECF4.
Braille, block and eighth-block glyphs are drawn as primitives, so the font only needs
the text glyphs; DejaVu Sans Mono is preferred.

    uv run --with pillow docs/render_shots.py
"""
from PIL import Image, ImageDraw, ImageFont
import os
import sys

# --- palette (sampled from omp titanium-dark truecolor escapes) ---
BG    = (15, 18, 22)
ACCENT= (0, 180, 255)
DIM   = (107, 114, 128)
OK    = (0, 255, 136)
WARN  = (229, 192, 123)
ERR   = (255, 83, 112)
TEXT  = (232, 236, 244)

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("OMP_TP_SHOTS_OUT") or os.path.join(HERE, "img")
PX = 2          # supersample factor for crisp output
PAD = 14        # px padding around the panel
FH = 17         # cell height (line advance) at FS below
FS = 15         # font size
TERMINAL_COLS = 160   # wide enough for all header groups and labels; long model names may ellipsize

FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/dejavu/DejaVuSansMono.ttf",
    "C:/Windows/Fonts/DejaVuSansMono.ttf",
    "C:/Windows/Fonts/CascadiaCode.ttf",
    "C:/Windows/Fonts/CascadiaMono.ttf",
    "C:/Windows/Fonts/consola.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
]
# Only text glyphs: braille, blocks and eighths are drawn as rectangles.
NEED_GLYPHS = "Throughpu tcivlasdiomk·μ✓◇…0123456789"


def resolve_font():
    """First candidate that exists and, when fontTools is available, covers the text glyphs."""
    try:
        from fontTools.ttLib import TTFont  # optional coverage check
    except ImportError:
        TTFont = None
    for path in FONT_CANDIDATES:
        if not os.path.exists(path):
            continue
        if TTFont is None:
            return path, "unchecked"
        try:
            cmap = TTFont(path, fontNumber=0).getBestCmap()
        except Exception:
            continue
        if not {c for c in NEED_GLYPHS if ord(c) not in cmap}:
            return path, "complete"
    sys.exit("no usable monospace font with the panel's glyphs; add one to FONT_CANDIDATES")


FONT_PATH, COVERAGE = resolve_font()
font = ImageFont.truetype(FONT_PATH, FS * PX)
cw = font.getlength("M")     # monospace cell width
ch = FH * PX                 # cell height (line advance)

# --- constants mirrored from extensions/throughput.ts ---
FAST_TPS, MEDIUM_TPS = 50, 20
FAST_TTFT_MS, MEDIUM_TTFT_MS = 1_000, 3_000
FAST_PREFILL_TPS, MEDIUM_PREFILL_TPS = 2_000, 500
FAST_CACHE_PCT, MEDIUM_CACHE_PCT = 80, 40
TIMING_MIN_COLS = 108
LABEL_MIN, LABEL_MAX, MODEL_MIN, MODEL_MAX = 8, 24, 14, 32
GAUGE_W, BADGEW, GAUGE_FLOOR = 9, 8, 40
# Stat fields start at the width the shot's values need and only widen, up to these ceilings, exactly
# like the panel's latch: the first build of a shot measures, the drawn build pads.
FIELD_MAX = {"ttft": 6, "prefill": 8, "cache": 4, "tokens": 5}
FIELDS = dict.fromkeys(FIELD_MAX, 0)
NEED = dict.fromkeys(FIELD_MAX, 0)
COLS = max(20, TERMINAL_COLS - 1)   # the widget is drawn one column in
SHOW_TIMING = max(60, COLS) >= TIMING_MIN_COLS
WIDTH = {"label": LABEL_MIN, "model": MODEL_MIN, "timing": 3}


def speed_col(v):
    return OK if v >= FAST_TPS else WARN if v >= MEDIUM_TPS else ERR


def latency_col(ms):
    return OK if ms <= FAST_TTFT_MS else WARN if ms <= MEDIUM_TTFT_MS else ERR


def prefill_col(tps):
    return OK if tps >= FAST_PREFILL_TPS else WARN if tps >= MEDIUM_PREFILL_TPS else ERR


def cache_col(pct):
    return OK if pct >= FAST_CACHE_PCT else WARN if pct >= MEDIUM_CACHE_PCT else ERR


def fmt_rate(tps):
    return f"{tps:.1f}" if tps < 10 else str(round(tps))


def fmt_tokens(tokens):
    if tokens >= 1_000_000:
        return f"{tokens / 1_000_000:.1f}m"
    if tokens >= 1_000:
        return f"{tokens / 1_000:.1f}k"
    return str(round(tokens))


def fmt_duration(ms):
    if ms < 1_000:
        return f"{int(ms + 0.5)}ms"
    total_seconds = int(ms / 1_000 + 0.5)
    if total_seconds < 60:
        return f"{ms / 1_000:.1f}s"
    minutes = total_seconds // 60
    seconds = total_seconds % 60
    return f"{minutes}m{seconds:02d}s"


def fmt_compact(rate):
    if rate >= 1_000_000:
        return f"{rate / 1_000_000:.1f}m"
    if rate >= 10_000:
        return f"{round(rate / 1_000)}k"
    if rate >= 1_000:
        return f"{rate / 1_000:.1f}k"
    return str(round(rate))


def truncate(value, width):
    if len(value) <= width:
        return value
    if width <= 1:
        return value[:width]
    return value[: width - 1] + "…"


def pad(value, width):
    return truncate(value, width).ljust(width)

def format_model(model, width):
    name, separator, effort = model.rpartition(":")
    if not separator:
        return pad(model, width)
    suffix = f":{effort}"
    name_width = max(0, width - len(suffix))
    return (truncate(name, name_width) + suffix).ljust(width)


def field(value, key):
    """A value in a field: padding after it, so its label stays attached and only trailing space moves."""
    NEED[key] = min(FIELD_MAX[key], max(NEED[key], len(value)))
    return value.ljust(max(1, FIELDS[key]))


def row(segs):
    """A line is a list of (text, color) segments."""
    return segs


def text_of(segs):
    return "".join(t for t, _ in segs)


MARK = ("\x00", DIM)


def static_of(segs):
    """Width of the stats block a row draws before its activity text. Mirrors staticWidth()."""
    texts = [t for t, _ in segs]
    if MARK[0] not in texts:
        return len(text_of(segs))
    return len("".join(texts[: texts.index(MARK[0])]))


def natural(segs, activity_col):
    """Width a row needs: its stats block (at least the shared column), two spaces, the activity.

    Mirrors rowWidth().
    """
    texts = [t for t, _ in segs]
    if MARK[0] not in texts:
        return len(text_of(segs))
    i = texts.index(MARK[0])
    left = max(activity_col, len("".join(texts[:i])))
    right = len("".join(texts[i + 1:]).lstrip())
    return left + (2 if right else 0) + right


def expand(segs, activity_col):
    """Pad the stats block out to the shared activity column. Mirrors drawRow()."""
    texts = [t for t, _ in segs]
    if MARK[0] not in texts:
        return segs
    i = texts.index(MARK[0])
    stats, activity = segs[:i], segs[i + 1:]
    activity[0] = (activity[0][0].lstrip(), activity[0][1])
    gap = max(2, activity_col - len(text_of(stats)))
    return stats + [(" " * gap, DIM)] + activity


def fit_columns(label_need, model_need, build):
    """Size the text columns to content, then give room back until every row fits.

    Same ladder as renderPanel(): give up timing groups (cache, then prefill, then ttft), then name
    padding, then the model column, then the name column.
    """
    global FIELDS, NEED
    ideal = min(LABEL_MAX, max(LABEL_MIN, label_need))
    WIDTH["label"] = ideal
    effort = MODEL.rsplit(":", 1)[-1] if ":" in MODEL else ""
    model_min = max(MODEL_MIN, len(effort) + 2)
    WIDTH["model"] = max(model_min, min(MODEL_MAX, max(MODEL_MIN, model_need)))
    WIDTH["timing"] = 3
    NEED = dict.fromkeys(FIELD_MAX, 0)
    build()               # measure pass: values print at their natural width and record what they need
    FIELDS = dict(NEED)
    for _ in range(40):
        lines = build()
        activity_col = max(static_of(ln) for ln in lines) + 2
        if max(natural(ln, activity_col) for ln in lines) <= COLS:
            break
        if WIDTH["timing"] > 0:
            WIDTH["timing"] -= 1
        elif WIDTH["label"] > ideal:
            WIDTH["label"] = max(LABEL_MIN, min(WIDTH["label"] - 2, label_need))
        elif WIDTH["model"] > model_min:
            WIDTH["model"] = max(model_min, WIDTH["model"] - 2)
        elif WIDTH["label"] > LABEL_MIN:
            WIDTH["label"] = max(LABEL_MIN, WIDTH["label"] - 2)
        else:
            break
    return WIDTH["label"], WIDTH["model"]


def fit(groups):
    """Drop the least useful group until the joined header fits: mirrors fitHeader()."""
    kept = list(groups)
    # Groups join with single spaces, so the separators count toward the width.
    while kept and sum(len(text_of(s)) for s, _ in kept) + len(kept) - 1 > COLS:
        ranks = [(r, i) for i, (_, r) in enumerate(kept) if r > 0]
        if not ranks:
            break
        del kept[max(ranks)[1]]
    return [s for s, _ in kept]


def dot():
    return [("· ", DIM)]

def sep():
    """Between two stat groups in a row: the header supplies its own leading space, a row does not."""
    return [(" · ", DIM)]



def gauge(value, scale):
    """▕███▋·····▏ : nine inner cells, eighths for the partial cell."""
    fraction = max(0.0, min(1.0, value / scale)) if scale > 0 else 0.0
    eighths = round(fraction * GAUGE_W * 8)
    full, rest = divmod(eighths, 8)
    fill = "█" * full
    used = full
    if full < GAUGE_W and rest > 0:
        fill += "▏▎▍▌▋▊▉"[rest - 1]
        used += 1
    return [("▕", DIM), (fill, speed_col(value)), (("·" * (GAUGE_W - used)) + "▏", DIM)]


def spark(values):
    """Render a 12-wide sparkline; green blocks scaled to the series min/max."""
    bars = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]
    lo, hi = min(values), max(values)
    out = []
    if 12 - len(values) > 0:
        out.append(("·" * (12 - len(values)), DIM))
    for v in values:
        lvl = 4 if hi - lo < 1e-6 else min(7, max(0, round((v - lo) / (hi - lo) * 7)))
        out.append((bars[lvl], speed_col(v)))
    return out


def timing_segs(ttft_ms, prefill_tps, cache_pct=None):
    """`ttft 1.4s · prefill 3.1k tps · cache 97%`, gated by the level fit_columns() settled on."""
    level = WIDTH["timing"]
    groups = []
    if ttft_ms and level >= 1:
        groups.append([("ttft ", DIM),
                       (field(fmt_duration(ttft_ms), "ttft"), latency_col(ttft_ms))])
    if prefill_tps and level >= 2:
        groups.append([("prefill ", DIM),
                       (field(f"{fmt_compact(prefill_tps)} tps", "prefill"), prefill_col(prefill_tps))])
    if cache_pct and level >= 3:
        groups.append([("cache ", DIM),
                       (field(f"{max(1, round(cache_pct))}%", "cache"), cache_col(cache_pct))])
    segs = []
    for i, group in enumerate(groups):
        if i:
            segs += sep()
        segs += group
    return segs


def header(groups):
    """Join surviving groups the way renderPanel does: single spaces between them."""
    joined = []
    for i, segs in enumerate(groups):
        if i:
            joined.append((" ", DIM))
        joined += segs
    return row(joined)


def header_idle():
    return header([
        [("Throughput", ACCENT)],
        dot() + [("0 active", TEXT)],
        dot() + [("0 streaming", TEXT)],
        dot() + [("0 ", DIM), ("tok", DIM)],
        dot() + [("0.0 ", ERR), ("tps total", DIM)],
    ])


def header_live(active, streaming, total_tps, total_tok, hist=None,
                ttft_ms=None, prefill_tps=None):
    """Ranked groups: the highest rank leaves the header first, 0 never leaves."""
    built = []

    def add(segs, rank):
        built.append([segs, rank])

    add([("Throughput", ACCENT)], 0)
    if hist:
        mean = sum(hist) / len(hist)
        add(spark(hist), 55)
        add([(f"{fmt_rate(hist[-1])} ", speed_col(hist[-1])), ("tps", DIM)], 40)
        add(dot() + [("μ ", DIM), (f"{fmt_rate(mean)}", speed_col(mean))], 45)
        if ttft_ms and SHOW_TIMING:
            add(dot() + [("ttft μ ", DIM), (fmt_duration(ttft_ms), latency_col(ttft_ms))], 10)
        if prefill_tps and SHOW_TIMING:
            add(dot() + [("prefill μ ", DIM),
                         (fmt_compact(prefill_tps), prefill_col(prefill_tps))], 20)
    add(dot() + [(f"{active} active", TEXT)], 60)
    add(dot() + [(f"{streaming} streaming", TEXT)], 70)
    add(dot() + [(f"{fmt_tokens(total_tok)} ", DIM), ("tok", DIM)], 50)
    add(dot() + [(f"{fmt_rate(total_tps)} ", speed_col(total_tps)), ("tps total", DIM)], 80)
    return header(fit(built))


def wrow(icon, icon_col, name, name_col, badg, badg_col, model, gauge_segs, tail, tok,
         timing=None):
    """One session row: identity and stats on the left, then the activity text at the end.

    Every row shares the activity column the panel measured, so the timing stats and token total hold
    their place while a gauge, a clock or a tool name grows to the right. Mirrors drawRow().
    """
    left = [(icon, icon_col), (" ", DIM), (pad(name, WIDTH["label"]), name_col), ("  ", DIM)]
    left += [(pad(badg, BADGEW), badg_col)] if badg else [(" " * BADGEW, DIM)]
    left += [("  ", DIM), (format_model(model, WIDTH["model"]), DIM), ("  ", DIM)]
    stats = timing_segs(*(timing or (None, None, None)))
    tokens = [(f"{field(fmt_tokens(tok), 'tokens')} tok", DIM)]
    stats += sep() + tokens if stats else tokens
    activity = list(gauge_segs or []) + ([(" ", DIM)] if gauge_segs else []) + list(tail)
    return row(left + stats + [MARK] + activity)


def streaming(icon, name, badge_name, model, tps, tok, scale, badge_col=DIM, timing=None,
              name_col=ACCENT):
    return wrow(icon, ACCENT, name, name_col, badge_name, badge_col, model, gauge(tps, scale),
                [(f"{fmt_rate(tps)} tps", speed_col(tps))], tok, timing)


def stalled(name, badge_name, model, gap_ms, steady_tps, tok, badge_col=DIM, name_col=ACCENT,
            timing=None):
    """A stalled row keeps its stats: the clock only widens its own head."""
    tail = [("stall ", DIM), (fmt_duration(gap_ms), latency_col(gap_ms))]
    if steady_tps > 0:
        tail += [(" · ", DIM), (f"{fmt_rate(steady_tps)} tps", speed_col(steady_tps))]
    return wrow("⠹", WARN, name, name_col, badge_name, badge_col, model, gauge(0, 1), tail, tok, timing)


def waiting(name, badge_name, model, wait_ms, tok, badge_col=DIM, name_col=ACCENT, timing=None):
    """A waiting row keeps its stats for the same reason."""
    tail = [("wait ", DIM), (fmt_duration(wait_ms), latency_col(wait_ms))]
    return wrow("⠹", ACCENT, name, name_col, badge_name, badge_col, model, gauge(0, 1), tail, tok, timing)


def resting(icon, icon_col, label, name, badge_name, model, rate, tok, badge_col=DIM, timing=None):
    tail = [(label, DIM), (" · ", DIM)]
    if label != "done":
        tail += [("last ", DIM)]
    tail += [(f"{fmt_rate(rate)} tps", DIM)]
    return wrow(icon, icon_col, name, DIM, badge_name, badge_col, model, None, tail, tok, timing)


MODEL = "mistralai/NemoChonk-Nano-95B-A7B-Preview:max"

_ASC, _DESC = font.getmetrics()
_EM_H = _ASC + _DESC
# A terminal block fills its cell, but the em box here is taller than the line advance, so gauges on
# neighbouring rows would fuse into one slab. The block box is the line advance less a hair of gutter,
# centred on the digits it sits beside.
BLOCK_H = ch - 2 * PX


def _draw_braille(d, x, y, code, col):
    """Draw a braille pattern (U+2800..U+28FF) as a 2x4 dot grid."""
    cols = [x + 0.27 * cw, x + 0.62 * cw]
    rows = [y + _EM_H * 0.16, y + _EM_H * 0.40, y + _EM_H * 0.64, y + _EM_H * 0.88]
    pos = {1: (0, 0), 2: (0, 1), 3: (0, 2), 4: (1, 0), 5: (1, 1), 6: (1, 2), 7: (0, 3), 8: (1, 3)}
    bits = code - 0x2800
    r = max(1.0, 0.15 * cw)
    for i in range(8):
        if bits & (1 << i):
            ci, ri = pos[i + 1]
            cx, cy = cols[ci], rows[ri]
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=col)


def _draw_cell(d, x, y, ch_, col):
    """Render one cell: braille as dots, blocks and eighths as rects, the rest via font."""
    o = ord(ch_)
    if 0x2800 <= o <= 0x28FF:
        _draw_braille(d, x, y, o, col)
        return
    top = y + (_ASC - BLOCK_H) / 2
    if 0x2581 <= o <= 0x2588:          # lower blocks ▁..█
        h = BLOCK_H * (o - 0x2580) / 8
        d.rectangle([x, top + BLOCK_H - h, x + cw, top + BLOCK_H], fill=col)
    elif 0x2589 <= o <= 0x258F:        # left blocks ▉..▏
        d.rectangle([x, top, x + cw * (0x2590 - o) / 8, top + BLOCK_H], fill=col)
    elif o == 0x2595:                  # right one eighth block ▕
        d.rectangle([x + cw * 7 / 8, top, x + cw, top + BLOCK_H], fill=col)
    else:
        d.text((x, y), ch_, font=font, fill=col)


def render(name, lines):
    """Draw one panel, clipping rows to the width the live panel would use."""
    drawn = []
    # The header has no activity text, so the shared column comes from the session rows only.
    rows = [ln for ln in lines if any(t == MARK[0] for t, _ in ln)]
    activity_col = max((static_of(ln) for ln in rows), default=0) + 2
    for ln in (expand(ln, activity_col) for ln in lines):
        chars = [(c, col) for text, col in ln for c in text]
        if len(chars) > COLS:            # clipLine: the tail is clipped, never wrapped
            chars = chars[: COLS - 1] + [("…", DIM)]
        drawn.append([(" ", DIM)] + chars)   # the widget's one-column indent
    width = max(len(ln) for ln in drawn)
    px_w = int(width * cw) + PAD * 2 * PX
    height = len(drawn) * ch + PAD * 2 * PX
    img = Image.new("RGB", (px_w, height), BG)
    d = ImageDraw.Draw(img)
    for i, ln in enumerate(drawn):
        y = PAD * PX + i * ch
        x = PAD * PX
        for ch_, col in ln:
            _draw_cell(d, x, y, ch_, col)
            x += cw
    # downscale for anti-aliasing
    img = img.resize((px_w // PX, height // PX), Image.LANCZOS)
    path = os.path.join(OUT, name)
    img.save(path)
    print(f"wrote {path} {img.size} cols={WIDTH['label']}/{WIDTH['model']} timing={WIDTH['timing']}")
    for ln in drawn:
        line = "".join(c for c, _ in ln)
        print(f"  {len(ln):>3} {line}" + ("" if len(ln) <= TERMINAL_COLS else " OVERFLOW"))


HIST_MAIN = [88, 72, 95, 60, 80, 70, 92, 65, 85, 75, 90, 77]
TTFT, PREFILL, CACHE = 1_840, 3_120, 97
MODEL_NEED = len(MODEL)

os.makedirs(OUT, exist_ok=True)
print(f"font: {FONT_PATH} ({COVERAGE}), budget={COLS} cols, "
      f"timing={'on' if SHOW_TIMING else 'off'}\n")


def shot_idle():
    return [
        header_idle(),
        resting("·", DIM, "idle", "main", None, MODEL, 0, 0),
    ]


def shot_main():
    return [
        header_live(active=1, streaming=1, total_tps=76, total_tok=502),
        streaming("⠋", "main", None, MODEL, 76, 502, 76),
    ]


def shot_subagents():
    return [
        header_live(active=4, streaming=3, total_tps=149, total_tok=2_900, hist=HIST_MAIN,
                    ttft_ms=TTFT, prefill_tps=PREFILL),
        streaming("⠴", "main", None, MODEL, 76, 1_200, 76, timing=(TTFT, PREFILL, CACHE)),
        streaming("⠸", "IndexPools", "task", MODEL, 42, 780, 76, DIM, (1_240, 4_180, 88)),
        streaming("⠹", "AuditEvents", "scout", MODEL, 31, 410, 76, ACCENT, (2_650, 1_420, 64)),
        resting("✓", OK, "done", "RenderPreview", "design", MODEL, 51, 492, WARN,
                (980, 2_640, 91)),
    ]


def shot_stalled():
    return [
        header_live(active=3, streaming=2, total_tps=24, total_tok=1_400, hist=HIST_MAIN,
                    ttft_ms=TTFT, prefill_tps=PREFILL),
        stalled("main", None, MODEL, 6_200, 58, 1_020, timing=(TTFT, PREFILL, CACHE)),
        waiting("ProbeCache", "scout", MODEL, 47_300, 0, ACCENT, timing=(2_650, 1_420, 55)),
        streaming("⠙", "LinkAudit", "task", MODEL, 24, 380, GAUGE_FLOOR, DIM, (3_400, 640, 12)),
    ]


def shot_pi():
    return [
        header_live(active=1, streaming=1, total_tps=68, total_tok=1_100,
                    hist=[95, 60, 80, 72, 88, 65, 90, 70, 82, 68],
                    ttft_ms=TTFT, prefill_tps=PREFILL),
        streaming("⠙", "main", None, MODEL, 68, 1_100, 68, timing=(TTFT, PREFILL, CACHE)),
    ]


# label_need is the longest printed name, and the main row always prints `main`.
SHOTS = [
    ("throughput-idle.png", shot_idle, 4),
    ("throughput-main.png", shot_main, 4),
    ("throughput-subagents.png", shot_subagents, len("RenderPreview")),
    ("throughput-stalled.png", shot_stalled, len("ProbeCache")),
    ("throughput-pi.png", shot_pi, 4),
]

for name, build, label_need in SHOTS:
    fit_columns(label_need, MODEL_NEED, build)
    render(name, build())
