import { basename, extname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Theme = ExtensionContext["ui"]["theme"];
type SessionRole = "main" | "worker";
type SessionPhase = "waiting" | "streaming" | "tool" | "complete";

interface SessionThroughput {
	readonly sessionId: string;
	readonly role: SessionRole;
	readonly order: number;
	label: string;
	model: string;
	thinkingLevel: string;
	phase: SessionPhase;
	toolName?: string;
	messageStartedAt: number;
	firstTokenAt: number;
	/** Wall clock of the most recent streamed delta; its gap to now is the stall duration. */
	lastTokenAt: number;
	/** Rate in force when the stream fell silent; shown beside the stall clock. */
	steadyTps: number;
	/** Wall clock of the newest `turn_start` whose response has not produced a token yet; 0 when idle. */
	turnStartedAt: number;
	requestStartedAt: number;
	/** Last completed measurements. Kept across turns so the panel never blanks them. */
	ttftMs: number;
	/** Prompt tokens the model had to compute for the last response: `input + cacheWrite`, cache hits excluded. */
	prefillTokens: number;
	prefillTps: number;
	/** Share of the prompt served from the prefix cache, printed once the backend reports caching. */
	cacheHitPct: number;
	/** Sticky once any response carries cache fields: tells a bust from a backend without caching. */
	cacheReported: boolean;
	/** The same measurements for the turn in flight; these are what feed the session means. */
	turnTtftMs?: number;
	turnPrefillTokens: number;
	turnPrefillMs: number;
	messageChars: number;
	messageTokens: number;
	totalTokens: number;
	tps: number;
	updatedAt: number;
	completedAt?: number;
	messageOpen: boolean;
}

interface ThroughputRegistry {
	readonly version: 1;
	nextOrder: number;
	mainSessionId?: string;
	readonly sessions: Map<string, SessionThroughput>;
}

const REGISTRY_KEY = Symbol.for("omp.throughput.registry.v1");
const UI_INTERVAL_MS = 200;
const COMPLETED_RETENTION_MS = 3_000;
const STALE_SESSION_MS = 10 * 60_000;
/**
 * A request in flight is proof of life with nothing streaming: a local server queued behind another job,
 * or chewing through a huge prompt, is silent for minutes, and the wait clock on its row is the only
 * thing that says so. Longer than the window `formatDuration` prints, so a row outlives its own clock.
 */
const STALE_PENDING_MS = 60 * 60_000;
const SPARK_LENGTH = 12;
const MAX_WORKER_ROWS = 8;
const FAST_TPS = 50;
const MEDIUM_TPS = 20;
const FAST_TTFT_MS = 1_000;
const MEDIUM_TTFT_MS = 3_000;
const FAST_PREFILL_TPS = 2_000;
const MEDIUM_PREFILL_TPS = 500;
/** Prompt-cache share bands: a cache bust is what turns a fast model into a slow first token. */
const FAST_CACHE_PCT = 80;
const MEDIUM_CACHE_PCT = 40;
/** A wait this long is two clocks disagreeing, and it still covers the longest clock the row can print. */
const MAX_TTFT_MS = 60 * 60_000;
/** Shortest window a prefill rate can come from; under it the number measures scheduling, not reading. */
const MIN_PREFILL_MS = 200;
/** Above this a prefill rate means the provider's own timestamps disagree, since no backend reads that fast. */
const MAX_PREFILL_TPS = 1_000_000;
/** Silence in an open stream after which a row reports a stall instead of the averaged rate. */
const STALL_MS = 1_000;
const GAUGE_FLOOR = 40;
const WORKER_GAUGE_WIDTH = 9;
const AGENT_BADGE_WIDTH = 8;
const LABEL_MIN = 8;
const LABEL_MAX = 24;
const MODEL_MIN = 14;
const MODEL_MAX = 32;
const TIMING_MIN_COLS = 108;
/** The row timing group at full width: `ttft`, `prefill` and `cache`. */
const FULL_TIMING_LEVEL = 3;
/** A fully idle panel for this many frames (30 s) recalibrates the latched layout. */
const LAYOUT_IDLE_RESET_FRAMES = 150;
/**
 * Ceiling for each stat field: the widest value plus unit its format can print. The panel starts every
 * field at the width its values actually need and only widens it from there, so an idle row does not
 * reserve room for a number it will never print.
 */
const TTFT_MAX = 6;
const PREFILL_MAX = 8;
const CACHE_MAX = 4;
const TOKENS_MAX = 5;
/** Tool names are activity text: they give up columns to the terminal edge, never to the stats. */
const TOOL_MAX = 28;
const TRACK = "·";
const BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const PARTIAL_BLOCKS = [" ", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function isThroughputRegistry(value: unknown): value is ThroughputRegistry {
	return (
		value !== null &&
		typeof value === "object" &&
		"version" in value &&
		value.version === 1 &&
		"nextOrder" in value &&
		typeof value.nextOrder === "number" &&
		"sessions" in value &&
		value.sessions instanceof Map
	);
}

function getRegistry(): ThroughputRegistry {
	const existing = Reflect.get(globalThis, REGISTRY_KEY);
	if (isThroughputRegistry(existing)) return existing;

	const created: ThroughputRegistry = {
		version: 1,
		nextOrder: 0,
		sessions: new Map(),
	};
	Reflect.set(globalThis, REGISTRY_KEY, created);
	return created;
}

function estimateTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

function tokensPerSecond(tokens: number, durationMs: number): number {
	return durationMs > 0 ? (tokens * 1000) / durationMs : 0;
}

function speedColor(theme: Theme, tps: number, text: string): string {
	if (tps >= FAST_TPS) return theme.fg("success", text);
	if (tps >= MEDIUM_TPS) return theme.fg("warning", text);
	return theme.fg("error", text);
}

function latencyColor(theme: Theme, ms: number, text: string): string {
	if (ms <= FAST_TTFT_MS) return theme.fg("success", text);
	if (ms <= MEDIUM_TTFT_MS) return theme.fg("warning", text);
	return theme.fg("error", text);
}

function prefillColor(theme: Theme, tps: number, text: string): string {
	if (tps >= FAST_PREFILL_TPS) return theme.fg("success", text);
	if (tps >= MEDIUM_PREFILL_TPS) return theme.fg("warning", text);
	return theme.fg("error", text);
}

function cacheColor(theme: Theme, percent: number, text: string): string {
	if (percent >= FAST_CACHE_PCT) return theme.fg("success", text);
	if (percent >= MEDIUM_CACHE_PCT) return theme.fg("warning", text);
	return theme.fg("error", text);
}

function formatRate(tps: number): string {
	if (tps < 10) return tps.toFixed(1);
	if (tps < 100) return tps.toFixed(0);
	return Math.round(tps).toString();
}

function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}m`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return Math.round(tokens).toString();
}

function formatDuration(ms: number): string {
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	const totalSeconds = Math.round(ms / 1_000);
	if (totalSeconds < 60) return `${(ms / 1_000).toFixed(1)}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function formatCompactRate(rate: number): string {
	if (rate >= 1_000_000) return `${(rate / 1_000_000).toFixed(1)}m`;
	if (rate >= 10_000) return `${Math.round(rate / 1_000)}k`;
	if (rate >= 1_000) return `${(rate / 1_000).toFixed(1)}k`;
	return Math.round(rate).toString();
}

function truncate(value: string, width: number): string {
	if (value.length <= width) return value;
	if (width <= 1) return value.slice(0, width);
	return `${value.slice(0, width - 1)}…`;
}

function pad(value: string, width: number): string {
	return truncate(value, width).padEnd(width);
}

// Keep the effort suffix intact and truncate only the model name.
function formatModel(model: string, thinkingLevel: string, width: number): string {
	const suffix = `:${thinkingLevel}`;
	const nameWidth = Math.max(0, width - suffix.length);
	return `${truncate(model, nameWidth)}${suffix}`.padEnd(width);
}

/** A value in a field: padding goes after it, so its label stays attached and only trailing space moves. */
function field(value: string, width: number): string {
	return value.padEnd(Math.max(1, width));
}

function visibleLength(text: string): number {
	return text.replace(/\u001b\[[0-9;]*m/g, "").length;
}

/** A column takes its content width, bounded so rows stay comparable from turn to turn. */
function columnWidth(need: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, need));
}

const RESET = "\u001b[0m";

// The panel is a fixed block above the editor, so no line may reach the terminal edge and wrap: the
// tail is clipped instead. Color escapes are copied without counting, and the reset goes last in case
// the cut lands inside a colored span.
function clipLine(line: string, cols: number): string {
	if (visibleLength(line) <= cols) return line;
	let out = "";
	let visible = 0;
	for (let index = 0; index < line.length; index++) {
		const char = line[index];
		if (char === "\u001b") {
			const end = line.indexOf("m", index);
			if (end === -1) break;
			out += line.slice(index, end + 1);
			index = end;
			continue;
		}
		if (visible >= cols - 1) break;
		out += char;
		visible++;
	}
	return `${out}…${RESET}`;
}

/** Divides a row into the stats block that never moves and the activity text that follows it. */
const ACTIVITY_MARK = "\x00";

/** Width of the static part of a row: identity, timing stats and token total. */
function staticWidth(line: string): number {
	const mark = line.indexOf(ACTIVITY_MARK);
	return mark === -1 ? visibleLength(line) : visibleLength(line.slice(0, mark));
}

/** Width the row needs: its static block (at least `minStatic`), one space, the activity text. */
function rowWidth(line: string, minStatic = 0): number {
	const mark = line.indexOf(ACTIVITY_MARK);
	if (mark === -1) return visibleLength(line);
	const activity = line.slice(mark + 1).replace(/^\s+/, "");
	const left = Math.max(minStatic, visibleLength(line.slice(0, mark)));
	return left + (activity === "" ? 0 : 1 + visibleLength(activity));
}

/**
 * The row as drawn: the stats block padded out to the activity column, then the live text. The column is
 * two spaces behind the widest stats block, so it only moves when the identity or timing columns change,
 * and the gauge, rate, clock and tool name all grow to the right, where the terminal edge clips them.
 */
function drawRow(line: string, activityColumn: number): string {
	const mark = line.indexOf(ACTIVITY_MARK);
	if (mark === -1) return line;
	const stats = line.slice(0, mark);
	const activity = line.slice(mark + 1).replace(/^\s+/, "");
	if (activity === "") return stats;
	return `${stats}${" ".repeat(Math.max(2, activityColumn - visibleLength(stats)))}${activity}`;
}

interface HeaderGroup {
	readonly text: string;
	/** Leaves the header first when it overflows, largest value first; `0` never leaves. */
	readonly dropRank: number;
}

interface HeaderFit {
	readonly texts: string[];
	/** The lowest `dropRank` the frame had to give up, or `Infinity` when nothing left the header. */
	readonly floor: number;
}

// The header is trimmed, never wrapped. Groups leave from the least informative to the most, so the
// timing group is the last thing standing and the line always stays on one row. `floor` is what the
// caller latches, so a group that left the header for one frame does not come back the next.
function fitHeader(cols: number, groups: readonly HeaderGroup[]): HeaderFit {
	const kept = [...groups];
	let floor = Number.POSITIVE_INFINITY;
	for (;;) {
		const texts = kept.map((group) => group.text);
		if (kept.length === 0 || visibleLength(texts.join(" ")) <= cols) return { texts, floor };
		let cheapest = -1;
		for (let i = 0; i < kept.length; i++) {
			const dropRank = kept[i].dropRank;
			if (dropRank > 0 && (cheapest === -1 || dropRank > kept[cheapest].dropRank)) cheapest = i;
		}
		if (cheapest === -1) return { texts, floor };
		floor = kept[cheapest].dropRank;
		kept.splice(cheapest, 1);
	}
}

function renderGauge(theme: Theme, tps: number, scale: number, width: number): string {
	const fraction = scale > 0 ? Math.min(1, Math.max(0, tps / scale)) : 0;
	const eighths = Math.round(fraction * width * 8);
	const full = Math.floor(eighths / 8);
	const remainder = eighths % 8;
	let fill = "█".repeat(full);
	let used = full;

	if (full < width && remainder > 0) {
		fill += PARTIAL_BLOCKS[remainder];
		used++;
	}

	return (
		theme.fg("dim", "▕") +
		speedColor(theme, tps, fill) +
		theme.fg("dim", `${TRACK.repeat(width - used)}▏`)
	);
}

function renderSparkline(theme: Theme, history: readonly number[]): string {
	const values = history.slice(-SPARK_LENGTH);
	if (values.length === 0) return theme.fg("dim", TRACK.repeat(SPARK_LENGTH));

	let minimum = Infinity;
	let maximum = 0;
	for (const value of values) {
		minimum = Math.min(minimum, value);
		maximum = Math.max(maximum, value);
	}
	const range = maximum - minimum;
	let result = theme.fg("dim", TRACK.repeat(SPARK_LENGTH - values.length));

	for (const value of values) {
		const level =
			range < 1e-6
				? maximum > 0
					? 4
					: 0
				: Math.min(7, Math.max(0, Math.round(((value - minimum) / range) * 7)));
		result += speedColor(theme, value, BLOCKS[level]);
	}
	return result;
}

function sessionLabel(ctx: ExtensionContext): string {
	const explicitName = ctx.sessionManager.getSessionName();
	if (explicitName) return explicitName;

	const sessionFile = ctx.sessionManager.getSessionFile();
	if (sessionFile) {
		const extension = extname(sessionFile);
		return basename(sessionFile, extension);
	}
	return ctx.sessionManager.getSessionId().slice(0, 8);
}

function modelLabel(ctx: ExtensionContext): string {
	const model = ctx.model;
	return model ? `${model.provider}/${model.id}` : "unknown-model";
}

function outputTokens(message: unknown, includeZero = false): number | undefined {
	if (message === null || typeof message !== "object" || !("usage" in message)) return undefined;
	const usage = message.usage;
	if (usage === null || typeof usage !== "object" || !("output" in usage)) return undefined;
	const value = usage.output;
	return typeof value === "number" && Number.isFinite(value) && (includeZero ? value >= 0 : value > 0)
		? value
		: undefined;
}

interface PromptCache {
	readonly input: number;
	readonly cached: number;
	readonly wrote: number;
}

// `input` excludes cached tokens. Omp's cache rate divides cacheRead by input + cacheRead.
function promptCache(message: unknown): PromptCache {
	const size = (usage: object, name: string): number => {
		const value = (usage as Record<string, unknown>)[name];
		return typeof value === "number" && value > 0 ? value : 0;
	};
	if (message === null || typeof message !== "object" || !("usage" in message)) {
		return { input: 0, cached: 0, wrote: 0 };
	}
	const usage = message.usage;
	if (usage === null || typeof usage !== "object") return { input: 0, cached: 0, wrote: 0 };
	const cached = size(usage, "cacheRead");
	const wrote = size(usage, "cacheWrite");
	const input = size(usage, "input");
	return { input, cached, wrote };
}

function requestStartedAt(message: unknown): number {
	if (message === null || typeof message !== "object" || !("timestamp" in message)) return 0;
	const value = message.timestamp;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function messageMetric(
	message: unknown,
	key: "duration" | "ttft" | "completedAt",
): number | undefined {
	if (message === null || typeof message !== "object" || !(key in message)) return undefined;
	const value = (message as Record<string, unknown>)[key];
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// Omp records TTFT from request start to the first token, including thinking.
function updateTiming(session: SessionThroughput, message: unknown): void {
	if (session.requestStartedAt === 0) session.requestStartedAt = requestStartedAt(message);
	const cache = promptCache(message);
	const prompt = cache.input + cache.cached + cache.wrote;
	if (prompt > 0) {
		session.prefillTokens = cache.input + cache.wrote;
		const cacheBase = cache.input + cache.cached;
		session.cacheHitPct = cacheBase > 0 ? (cache.cached / cacheBase) * 100 : 0;
		if (cache.cached > 0 || cache.wrote > 0) session.cacheReported = true;
	}
	const reportedTtft = messageMetric(message, "ttft");
	const fallbackTtft =
		session.requestStartedAt > 0 && session.firstTokenAt > 0
			? session.firstTokenAt - session.requestStartedAt
			: undefined;
	const ttft = reportedTtft ?? fallbackTtft;
	if (
		ttft !== undefined &&
		ttft >= 0 &&
		(reportedTtft !== undefined || (ttft > 0 && ttft <= MAX_TTFT_MS))
	) {
		session.turnTtftMs = ttft;
		session.ttftMs = ttft;
	}
	if (session.prefillTokens > 0 && ttft !== undefined && ttft > 0) {
		const rate = ttft >= MIN_PREFILL_MS ? tokensPerSecond(session.prefillTokens, ttft) : 0;
		if (rate > 0 && rate <= MAX_PREFILL_TPS) {
			session.turnPrefillTokens = session.prefillTokens;
			session.turnPrefillMs = ttft;
			session.prefillTps = rate;
		}
	}
}

// The window between a request going out and the first streamed delta: `wait` while the provider has
// not answered, `prefill` once the response has started. Rendered live, so a stalled request reads as
// a rising clock instead of a stream running at 0 tps.
function pendingInfo(
	session: SessionThroughput,
	timestamp: number,
): { label: string; ms: number } | undefined {
	if (session.firstTokenAt > 0) return undefined;
	const anchor = session.requestStartedAt || session.turnStartedAt;
	if (anchor === 0) return undefined;
	return { label: session.messageOpen ? "prefill" : "wait", ms: Math.max(0, timestamp - anchor) };
}

// A stream that stops delivering is not a stream running slowly: the average over the whole response
// decays for minutes, so the row reports the silence itself and the rate the stream lost.
function stallInfo(
	session: SessionThroughput,
	timestamp: number,
): { label: string; ms: number } | undefined {
	if (session.phase !== "streaming" || session.firstTokenAt === 0 || session.lastTokenAt === 0) {
		return undefined;
	}
	const gap = timestamp - session.lastTokenAt;
	return gap >= STALL_MS ? { label: "stall", ms: gap } : undefined;
}

function clearPending(session: SessionThroughput): void {
	session.turnStartedAt = 0;
	session.requestStartedAt = 0;
}

/** The stat fields a frame reserves, in columns. */
interface StatWidths {
	readonly ttft: number;
	readonly prefill: number;
	readonly cache: number;
	readonly tokens: number;
}

const NO_STATS: StatWidths = { ttft: 0, prefill: 0, cache: 0, tokens: 0 };

/** Fields only widen while a session runs, and never past the widest value the format can print. */
function widenStats(held: StatWidths, need: StatWidths): StatWidths {
	return {
		ttft: Math.min(TTFT_MAX, Math.max(held.ttft, need.ttft)),
		prefill: Math.min(PREFILL_MAX, Math.max(held.prefill, need.prefill)),
		cache: Math.min(CACHE_MAX, Math.max(held.cache, need.cache)),
		tokens: Math.min(TOKENS_MAX, Math.max(held.tokens, need.tokens)),
	};
}

/** The token count a row prints: the response in flight while the main agent streams, totals otherwise. */
function tokenCount(session: SessionThroughput, timestamp: number): string {
	if (session.role === "worker") {
		return formatTokens(session.totalTokens + (session.messageOpen ? session.messageTokens : 0));
	}
	const live = session.phase === "streaming" && pendingInfo(session, timestamp) === undefined;
	return formatTokens(live ? session.messageTokens : session.totalTokens);
}

/** What the fields would need if they were exactly as wide as the values the frame is about to print. */
function measureStats(
	rows: readonly SessionThroughput[],
	level: number,
	timestamp: number,
): StatWidths {
	const printed = (value: string, shown: boolean): number => (shown ? value.length : 0);
	return {
		ttft: Math.max(
			...rows.map((row) => printed(formatDuration(row.ttftMs), row.ttftMs > 0 && level >= 1)),
		),
		prefill: Math.max(
			...rows.map((row) =>
				printed(`${formatCompactRate(row.prefillTps)} tps`, row.prefillTps > 0 && level >= 2),
			),
		),
		cache: Math.max(
			...rows.map((row) =>
				printed(`${Math.round(row.cacheHitPct)}%`, row.cacheReported && level >= 3),
			),
		),
		tokens: Math.max(...rows.map((row) => tokenCount(row, timestamp).length)),
	};
}

/**
 * The row's timing group. `level` is how much of it the row can afford: 1 adds `ttft`, 2 also adds
 * `prefill`, 3 also adds `cache`. A row that will not fit gives up groups in that order before it
 * starts shrinking the name and model columns, so a tight terminal loses the least useful stat rather
 * than clipping the tail mid-word. Each value is padded to the field `widths` reserved for it.
 */
function timingSegment(
	theme: Theme,
	session: SessionThroughput,
	showTiming: boolean,
	separator: string,
	level: number,
	widths: StatWidths,
): string {
	if (!showTiming) return "";
	const parts: string[] = [];
	if (session.ttftMs > 0 && level >= 1) {
		const value = field(formatDuration(session.ttftMs), widths.ttft);
		parts.push(`${theme.fg("dim", "ttft")} ${latencyColor(theme, session.ttftMs, value)}`);
	}
	if (session.prefillTps > 0 && level >= 2) {
		const value = field(`${formatCompactRate(session.prefillTps)} tps`, widths.prefill);
		parts.push(`${theme.fg("dim", "prefill")} ${prefillColor(theme, session.prefillTps, value)}`);
	}
	if (session.cacheReported && level >= 3) {
		const percent = field(`${Math.round(session.cacheHitPct)}%`, widths.cache);
		parts.push(`${theme.fg("dim", "cache")} ${cacheColor(theme, session.cacheHitPct, percent)}`);
	}
	return parts.join(` ${separator} `);
}

function clockSegment(theme: Theme, pending: { label: string; ms: number }): string {
	return `${theme.fg("dim", pending.label)} ${latencyColor(theme, pending.ms, formatDuration(pending.ms))}`;
}

function stallSegment(
	theme: Theme,
	stalled: { label: string; ms: number },
	steadyTps: number,
	separator: string,
): string {
	const clock = clockSegment(theme, stalled);
	if (steadyTps <= 0) return clock;
	return `${clock} ${separator} ${speedColor(theme, steadyTps, `${formatRate(steadyTps)} tps`)}`;
}

// Live rows use decode time so prefill does not create a cumulative ramp.
function currentRate(session: SessionThroughput, timestamp: number): number {
	if (session.phase !== "streaming" || session.firstTokenAt === 0) return session.tps;
	return tokensPerSecond(session.messageTokens, timestamp - session.firstTokenAt);
}

/** The rate a row may claim: a stalled stream reports no rate at all, only its silence. */
function displayRate(session: SessionThroughput, timestamp: number): number {
	return stallInfo(session, timestamp) === undefined ? currentRate(session, timestamp) : 0;
}
const AGENT_BADGE_TRUNCATIONS: Record<string, string> = {
	designer: "design",
	reviewer: "review",
	librarian: "libr",
};

function agentBadgeColor(theme: Theme, agent: string, text: string): string {
	switch (agent) {
		case "scout":
			return theme.fg("accent", text);
		case "designer":
			return theme.fg("warning", text);
		case "reviewer":
			return theme.fg("success", text);
		case "librarian":
		case "sonic":
			return theme.fg("accent", text);
		default:
			return theme.fg("dim", text);
	}
}

function renderAgentBadge(theme: Theme, agent: string | undefined): string {
	if (!agent) return " ".repeat(AGENT_BADGE_WIDTH);
	const label = AGENT_BADGE_TRUNCATIONS[agent] ?? truncate(agent, AGENT_BADGE_WIDTH);
	return agentBadgeColor(theme, agent, pad(label, AGENT_BADGE_WIDTH));
}

export default function throughput(pi: ExtensionAPI): void {
	const registry = getRegistry();
	let state: SessionThroughput | undefined;
	let uiTimer: ReturnType<typeof setInterval> | undefined;
	let uiTick = 0;
	const mainSpark: number[] = [];
	let mainCount = 0;
	let mainSum = 0;
	const nameToAgent = new Map<string, string>();
	let mainStats = { last: 0, mean: 0 };
	const mainTiming = { ttft: 0, prefill: 0 };
	let ttftCount = 0;
	let ttftSum = 0;
	let prefillTokensSum = 0;
	let prefillMsSum = 0;
	let cachedCols = -1;
	let cachedShowTiming = false;
	// Layout latch. Columns and trimmed groups are recomputed from live content every frame, and that
	// content changes shape as workers arrive, complete and get pruned, so the same panel would widen a
	// column, drop a stat, then hand both back a second later. A running session therefore only ever
	// widens its columns and only ever loses groups; the layout recalibrates on a terminal resize or once
	// the panel has been completely idle for LAYOUT_IDLE_RESET_FRAMES.
	let latchedLabelWidth = 0;
	let latchedModelWidth = 0;
	let statWidths: StatWidths = NO_STATS;
	let latchedTimingLevel = FULL_TIMING_LEVEL;
	let latchedHeaderFloor = Number.POSITIVE_INFINITY;
	let idleFrames = 0;

	function resetLayout(): void {
		latchedLabelWidth = 0;
		latchedModelWidth = 0;
		statWidths = NO_STATS;
		latchedTimingLevel = FULL_TIMING_LEVEL;
		latchedHeaderFloor = Number.POSITIVE_INFINITY;
		idleFrames = 0;
	}

	// Header history matches omp's full-request TPS, including zero-output requests.
	function recordRequestSample(requestTps: number): void {
		mainSpark.push(requestTps);
		if (mainSpark.length > SPARK_LENGTH) mainSpark.shift();
		mainCount++;
		mainSum += requestTps;
		mainStats.last = requestTps;
		mainStats.mean = mainCount > 0 ? mainSum / mainCount : 0;
	}

	// Latency belongs to the request rather than its outcome, so a response that produced a first token
	// and was then cut short still feeds the session aggregates.
	function recordTimingSample(ttftMs: number | undefined, prefillTokens: number, prefillMs: number): void {
		if (ttftMs !== undefined && ttftMs >= 0) {
			ttftCount++;
			ttftSum += ttftMs;
			mainTiming.ttft = ttftSum / ttftCount;
		}
		// Prompts differ by orders of magnitude turn to turn, so an unweighted mean of the rates is
		// dominated by whichever response answered fastest. Sum the work and the window instead.
		if (prefillTokens > 0 && prefillMs > 0) {
			prefillTokensSum += prefillTokens;
			prefillMsSum += prefillMs;
			mainTiming.prefill = (prefillTokensSum * 1_000) / prefillMsSum;
		}
	}

	function removeCurrentState(): void {
		if (!state) return;
		registry.sessions.delete(state.sessionId);
		state = undefined;
	}

	function ensureState(ctx: ExtensionContext): SessionThroughput {
		const sessionId = ctx.sessionManager.getSessionId();
		if (state?.sessionId === sessionId) {
			state.label = sessionLabel(ctx);
			state.model = modelLabel(ctx);
			state.thinkingLevel = String(pi.getThinkingLevel());
			registry.sessions.set(sessionId, state);
			return state;
		}

		removeCurrentState();
		// The main role is not pinned to the first session in the process: a resume or a session switch
		// drops the previous main session, and the interactive session that replaces it has to keep the
		// `main` row and the session means instead of being demoted to a worker named after its chat title.
		if (registry.mainSessionId === undefined || !registry.sessions.has(registry.mainSessionId)) {
			registry.mainSessionId = sessionId;
		}
		const timestamp = Date.now();
		state = {
			sessionId,
			role: registry.mainSessionId === sessionId ? "main" : "worker",
			order: registry.nextOrder++,
			label: sessionLabel(ctx),
			model: modelLabel(ctx),
			thinkingLevel: String(pi.getThinkingLevel()),
			phase: "waiting",
			messageStartedAt: 0,
			firstTokenAt: 0,
			lastTokenAt: 0,
			steadyTps: 0,
			turnStartedAt: 0,
			requestStartedAt: 0,
			ttftMs: 0,
			prefillTokens: 0,
			prefillTps: 0,
			cacheHitPct: 0,
			cacheReported: false,
			turnTtftMs: undefined,
			turnPrefillTokens: 0,
			turnPrefillMs: 0,
			messageChars: 0,
			messageTokens: 0,
			totalTokens: 0,
			tps: 0,
			updatedAt: timestamp,
			messageOpen: false,
		};
		registry.sessions.set(sessionId, state);
		return state;
	}

	function pruneWorkers(timestamp: number): void {
		for (const [sessionId, worker] of registry.sessions) {
			if (worker.role !== "worker") continue;
			const completedExpired =
				worker.phase === "complete" &&
				worker.completedAt !== undefined &&
				timestamp - worker.completedAt > COMPLETED_RETENTION_MS;
			// A worker waiting on a response produces no events, so its silence is not its staleness.
			const leash = pendingInfo(worker, timestamp) === undefined ? STALE_SESSION_MS : STALE_PENDING_MS;
			const stale = timestamp - worker.updatedAt > leash;
			if (completedExpired || stale) registry.sessions.delete(sessionId);
		}
	}

	// The stats block every row prints: the timing groups it can afford, then its token total. Nothing
	// separates it from the model column beyond the column's own padding, and the token total carries the
	// separator because it is the one group every row always has.
	function rowStats(
		theme: Theme,
		session: SessionThroughput,
		timestamp: number,
		showTiming: boolean,
		level: number,
	): string {
		const separator = theme.fg("dim", "·");
		const timing = timingSegment(theme, session, showTiming, separator, level, statWidths);
		const tokens = theme.fg(
			"dim",
			`${field(tokenCount(session, timestamp), statWidths.tokens)} tok`,
		);
		return timing === "" ? tokens : `${timing} ${separator} ${tokens}`;
	}

	function mainRow(
		theme: Theme,
		main: SessionThroughput,
		labelWidth: number,
		modelWidth: number,
		scale: number,
		timestamp: number,
		showTiming: boolean,
		timingLevel: number,
	): string {
		const label = pad("main", labelWidth);
		const badge = " ".repeat(AGENT_BADGE_WIDTH);
		const model = theme.fg("dim", formatModel(main.model, main.thinkingLevel, modelWidth));
		const dimSeparator = theme.fg("dim", "·");
		const pending = pendingInfo(main, timestamp);
		const stalled = pending === undefined ? stallInfo(main, timestamp) : undefined;
		const clock = pending ?? stalled;
		// The stats stay on the row while a clock is up: a clock is activity text, so it only grows to the
		// right, and the fit ladder gives up a timing group only when the row runs out of room.
		const stats = rowStats(theme, main, timestamp, showTiming, timingLevel);

		if (main.phase === "streaming" || clock !== undefined) {
			const tps = clock === undefined ? displayRate(main, timestamp) : 0;
			const icon = theme.fg(stalled === undefined ? "accent" : "warning", SPINNER[uiTick % SPINNER.length]);
			const gauge = renderGauge(theme, tps, scale, WORKER_GAUGE_WIDTH);
			const rate =
				pending !== undefined
					? clockSegment(theme, pending)
					: stalled !== undefined
						? stallSegment(theme, stalled, main.steadyTps, dimSeparator)
						: speedColor(theme, tps, `${formatRate(tps)} tps`);
			return `${icon} ${theme.fg("accent", label)}  ${badge}  ${model}  ${stats}${ACTIVITY_MARK}${gauge} ${rate}`;
		}

		if (main.phase === "tool") {
			const tool = theme.fg("warning", truncate(main.toolName ?? "tool", TOOL_MAX));
			return `${theme.fg("warning", "◇")} ${theme.fg("accent", label)}  ${badge}  ${model}  ${stats}${ACTIVITY_MARK}${tool} ${dimSeparator} ${theme.fg("dim", `last ${formatRate(main.tps)} tps`)}`;
		}

		return `${theme.fg("dim", "·")} ${theme.fg("dim", label)}  ${badge}  ${model}  ${stats}${ACTIVITY_MARK}${theme.fg("dim", `idle ${dimSeparator} last ${formatRate(main.tps)} tps`)}`;
	}

	function workerRow(
		theme: Theme,
		worker: SessionThroughput,
		labelWidth: number,
		modelWidth: number,
		scale: number,
		timestamp: number,
		showTiming: boolean,
		timingLevel: number,
	): string {
		const label = pad(worker.label, labelWidth);
		const model = formatModel(worker.model, worker.thinkingLevel, modelWidth);
		const badge = renderAgentBadge(theme, nameToAgent.get(worker.label));
		const dimSeparator = theme.fg("dim", "·");
		const pending = pendingInfo(worker, timestamp);
		const stalled = pending === undefined ? stallInfo(worker, timestamp) : undefined;
		const clock = pending ?? stalled;
		const stats = rowStats(theme, worker, timestamp, showTiming, timingLevel);

		if (worker.phase === "streaming" || (clock !== undefined && worker.phase === "waiting")) {
			const tps = clock === undefined ? displayRate(worker, timestamp) : 0;
			const icon = theme.fg(stalled === undefined ? "accent" : "warning", SPINNER[uiTick % SPINNER.length]);
			const gauge = renderGauge(theme, tps, scale, WORKER_GAUGE_WIDTH);
			const rate =
				pending !== undefined
					? clockSegment(theme, pending)
					: stalled !== undefined
						? stallSegment(theme, stalled, worker.steadyTps, dimSeparator)
						: speedColor(theme, tps, `${formatRate(tps)} tps`);
			return `${icon} ${theme.fg("accent", label)}  ${badge}  ${theme.fg("dim", model)}  ${stats}${ACTIVITY_MARK}${gauge} ${rate}`;
		}

		if (worker.phase === "tool") {
			const tool = theme.fg("warning", truncate(worker.toolName ?? "tool", TOOL_MAX));
			return `${theme.fg("warning", "◇")} ${label}  ${badge}  ${theme.fg("dim", model)}  ${stats}${ACTIVITY_MARK}${tool} ${dimSeparator} ${theme.fg("dim", `last ${formatRate(worker.tps)} tps`)}`;
		}

		if (worker.phase === "complete") {
			return `${theme.fg("success", "✓")} ${theme.fg("dim", label)}  ${badge}  ${theme.fg("dim", model)}  ${stats}${ACTIVITY_MARK}${theme.fg("dim", `done ${dimSeparator} ${formatRate(worker.tps)} tps`)}`;
		}

		return `${theme.fg("dim", "·")} ${label}  ${badge}  ${theme.fg("dim", model)}  ${stats}${ACTIVITY_MARK}${theme.fg("dim", `waiting ${dimSeparator} last ${formatRate(worker.tps)} tps`)}`;
	}

	function renderPanel(ctx: ExtensionContext): void {
		const timestamp = Date.now();
		pruneWorkers(timestamp);
		const main = ensureState(ctx);
		const workers = [...registry.sessions.values()]
			.filter((candidate) => candidate.role === "worker" && candidate.sessionId !== main.sessionId)
			.sort((left, right) => {
				if (left.phase === "complete" && right.phase !== "complete") return 1;
				if (right.phase === "complete" && left.phase !== "complete") return -1;
				return left.order - right.order;
			});

		const mainActive =
			main.phase === "streaming" || main.phase === "tool" || pendingInfo(main, timestamp) !== undefined;
		let activeCount = mainActive ? 1 : 0;
		let streamingCount = 0;
		let aggregateTps = 0;
		let aggregateTokens = main.totalTokens + (main.messageOpen ? main.messageTokens : 0);
		let scale = GAUGE_FLOOR;
		if (main.phase === "streaming") {
			streamingCount++;
			const tps = displayRate(main, timestamp);
			aggregateTps += tps;
			scale = Math.max(scale, tps);
		}
		for (const worker of workers) {
			aggregateTokens += worker.totalTokens + (worker.messageOpen ? worker.messageTokens : 0);
			if (worker.phase === "complete") continue;
			activeCount++;
			if (worker.phase === "streaming") {
				streamingCount++;
				const tps = displayRate(worker, timestamp);
				aggregateTps += tps;
				scale = Math.max(scale, tps);
			}
		}

		const theme = ctx.ui.theme;
		// The widget is drawn one column in, so the last column is not available to the panel.
		const cols = Math.max(20, (process.stdout.columns ?? 100) - 1);
		if (cols !== cachedCols) {
			cachedCols = cols;
			cachedShowTiming = Math.max(60, cols) >= TIMING_MIN_COLS;
			resetLayout();
		}
		// Nothing running at all for a while: let the next burst start from a freshly measured layout.
		idleFrames = activeCount === 0 && workers.length === 0 ? idleFrames + 1 : 0;
		if (idleFrames >= LAYOUT_IDLE_RESET_FRAMES) resetLayout();
		const showTiming = cachedShowTiming;
		const shownWorkers = workers.slice(0, MAX_WORKER_ROWS);
		const rows = [main, ...shownWorkers];
		// The main row always prints `main`, so its session name must not widen the column.
		const labelNeed = Math.max("main".length, ...shownWorkers.map((worker) => worker.label.length));
		const modelNeed = Math.max(...rows.map((row) => `${row.model}:${row.thinkingLevel}`.length));
		const modelMin = Math.max(MODEL_MIN, ...rows.map((row) => row.thinkingLevel.length + 2));
		// Never narrower than the width the session is holding: a worker appearing and disappearing must
		// not slide the timing stats behind them sideways.
		const labelIdeal = Math.max(latchedLabelWidth, columnWidth(labelNeed, LABEL_MIN, LABEL_MAX));
		const modelIdeal = Math.max(latchedModelWidth, modelMin, columnWidth(modelNeed, MODEL_MIN, MODEL_MAX));
		// The stat fields widen to whatever the values on screen need, and keep it: a longer number
		// appearing mid-session shifts the activity text behind the stats, never a stat already legible.
		statWidths = widenStats(statWidths, measureStats(rows, latchedTimingLevel, timestamp));
		let labelWidth = labelIdeal;
		let modelWidth = modelIdeal;
		let rowLines: string[] = [];
		let activityColumn = 2;
		// Fit ladder: drop timing groups (cache, then prefill, then ttft), then hand back name padding,
		// then narrow the model column, then the name column. A four-letter `main` never reserves a column
		// that the model string is then truncated for, and the token total is never clipped. A group given
		// up is given up for the session: re-deriving the level every frame is what made the stats flicker
		// in and out while the model hiccuped.
		let timingLevel = latchedTimingLevel;
		for (;;) {
			rowLines = rows.map((row) =>
				row.role === "main"
					? mainRow(theme, row, labelWidth, modelWidth, scale, timestamp, showTiming, timingLevel)
					: workerRow(theme, row, labelWidth, modelWidth, scale, timestamp, showTiming, timingLevel),
			);
			activityColumn = Math.max(...rowLines.map(staticWidth)) + 2;
			if (Math.max(...rowLines.map((line) => rowWidth(line, activityColumn))) <= cols) break;
			if (timingLevel > 0) {
				timingLevel--;
			} else if (labelWidth > labelIdeal) {
				labelWidth = columnWidth(labelNeed, LABEL_MIN, labelWidth - 2);
			} else if (modelWidth > modelMin) {
				modelWidth = Math.max(modelMin, modelWidth - 2);
			} else if (labelWidth > LABEL_MIN) {
				labelWidth = Math.max(LABEL_MIN, labelWidth - 2);
			} else {
				break;
			}
		}
		latchedLabelWidth = labelIdeal;
		latchedModelWidth = modelIdeal;
		latchedTimingLevel = timingLevel;
		const dot = theme.fg("dim", "·");
		const groups: HeaderGroup[] = [{ text: theme.fg("accent", "Throughput"), dropRank: 0 }];
		if (mainCount > 0) {
			groups.push(
				{ text: renderSparkline(theme, mainSpark), dropRank: 55 },
				{
					text: `${speedColor(theme, mainStats.last, formatRate(mainStats.last))} ${theme.fg("dim", "tps")}`,
					dropRank: 40,
				},
				{
					text: `${dot} ${theme.fg("dim", "μ")} ${speedColor(theme, mainStats.mean, formatRate(mainStats.mean))}`,
					dropRank: 45,
				},
			);
		}
		if (showTiming && ttftCount > 0) {
			groups.push({
				text: `${dot} ${theme.fg("dim", "ttft μ")} ${latencyColor(theme, mainTiming.ttft, formatDuration(mainTiming.ttft))}`,
				dropRank: 10,
			});
		}
		if (showTiming && prefillMsSum > 0) {
			groups.push({
				text: `${dot} ${theme.fg("dim", "prefill μ")} ${prefillColor(theme, mainTiming.prefill, formatCompactRate(mainTiming.prefill))}`,
				dropRank: 20,
			});
		}
		// The live aggregate sits at the right edge, above the rows' own live rates, and is the first
		// group the header gives up when the terminal narrows.
		groups.push(
			{ text: `${dot} ${activeCount} active`, dropRank: 60 },
			{ text: `${dot} ${streamingCount} streaming`, dropRank: 70 },
			{ text: `${dot} ${theme.fg("dim", `${formatTokens(aggregateTokens)} tok`)}`, dropRank: 50 },
			{
				text: `${dot} ${speedColor(theme, aggregateTps, formatRate(aggregateTps))} ${theme.fg("dim", "tps total")}`,
				dropRank: 80,
			},
		);
		// A group the header has already given up stays gone while the session is running.
		const headerFit = fitHeader(
			cols,
			groups.filter((group) => group.dropRank < latchedHeaderFloor),
		);
		latchedHeaderFloor = Math.min(latchedHeaderFloor, headerFit.floor);
		// Two spaces behind the widest stats block. It only moves when an identity column widens or the
		// ladder gives up a timing group, so a clock rising mid-response shifts nothing but its own text.
		const lines = [
			headerFit.texts.join(" "),
			...rowLines.map((line) => drawRow(line, activityColumn)),
		].map((line) => clipLine(line, cols));
		if (workers.length > shownWorkers.length) {
			lines.push(theme.fg("dim", `  … ${workers.length - shownWorkers.length} more workers`));
		}
		ctx.ui.setWidget("throughput-workers", lines, { placement: "aboveEditor" });
	}

	function renderUi(ctx: ExtensionContext): void {
		uiTick++;
		renderPanel(ctx);
	}

	function startUi(ctx: ExtensionContext): void {
		const current = ensureState(ctx);
		if (current.role !== "main") return;
		clearInterval(uiTimer);
		uiTimer = setInterval(() => renderUi(ctx), UI_INTERVAL_MS);
		renderUi(ctx);
	}

	function stopUi(ctx: ExtensionContext): void {
		clearInterval(uiTimer);
		uiTimer = undefined;
		if (state?.role !== "main") return;
		ctx.ui.setWidget("throughput-workers", undefined, { placement: "aboveEditor" });
	}

	pi.on("session_start", (_event, ctx) => {
		const current = ensureState(ctx);
		if (current.role === "main") {
			mainSpark.length = 0;
			mainCount = 0;
			mainSum = 0;
			mainStats.last = 0;
			mainStats.mean = 0;
			ttftCount = 0;
			ttftSum = 0;
			prefillTokensSum = 0;
			prefillMsSum = 0;
			mainTiming.ttft = 0;
			mainTiming.prefill = 0;
			startUi(ctx);
		}
	});

	pi.on("agent_start", (_event, ctx) => {
		const current = ensureState(ctx);
		current.phase = "waiting";
		current.completedAt = undefined;
		current.toolName = undefined;
		current.updatedAt = Date.now();
		if (current.role === "worker") {
			current.totalTokens = 0;
			current.tps = 0;
		}
	});

	// Marks the request as in flight, which is the earliest point the panel can say anything about it.
	// The previous response's first-token stamp is cleared here too: it is what tells `pendingInfo` that
	// this request is still waiting, so leaving it set would hide the clock from the second turn on.
	pi.on("turn_start", (event, ctx) => {
		const current = ensureState(ctx);
		current.turnStartedAt = event.timestamp || Date.now();
		current.firstTokenAt = 0;
		current.updatedAt = current.turnStartedAt;
	});

	pi.on("message_start", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const current = ensureState(ctx);
		const timestamp = Date.now();
		current.phase = "streaming";
		current.toolName = undefined;
		current.messageStartedAt = timestamp;
		current.firstTokenAt = 0;
		current.lastTokenAt = 0;
		current.steadyTps = 0;
		current.requestStartedAt = requestStartedAt(event.message);
		current.prefillTokens = 0;
		current.turnPrefillTokens = 0;
		current.turnTtftMs = undefined;
		current.turnPrefillMs = 0;
		current.messageChars = 0;
		current.messageTokens = 0;
		current.tps = 0;
		current.updatedAt = timestamp;
		current.messageOpen = true;
	});

	pi.on("message_update", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const delta = event.assistantMessageEvent;
		const isToken =
			delta.type === "text_delta" || delta.type === "thinking_delta" || delta.type === "toolcall_delta";
		const current = ensureState(ctx);
		const timestamp = Date.now();
		if (isToken) {
			if (current.firstTokenAt === 0) current.firstTokenAt = timestamp;
			current.lastTokenAt = timestamp;
			current.updatedAt = timestamp;
			updateTiming(current, event.message);
		}
		// Tool-call arguments are output tokens too: skipping them made a tool call stream estimate nothing
		// until the provider reported usage on the finished message.
		if (
			delta.type !== "text_delta" &&
			delta.type !== "thinking_delta" &&
			delta.type !== "toolcall_delta"
		) {
			return;
		}
		if (!delta.delta) return;
		current.messageChars += delta.delta.length;
		current.messageTokens = outputTokens(event.message) ?? estimateTokens(current.messageChars);
		current.tps = tokensPerSecond(
			current.messageTokens,
			current.firstTokenAt > 0 ? timestamp - current.firstTokenAt : 0,
		);
		if (current.tps > 0) current.steadyTps = current.tps;
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const current = ensureState(ctx);
		if (!current.messageOpen) return;
		const timestamp = messageMetric(event.message, "completedAt") || Date.now();
		const tokens = outputTokens(event.message, true) ?? estimateTokens(current.messageChars);
		const duration = messageMetric(event.message, "duration");
		const reportedTtft = messageMetric(event.message, "ttft");
		const startedAt = current.requestStartedAt || current.messageStartedAt;
		const elapsedMs = duration ?? (startedAt > 0 ? timestamp - startedAt : 0);
		// Native duration and TTFT share a clock, so their difference is the decode window.
		const decodeMs =
			duration !== undefined && reportedTtft !== undefined
				? Math.max(0, duration - reportedTtft)
				: current.firstTokenAt > 0
					? Math.max(0, timestamp - current.firstTokenAt)
					: elapsedMs;
		current.messageTokens = tokens;
		current.tps = tokensPerSecond(tokens, decodeMs);
		current.totalTokens += tokens;
		current.messageOpen = false;
		current.phase = "waiting";
		current.updatedAt = timestamp;
		updateTiming(current, event.message);

		if (current.role === "main") {
			if (elapsedMs > 0) recordRequestSample(tokensPerSecond(tokens, elapsedMs));
			recordTimingSample(current.turnTtftMs, current.turnPrefillTokens, current.turnPrefillMs);
		}
		clearPending(current);
	});

	pi.on("tool_execution_start", (event, ctx) => {
		const current = ensureState(ctx);
		current.phase = "tool";
		current.toolName = event.toolName;
		current.updatedAt = Date.now();
	});

	pi.on("tool_execution_end", (_event, ctx) => {
		const current = ensureState(ctx);
		current.phase = "waiting";
		current.toolName = undefined;
		current.updatedAt = Date.now();
	});

	pi.on("model_select", (_event, ctx) => {
		ensureState(ctx);
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		ensureState(ctx);
	});

	pi.on("agent_end", (_event, ctx) => {
		const current = ensureState(ctx);
		current.updatedAt = Date.now();
		current.messageOpen = false;
		current.toolName = undefined;
		clearPending(current);
		if (current.role === "worker") {
			current.phase = "complete";
			current.completedAt = current.updatedAt;
		} else {
			current.phase = "waiting";
		}
	});

	pi.on("tool_call", (event) => {
		if (event.toolName !== "task") return;
		const input = (event as { input?: Record<string, unknown> }).input;
		if (!input) return;
		const record = (name: unknown, agent: unknown): void => {
			if (typeof name === "string" && name) {
				nameToAgent.set(name, typeof agent === "string" && agent ? agent : "task");
			}
		};
		const tasks = input.tasks;
		if (Array.isArray(tasks)) {
			for (const item of tasks) {
				if (item && typeof item === "object") {
					record((item as Record<string, unknown>).name, (item as Record<string, unknown>).agent);
				}
			}
		} else {
			record(input.name, input.agent);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopUi(ctx);
		if (state?.role === "main") {
			registry.mainSessionId = undefined;
		}
		removeCurrentState();
	});
}
