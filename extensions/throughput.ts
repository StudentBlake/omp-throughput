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
	prefillTokens: number;
	prefillTps: number;
	/** The same measurements for the turn in flight; these are what feed the session means. */
	turnTtftMs: number;
	turnPrefillTps: number;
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
const SPARK_LENGTH = 12;
const MAX_WORKER_ROWS = 8;
const FAST_TPS = 50;
const MEDIUM_TPS = 20;
const FAST_TTFT_MS = 1_000;
const MEDIUM_TTFT_MS = 3_000;
const FAST_PREFILL_TPS = 2_000;
const MEDIUM_PREFILL_TPS = 500;
const MAX_TTFT_MS = 600_000;
/** Shortest TTFT window a prefill rate can be derived from; a cached prompt answers faster than it reads. */
const MIN_PREFILL_MS = 200;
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
	if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
	return `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1_000)).padStart(2, "0")}s`;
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

function visibleLength(text: string): number {
	return text.replace(/\u001b\[[0-9;]*m/g, "").length;
}

/** A column takes its content width, bounded so rows stay comparable from turn to turn. */
function columnWidth(need: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, need));
}

const RESET = "\u001b[0m";

// The panel is a fixed block above the editor, so no line may reach the terminal edge and wrap: the
// tail is clipped instead. Colour escapes are copied without counting, and the reset goes last in case
// the cut lands inside a coloured span.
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

interface HeaderGroup {
	readonly text: string;
	/** Leaves the header first when it overflows, largest value first; `0` never leaves. */
	readonly dropRank: number;
}

// The header is trimmed, never wrapped. Groups leave from the least informative to the most, so the
// timing group is the last thing standing and the line always stays on one row.
function fitHeader(cols: number, groups: readonly HeaderGroup[]): string[] {
	const kept = [...groups];
	for (;;) {
		const texts = kept.map((group) => group.text);
		if (kept.length === 0 || visibleLength(texts.join(" ")) <= cols) return texts;
		let cheapest = -1;
		for (let i = 0; i < kept.length; i++) {
			const dropRank = kept[i].dropRank;
			if (dropRank > 0 && (cheapest === -1 || dropRank > kept[cheapest].dropRank)) cheapest = i;
		}
		if (cheapest === -1) return texts;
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

const P2_BOOTSTRAP = 64;

class P2Quantile {
	private readonly p: number;
	private readonly dn: number[] = [0, 0, 0, 0, 0];
	private q: number[] = [];
	private n: number[] = [];
	private np: number[] = [];
	private count = 0;
	private buf: number[] = [];

	constructor(p: number) {
		this.p = p;
		this.dn[1] = p / 2;
		this.dn[2] = p;
		this.dn[3] = (1 + p) / 2;
		this.dn[4] = 1;
	}

	reset(): void {
		this.q = [];
		this.n = [];
		this.np = [];
		this.count = 0;
		this.buf = [];
	}

	private static quantInSorted(s: number[], f: number): number {
		return s[Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * f) - 1))];
	}

	add(x: number): void {
		if (this.count < P2_BOOTSTRAP) {
			this.buf.push(x);
			this.count++;
			return;
		}
		if (this.count === P2_BOOTSTRAP) {
			const s = [...this.buf].sort((left, right) => left - right);
			const rank = (f: number): number => Math.min(P2_BOOTSTRAP, Math.max(1, Math.ceil(P2_BOOTSTRAP * f)));
			this.q = [
				s[0],
				P2Quantile.quantInSorted(s, this.p / 2),
				P2Quantile.quantInSorted(s, this.p),
				P2Quantile.quantInSorted(s, (1 + this.p) / 2),
				s[P2_BOOTSTRAP - 1],
			];
			this.n = [1, rank(this.p / 2), rank(this.p), rank((1 + this.p) / 2), P2_BOOTSTRAP];
			this.np = [
				1,
				1 + this.dn[1] * (P2_BOOTSTRAP - 1),
				1 + this.dn[2] * (P2_BOOTSTRAP - 1),
				1 + this.dn[3] * (P2_BOOTSTRAP - 1),
				P2_BOOTSTRAP,
			];
		}
		this.count++;
		let k: number;
		if (x < this.q[0]) {
			this.q[0] = x;
			k = 0;
		} else if (x > this.q[4]) {
			this.q[4] = x;
			k = 3;
		} else {
			k = 1;
			while (k < 4 && x > this.q[k]) k++;
			k--;
		}
		for (let i = k + 1; i < 5; i++) this.n[i]++;
		for (let i = 0; i < 5; i++) this.np[i] += this.dn[i];
		for (let i = 1; i <= 3; i++) {
			const d = this.np[i] - this.n[i];
			if ((d >= 1 && this.n[i + 1] - this.n[i] > 1) || (d <= -1 && this.n[i - 1] - this.n[i] < -1)) {
				const sign = d >= 0 ? 1 : -1;
				const parab =
					this.q[i] +
					(sign / (this.n[i + 1] - this.n[i - 1])) *
						((this.np[i] - this.n[i - 1]) * ((this.q[i + 1] - this.q[i]) / (this.n[i + 1] - this.n[i])) +
							(this.n[i + 1] - this.np[i]) * ((this.q[i] - this.q[i - 1]) / (this.n[i] - this.n[i - 1])));
				if (this.q[i - 1] < parab && parab < this.q[i + 1]) this.q[i] = parab;
				else this.q[i] = this.q[i] + sign * ((this.q[i + sign] - this.q[i]) / (this.n[i + sign] - this.n[i]));
				this.n[i] += sign;
			}
		}
	}

	quantile(): number {
		if (this.count === 0) return 0;
		if (this.count <= P2_BOOTSTRAP) {
			const s = [...this.buf].sort((left, right) => left - right);
			return P2Quantile.quantInSorted(s, this.p);
		}
		return this.q[2];
	}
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

function outputTokens(message: unknown): number | undefined {
	if (message === null || typeof message !== "object" || !("usage" in message)) return undefined;
	const usage = message.usage;
	if (usage === null || typeof usage !== "object" || !("output" in usage)) return undefined;
	return typeof usage.output === "number" && usage.output > 0 ? usage.output : undefined;
}

function promptTokens(message: unknown): number {
	if (message === null || typeof message !== "object" || !("usage" in message)) return 0;
	const usage = message.usage;
	if (usage === null || typeof usage !== "object") return 0;
	let total = 0;
	if ("input" in usage && typeof usage.input === "number" && usage.input > 0) total += usage.input;
	if ("cacheRead" in usage && typeof usage.cacheRead === "number" && usage.cacheRead > 0) {
		total += usage.cacheRead;
	}
	if ("cacheWrite" in usage && typeof usage.cacheWrite === "number" && usage.cacheWrite > 0) {
		total += usage.cacheWrite;
	}
	return total;
}

function requestStartedAt(message: unknown): number {
	if (message === null || typeof message !== "object" || !("timestamp" in message)) return 0;
	const value = message.timestamp;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

// TTFT is measured from the provider request start (`message.timestamp`) to the first streamed
// delta; prefill speed is the prompt tokens processed inside that window. Both are published to the
// session as soon as they are known and stay there until a later turn replaces them.
function updateTiming(session: SessionThroughput, message: unknown): void {
	if (session.requestStartedAt === 0) session.requestStartedAt = requestStartedAt(message);
	const tokens = promptTokens(message);
	if (tokens > 0) session.prefillTokens = tokens;
	if (session.firstTokenAt === 0 || session.requestStartedAt === 0) return;
	const ttft = session.firstTokenAt - session.requestStartedAt;
	if (ttft <= 0 || ttft > MAX_TTFT_MS) return;
	session.turnTtftMs = ttft;
	session.ttftMs = ttft;
	if (session.prefillTokens > 0 && ttft >= MIN_PREFILL_MS) {
		session.turnPrefillTps = (session.prefillTokens * 1_000) / ttft;
		session.prefillTps = session.turnPrefillTps;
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

function timingSegment(
	theme: Theme,
	session: SessionThroughput,
	showTiming: boolean,
	separator: string,
): string {
	if (!showTiming) return "";
	const parts: string[] = [];
	if (session.ttftMs > 0) {
		parts.push(
			`${theme.fg("dim", "ttft")} ${latencyColor(theme, session.ttftMs, formatDuration(session.ttftMs))}`,
		);
	}
	if (session.prefillTps > 0) {
		parts.push(
			`${theme.fg("dim", "prefill")} ${prefillColor(theme, session.prefillTps, formatCompactRate(session.prefillTps))}`,
		);
	}
	return parts.length === 0 ? "" : ` ${separator} ${parts.join(` ${separator} `)}`;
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

function currentRate(session: SessionThroughput, timestamp: number): number {
	if (session.phase !== "streaming" || session.firstTokenAt === 0) return session.tps;
	const elapsedSeconds = (timestamp - session.firstTokenAt) / 1_000;
	return elapsedSeconds >= 0.1 ? session.messageTokens / elapsedSeconds : 0;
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
	const mainP95 = new P2Quantile(0.95);
	const nameToAgent = new Map<string, string>();
	let mainStats = { last: 0, mean: 0, p95: 0 };
	const mainTiming = { ttft: 0, prefill: 0 };
	let ttftCount = 0;
	let ttftSum = 0;
	let prefillCount = 0;
	let prefillSum = 0;
	let cachedCols = -1;
	let cachedShowTiming = false;

	function recordMainSample(tps: number, ttftMs: number, prefillTps: number): void {
		mainSpark.push(tps);
		if (mainSpark.length > SPARK_LENGTH) mainSpark.shift();
		mainCount++;
		mainSum += tps;
		mainP95.add(tps);
		mainStats.last = tps;
		mainStats.mean = mainCount > 0 ? mainSum / mainCount : 0;
		mainStats.p95 = mainP95.quantile();
		if (ttftMs > 0) {
			ttftCount++;
			ttftSum += ttftMs;
			mainTiming.ttft = ttftSum / ttftCount;
		}
		if (prefillTps > 0) {
			prefillCount++;
			prefillSum += prefillTps;
			mainTiming.prefill = prefillSum / prefillCount;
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
			turnTtftMs: 0,
			turnPrefillTps: 0,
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
			const stale = timestamp - worker.updatedAt > STALE_SESSION_MS;
			if (completedExpired || stale) registry.sessions.delete(sessionId);
		}
	}

	function mainRow(
		theme: Theme,
		main: SessionThroughput,
		labelWidth: number,
		modelWidth: number,
		scale: number,
		timestamp: number,
		showTiming: boolean,
	): string {
		const label = pad("main", labelWidth);
		const badge = " ".repeat(AGENT_BADGE_WIDTH);
		const model = theme.fg("dim", pad(`${main.model}:${main.thinkingLevel}`, modelWidth));
		const dimSeparator = theme.fg("dim", "·");
		const pending = pendingInfo(main, timestamp);
		const stalled = pending === undefined ? stallInfo(main, timestamp) : undefined;
		const clock = pending ?? stalled;
		// A stalled row spends its width on the clock: keeping the previous turn's timings alongside it
		// pushes the line past the terminal, and the clock is the number that matters while stalled.
		const timing = timingSegment(theme, main, showTiming && stalled === undefined, dimSeparator);

		if (main.phase === "streaming" || clock !== undefined) {
			const tps = clock === undefined ? currentRate(main, timestamp) : 0;
			const icon = theme.fg(stalled === undefined ? "accent" : "warning", SPINNER[uiTick % SPINNER.length]);
			const gauge = renderGauge(theme, tps, scale, WORKER_GAUGE_WIDTH);
			const rate =
				pending !== undefined
					? clockSegment(theme, pending)
					: stalled !== undefined
						? stallSegment(theme, stalled, main.steadyTps, dimSeparator)
						: speedColor(theme, tps, `${formatRate(tps)} tps`);
			const tokens = formatTokens(pending ? main.totalTokens : main.messageTokens);
			return `${icon} ${theme.fg("accent", label)}  ${badge}  ${model}  ${gauge} ${rate}${timing} ${dimSeparator} ${theme.fg("dim", `${tokens} tok`)}`;
		}

		if (main.phase === "tool") {
			const tool = truncate(main.toolName ?? "tool", 18);
			const tokens = formatTokens(main.totalTokens);
			return `${theme.fg("warning", "◇")} ${theme.fg("accent", label)}  ${badge}  ${model}  ${theme.fg("warning", tool)} ${dimSeparator} ${theme.fg("dim", `last ${formatRate(mainStats.last)} tps`)}${timing} ${dimSeparator} ${theme.fg("dim", `${tokens} tok`)}`;
		}

		const tokens = formatTokens(main.totalTokens);
		return `${theme.fg("dim", "·")} ${theme.fg("dim", label)}  ${badge}  ${model}  ${theme.fg("dim", `idle ${dimSeparator} last ${formatRate(mainStats.last)} tps`)}${timing} ${dimSeparator} ${theme.fg("dim", `${tokens} tok`)}`;
	}

	function workerRow(
		theme: Theme,
		worker: SessionThroughput,
		labelWidth: number,
		modelWidth: number,
		scale: number,
		timestamp: number,
		showTiming: boolean,
	): string {
		const label = pad(worker.label, labelWidth);
		const model = pad(`${worker.model}:${worker.thinkingLevel}`, modelWidth);
		const badge = renderAgentBadge(theme, nameToAgent.get(worker.label));
		const totalTokens = formatTokens(worker.totalTokens + (worker.messageOpen ? worker.messageTokens : 0));
		const dimSeparator = theme.fg("dim", "·");
		const pending = pendingInfo(worker, timestamp);
		const stalled = pending === undefined ? stallInfo(worker, timestamp) : undefined;
		const clock = pending ?? stalled;
		const timing = timingSegment(theme, worker, showTiming && stalled === undefined, dimSeparator);

		if (worker.phase === "streaming" || (clock !== undefined && worker.phase === "waiting")) {
			const tps = clock === undefined ? currentRate(worker, timestamp) : 0;
			const icon = theme.fg(stalled === undefined ? "accent" : "warning", SPINNER[uiTick % SPINNER.length]);
			const gauge = renderGauge(theme, tps, scale, WORKER_GAUGE_WIDTH);
			const rate =
				pending !== undefined
					? clockSegment(theme, pending)
					: stalled !== undefined
						? stallSegment(theme, stalled, worker.steadyTps, dimSeparator)
						: speedColor(theme, tps, `${formatRate(tps)} tps`);
			return `${icon} ${theme.fg("accent", label)}  ${badge}  ${theme.fg("dim", model)}  ${gauge} ${rate}${timing} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
		}

		if (worker.phase === "tool") {
			const tool = truncate(worker.toolName ?? "tool", 18);
			return `${theme.fg("warning", "◇")} ${label}  ${badge}  ${theme.fg("dim", model)}  ${theme.fg("warning", tool)} ${dimSeparator} ${theme.fg("dim", `last ${formatRate(worker.tps)} tps`)}${timing} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
		}

		if (worker.phase === "complete") {
			return `${theme.fg("success", "✓")} ${theme.fg("dim", label)}  ${badge}  ${theme.fg("dim", model)}  ${theme.fg("dim", `done ${dimSeparator} ${formatRate(worker.tps)} tps`)}${timing} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
		}

		return `${theme.fg("dim", "·")} ${label}  ${badge}  ${theme.fg("dim", model)}  ${theme.fg("dim", `waiting ${dimSeparator} last ${formatRate(worker.tps)} tps`)}${timing} ${dimSeparator} ${theme.fg("dim", `${totalTokens} tok`)}`;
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
		}
		const showTiming = cachedShowTiming;
		const shownWorkers = workers.slice(0, MAX_WORKER_ROWS);
		const rows = [main, ...shownWorkers];
		// The main row always prints `main`, so its session name must not widen the column.
		const labelNeed = Math.max("main".length, ...shownWorkers.map((worker) => worker.label.length));
		const modelNeed = Math.max(...rows.map((row) => `${row.model}:${row.thinkingLevel}`.length));
		const labelIdeal = columnWidth(labelNeed, LABEL_MIN, LABEL_MAX);
		let labelWidth = labelIdeal;
		let modelWidth = columnWidth(modelNeed, MODEL_MIN, MODEL_MAX);
		let rowLines: string[] = [];
		// Columns take their content width first and give room back only when a row would not fit, so
		// a four-letter `main` cannot reserve a column that the model string is then truncated for.
		for (;;) {
			rowLines = rows.map((row) =>
				row.role === "main"
					? mainRow(theme, row, labelWidth, modelWidth, scale, timestamp, showTiming)
					: workerRow(theme, row, labelWidth, modelWidth, scale, timestamp, showTiming),
			);
			if (Math.max(...rowLines.map(visibleLength)) <= cols) break;
			if (labelWidth > labelIdeal) {
				labelWidth = columnWidth(labelNeed, LABEL_MIN, labelWidth - 2);
			} else if (modelWidth > MODEL_MIN) {
				modelWidth = Math.max(MODEL_MIN, modelWidth - 2);
			} else if (labelWidth > LABEL_MIN) {
				labelWidth = Math.max(LABEL_MIN, labelWidth - 2);
			} else {
				break;
			}
		}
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
				{
					text: `${dot} ${theme.fg("dim", "p95")} ${speedColor(theme, mainStats.p95, formatRate(mainStats.p95))}`,
					dropRank: 90,
				},
			);
		}
		if (showTiming && ttftCount > 0) {
			groups.push({
				text: `${dot} ${theme.fg("dim", "ttft μ")} ${latencyColor(theme, mainTiming.ttft, formatDuration(mainTiming.ttft))}`,
				dropRank: 10,
			});
		}
		if (showTiming && prefillCount > 0) {
			groups.push({
				text: `${dot} ${theme.fg("dim", "prefill μ")} ${prefillColor(theme, mainTiming.prefill, formatCompactRate(mainTiming.prefill))}`,
				dropRank: 20,
			});
		}
		groups.push(
			{ text: `${dot} ${activeCount} active`, dropRank: 60 },
			{ text: `${dot} ${streamingCount} streaming`, dropRank: 70 },
			{
				text: `${dot} ${speedColor(theme, aggregateTps, formatRate(aggregateTps))} ${theme.fg("dim", "tps total")}`,
				dropRank: 80,
			},
			{ text: `${dot} ${theme.fg("dim", `${formatTokens(aggregateTokens)} tok`)}`, dropRank: 50 },
		);
		const header = fitHeader(cols, groups).join(" ");

		const lines = [header, ...rowLines].map((line) => clipLine(line, cols));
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
			mainP95.reset();
			mainStats.last = 0;
			mainStats.mean = 0;
			mainStats.p95 = 0;
			ttftCount = 0;
			ttftSum = 0;
			prefillCount = 0;
			prefillSum = 0;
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
		current.turnTtftMs = 0;
		current.turnPrefillTps = 0;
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
		if (delta.type !== "text_delta" && delta.type !== "thinking_delta") return;
		if (!delta.delta) return;
		current.messageChars += delta.delta.length;
		current.messageTokens = outputTokens(event.message) ?? estimateTokens(current.messageChars);
		const elapsedSeconds = (timestamp - current.firstTokenAt) / 1_000;
		current.tps = elapsedSeconds >= 0.1 ? current.messageTokens / elapsedSeconds : 0;
		if (current.tps > 0) current.steadyTps = current.tps;
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const current = ensureState(ctx);
		if (!current.messageOpen) return;
		const timestamp = Date.now();
		const tokens = outputTokens(event.message) ?? estimateTokens(current.messageChars);
		const reference = current.firstTokenAt || current.messageStartedAt;
		const elapsedSeconds = (timestamp - reference) / 1_000;
		current.messageTokens = tokens;
		current.tps = elapsedSeconds >= 0.1 && tokens > 0 ? tokens / elapsedSeconds : 0;
		current.totalTokens += tokens;
		current.messageOpen = false;
		current.phase = "waiting";
		current.updatedAt = timestamp;
		updateTiming(current, event.message);

		if (current.role === "main" && current.tps > 0) {
			recordMainSample(current.tps, current.turnTtftMs, current.turnPrefillTps);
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
