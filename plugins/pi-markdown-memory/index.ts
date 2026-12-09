/**
 * pi-markdown-memory — persistent memory as markdown files, in two layers.
 *
 * One file per memory, one index line per file. Only the INDEX is injected into
 * the prompt, so the store itself has no size limit: bodies are read on demand
 * through the tool. That is the whole trick, and it is why this exists instead of
 * a character-capped store that rewrites or evicts entries to stay under budget.
 *
 * TWO LAYERS, because one store is wrong in both directions:
 * - GLOBAL — the user, their machine, standing preferences: true wherever the
 *   agent works. Always in the prompt.
 * - PROJECT — facts about ONE repository, keyed to its root so subdirectory
 *   sessions share it. In the prompt only while the agent works there.
 *
 * Global-only means an agent fixing a typo carries every unrelated decision in its
 * prompt forever. Project-only means the machine's GPU count is knowledge it has
 * in one repo and lacks in the next.
 *
 * The index format, the overflow rule and the tool shape come from pi-code's
 * memory extension (MIT, © 2025 Mario Zechner, © 2026 ilovepixelart); the layering,
 * the frontmatter contract and the consistency check are this package's.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";

const INDEX_FILE = "MEMORY.md";

/** What a session loads, across BOTH layers together — the budget belongs to the
 * prompt, not to each store, so a project layer never doubles what is carried.
 * It is a budget for the PROMPT only: a store may hold any number of memories.
 * The ones used most and touched last are shown with their hook, the next ones by
 * name alone, and the rest are a `search` away. Nothing is ever refused for being
 * one too many. */
export const INDEX_MAX_BYTES = 25_000;
/** Of that, what names-only entries may take. */
export const NAMES_MAX_BYTES = 5_000;
/** A hook is a pointer, not the memory. Longer ones are refused on save and cut in
 * the prompt: detail belongs in the body. */
export const HOOK_MAX_CHARS = 140;
/** A session keeps the block it started with (a byte-stable prompt is a cached
 * prompt) and rebuilds it after a compaction or once it is this old. */
const SNAPSHOT_MAX_AGE_MS = 6 * 3600_000;
const READ_LOG = "reads.jsonl";
const DAY_MS = 86_400_000;
/** Cap on a single body returned by `read`, so one file cannot flood a turn. */
const BODY_MAX_BYTES = 24_000;

const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
type MemoryType = (typeof MEMORY_TYPES)[number];

/** A flag set to "0" is off, not "set therefore on". */
function envFlag(name: string): boolean {
	return /^(1|true|yes|on)$/i.test((process.env[name] ?? "").trim());
}

function agentHome(): string {
	return process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
}

/** Nearest enclosing repository root, so subdirectory sessions share one store. */
function repoRoot(cwd: string): string | undefined {
	let dir = path.resolve(cwd);
	for (;;) {
		if (fs.existsSync(path.join(dir, ".git"))) return mainCheckout(dir);
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/** A linked worktree's `.git` is a file pointing into the main checkout's
 * `.git/worktrees/<name>`. Follow it, so every worktree of a repository shares the
 * repository's store instead of starting an empty one that dies with the worktree.
 * A submodule also has a `.git` file but no `commondir`: it stays its own project. */
export function mainCheckout(dir: string): string {
	try {
		const dotGit = path.join(dir, ".git");
		if (!fs.statSync(dotGit).isFile()) return dir;
		const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf-8"));
		if (!pointer) return dir;
		const gitDir = path.resolve(dir, pointer[1].trim());
		const common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf-8").trim());
		return path.basename(common) === ".git" ? path.dirname(common) : dir;
	} catch {
		return dir;
	}
}

/** Readable dashed path plus a short digest: the digest is what keeps the slug
 * injective, since every separator collapses to a dash and /a/b, /a-b and \a\b
 * would otherwise share one store. */
export function projectSlug(cwd: string): string {
	const readable = cwd.replace(/[/\\]/g, "-").replace(/^-+/, "-");
	const digest = createHash("sha256").update(cwd).digest("hex").slice(0, 8);
	return `${readable}-${digest}`;
}

/** Root of the whole store. PI_MEMORY_DIR relocates it (absolute or ~/…). */
export function memoryRoot(): string {
	const override = process.env.PI_MEMORY_DIR?.trim();
	if (override?.startsWith("~/")) return path.join(os.homedir(), override.slice(2));
	if (override && path.isAbsolute(override)) return override;
	return path.join(agentHome(), "memory");
}

export type Scope = "global" | "project";

export interface Layer {
	scope: Scope;
	dir: string;
	/** What this layer is about: a repository path, or the user themselves. */
	subject: string;
}

/** The project a store belongs to: the repository root, or the directory itself
 * when there is no repo. */
export function projectOf(cwd: string): string {
	return repoRoot(cwd) ?? path.resolve(cwd);
}

export function layersFor(cwd: string): { global: Layer; project: Layer } {
	const root = memoryRoot();
	const subject = projectOf(cwd);
	return {
		global: { scope: "global", dir: root, subject: "everywhere" },
		project: { scope: "project", dir: path.join(root, "projects", projectSlug(subject)), subject },
	};
}

function memoryEnabled(): boolean {
	return !envFlag("PI_MEMORY_DISABLED");
}

/** Compose the frontmatter, rather than trusting each save to write it by hand —
 * the index is generated from these fields, so they cannot be allowed to drift.
 * A body that already carries its own frontmatter is left alone apart from the
 * `modified:` stamp. */
export function composeMemory(
	name: string,
	description: string,
	type: MemoryType,
	body: string,
	now: string,
): string {
	if (/^---\r?\n/.test(body)) return stampModified(body, now);
	const today = now.slice(0, 10);
	return (
		"---\n" +
		`name: ${name}\n` +
		`description: ${description.replace(/\s+/g, " ").trim()}\n` +
		"metadata:\n" +
		`  type: ${type}\n` +
		`  created: ${today}\n` +
		`modified: ${now}\n` +
		"---\n\n" +
		`${body.trim()}\n`
	);
}

/** Set or replace the ISO `modified:` field in frontmatter. A file without
 * frontmatter is left untouched rather than growing one. */
export function stampModified(content: string, iso: string): string {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
	if (!match) return content;
	const rest = content.slice(match[0].length);
	const inner = match[1]
		.split("\n")
		.filter((line) => !/^\s*modified\s*:/.test(line))
		.join("\n");
	const body = inner.length > 0 ? `${inner}\n` : "";
	return `---\n${body}modified: ${iso}\n---${rest}`;
}

/** The part of an index that loads: frontmatter and HTML comments are stripped, so
 * they neither reach the prompt nor count against the bounds. That is what makes
 * the `<!-- project: … -->` marker free to keep. */
export function stripNonLoaded(text: string): string {
	return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").replace(/<!--[\s\S]*?-->\r?\n?/g, "");
}

const entryPrefix = (name: string): string => `- [${name}](${name}.md):`;

/** Add or replace this memory's line, keyed by its link target. */
export function upsertIndexLine(index: string, name: string, description: string): string {
	const line = `${entryPrefix(name)} ${description.replace(/\s+/g, " ").trim()}`;
	const lines = index.split("\n").filter((l) => l.trim().length > 0 && !l.startsWith(entryPrefix(name)));
	if (lines.length === 0 || !lines[0].startsWith("#")) lines.unshift("# Memory index");
	lines.push(line);
	return `${lines.join("\n")}\n`;
}

export function removeIndexLine(index: string, name: string): string {
	const lines = index.split("\n").filter((l) => l.trim().length > 0 && !l.startsWith(entryPrefix(name)));
	return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export interface IndexEntry {
	name: string;
	description: string;
}

export function parseIndex(index: string): IndexEntry[] {
	return [...stripNonLoaded(index).matchAll(/^- \[([^\]]+)\]\([^)]+\.md\):[ \t]*(.*)$/gm)].map((m) => ({
		name: m[1],
		description: m[2].trim(),
	}));
}

export function clipHook(description: string): string {
	const chars = [...description];
	return chars.length <= HOOK_MAX_CHARS ? description : `${chars.slice(0, HOOK_MAX_CHARS - 1).join("").trimEnd()}…`;
}

/** How much a memory has earned a full line. Reads count most and fade with a
 * 30-day half-life; a memory written or revised recently gets a month of grace so
 * it is seen before it has had a chance to be read; what the user told the agent
 * about themselves or corrected is worth more than a reference. */
export function scoreMemory(
	meta: { type?: string; modified?: number },
	readTimes: number[],
	now: number,
): number {
	let reads = 0;
	for (const t of readTimes) {
		const age = (now - t) / DAY_MS;
		if (age >= 0 && age <= 120) reads += 0.5 ** (age / 30);
	}
	const age = meta.modified ? (now - meta.modified) / DAY_MS : Number.POSITIVE_INFINITY;
	const fresh = age < 30 ? 3 * (1 - Math.max(age, 0) / 30) : 0;
	const pinned = meta.type === "user" || meta.type === "feedback" ? 2 : 0;
	return 2 * Math.log2(1 + reads) + fresh + pinned;
}

export interface Tiered {
	/** Shown with their hook. */
	hot: IndexEntry[];
	/** Shown by name only. */
	names: string[];
	/** In the store, out of the prompt: `search` and `list` reach them. */
	hidden: number;
}

const bytes = (text: string): number => Buffer.byteLength(text, "utf-8");
const hotLine = (entry: IndexEntry): string => `- ${entry.name}: ${clipHook(entry.description)}`;

/** Fill a layer's two budgets best-first. Each tier is then put in name order, so
 * the block only changes when membership does. */
export function tierEntries(
	entries: IndexEntry[],
	score: (name: string) => number,
	hotBytes: number,
	nameBytes: number,
): Tiered {
	const ranked = entries
		.map((entry) => ({ entry, score: score(entry.name) }))
		.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
	const hot: IndexEntry[] = [];
	const names: string[] = [];
	let hidden = 0;
	let hotUsed = 0;
	let namesUsed = 0;
	for (const { entry } of ranked) {
		const line = bytes(hotLine(entry)) + 1;
		const name = bytes(entry.name) + 2;
		if (hotUsed + line <= hotBytes) {
			hot.push(entry);
			hotUsed += line;
		} else if (namesUsed + name <= nameBytes) {
			names.push(entry.name);
			namesUsed += name;
		} else hidden++;
	}
	hot.sort((a, b) => a.name.localeCompare(b.name));
	names.sort((a, b) => a.localeCompare(b));
	return { hot, names, hidden };
}

export function renderTier(tier: Tiered): string {
	const parts = [tier.hot.map(hotLine).join("\n")];
	if (tier.names.length) parts.push(`Also saved, by name only (read one, or search): ${tier.names.join(", ")}`);
	if (tier.hidden) parts.push(`(${tier.hidden} more, least used: the memory tool's "search" finds them)`);
	return parts.filter(Boolean).join("\n\n");
}

/** Split one budget between two layers: each takes what it needs, and when both
 * need more than half, each gets half. */
export function splitBudget(total: number, needA: number, needB: number): [number, number] {
	const half = Math.floor(total / 2);
	if (needA + needB <= total) return [needA, needB];
	if (needA <= half) return [needA, total - needA];
	if (needB <= half) return [total - needB, needB];
	return [half, total - half];
}

export function slugifyName(name: string): string {
	return (
		name
			.toLowerCase()
			.replaceAll(/[^a-z0-9]+/g, "-")
			.replaceAll(/^-|-$/g, "")
			.slice(0, 64) || "memory"
	);
}

function indexPath(layer: Layer): string {
	return path.join(layer.dir, INDEX_FILE);
}

function readIndex(layer: Layer): string {
	try {
		return fs.readFileSync(indexPath(layer), "utf-8");
	} catch (error) {
		// Only a missing file is an empty index: treating any other failure as empty
		// would let the next read-modify-write erase every entry.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

function readIndexQuietly(layer: Layer): string {
	try {
		return readIndex(layer);
	} catch {
		return "";
	}
}

/** Replace an index through a rename, so a crash mid-write cannot truncate it. */
function writeIndex(layer: Layer, content: string): void {
	fs.mkdirSync(layer.dir, { recursive: true });
	const target = indexPath(layer);
	const tmp = `${target}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, content);
	fs.renameSync(tmp, target);
}

/** A project index records which project it belongs to: the slug is a one-way
 * hash, and a store nobody can identify is a store nobody dares delete. */
function projectHeader(layer: Layer): string {
	return layer.scope === "project" ? `<!-- project: ${layer.subject} -->\n` : "";
}

function entryNames(index: string): string[] {
	return [...index.matchAll(/^- \[([^\]]+)\]\([^)]+\.md\):/gm)].map((m) => m[1]);
}

function bodyFiles(layer: Layer): string[] {
	try {
		return fs
			.readdirSync(layer.dir)
			.filter((f) => f.endsWith(".md") && f !== INDEX_FILE)
			.map((f) => f.slice(0, -3));
	} catch {
		return [];
	}
}

/** Index and bodies disagreeing is the failure that hides: reads fail one at a
 * time while the index still looks healthy. This is what finds it. */
export function checkLayer(layer: Layer): { missing: string[]; orphans: string[] } {
	const listed = entryNames(readIndexQuietly(layer));
	const files = bodyFiles(layer);
	return {
		missing: listed.filter((name) => !files.includes(name)),
		orphans: files.filter((name) => !listed.includes(name)),
	};
}

/** A memory's own view of itself, for rebuilding an index that drifted. */
function frontmatterOf(layer: Layer, name: string): { name: string; description: string } | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(path.join(layer.dir, `${name}.md`), "utf-8");
	} catch {
		return undefined;
	}
	const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
	const description = block ? /^\s*description\s*:\s*(.+)$/m.exec(block[1])?.[1]?.trim() : undefined;
	// A file with no description still deserves a line: its first prose line beats
	// being invisible, which is the whole failure mode this repairs.
	const firstLine = stripNonLoaded(raw)
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	return { name, description: description || firstLine?.slice(0, 120) || "(no description)" };
}

/** Rebuild an index from the files themselves. The index is the only part of the
 * store that is loaded, so an index that has drifted from the files is a store
 * that has silently lost memories — this is the repair. */
export function reindexLayer(layer: Layer): { added: string[]; removed: string[]; total: number } {
	const before = entryNames(readIndexQuietly(layer));
	const files = bodyFiles(layer);
	let index = projectHeader(layer);
	for (const name of files.sort()) {
		const meta = frontmatterOf(layer, name);
		if (meta) index = upsertIndexLine(index, meta.name, meta.description);
	}
	if (files.length > 0) writeIndex(layer, index);
	else fs.rmSync(indexPath(layer), { force: true });
	return {
		added: files.filter((name) => !before.includes(name)),
		removed: before.filter((name) => !files.includes(name)),
		total: files.length,
	};
}

/** Several agents share one store, and an index update is read-modify-write: two
 * saves at once would lose a line. A lock directory serialises them; one left
 * behind by a crash is taken over after ten seconds. */
export function withIndexLock<T>(layer: Layer, work: () => T): T {
	fs.mkdirSync(layer.dir, { recursive: true });
	const lock = path.join(layer.dir, ".index.lock");
	const deadline = Date.now() + 3_000;
	let held = false;
	for (;;) {
		try {
			fs.mkdirSync(lock);
			held = true;
			break;
		} catch {
			try {
				if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmdirSync(lock);
			} catch {
				// Released between the two calls: try again.
			}
			// Better an unserialised write than a memory that was never saved.
			if (Date.now() > deadline) break;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
		}
	}
	try {
		return work();
	} finally {
		if (held) fs.rmSync(lock, { recursive: true, force: true });
	}
}

/** History, when the store is a git repository (`git init` in the store root is
 * the whole opt-in): every save and delete becomes a commit, so anything an agent
 * overwrote or removed can be brought back. Detached and best-effort: a commit
 * that loses the race for git's own lock is picked up by the next one. */
function commitStore(message: string): void {
	const root = memoryRoot();
	if (!fs.existsSync(path.join(root, ".git"))) return;
	try {
		spawn("sh", ["-c", 'git add -A && git commit -qm "$0"', message], {
			cwd: root,
			stdio: "ignore",
			detached: true,
		}).unref();
	} catch {
		// No git, no history; the memory itself is already on disk.
	}
}

/** One line per read. It is what tells a memory that earns its place in the prompt
 * from one that only takes room there. */
function logRead(name: string): void {
	try {
		fs.appendFileSync(path.join(memoryRoot(), READ_LOG), `${JSON.stringify({ t: Date.now(), name })}\n`);
	} catch {
		// A read that cannot be counted is still a read.
	}
}

function loadReads(now: number): Map<string, number[]> {
	const reads = new Map<string, number[]>();
	let raw: string;
	try {
		raw = fs.readFileSync(path.join(memoryRoot(), READ_LOG), "utf-8");
	} catch {
		return reads;
	}
	for (const line of raw.split("\n")) {
		if (!line) continue;
		try {
			const { t, name } = JSON.parse(line) as { t: number; name: string };
			if (typeof t !== "number" || typeof name !== "string" || now - t > 120 * DAY_MS) continue;
			const times = reads.get(name);
			if (times) times.push(t);
			else reads.set(name, [t]);
		} catch {
			// A torn line from a concurrent append.
		}
	}
	return reads;
}

function metaOf(layer: Layer, name: string): { type?: string; modified?: number } {
	const file = path.join(layer.dir, `${name}.md`);
	try {
		const fd = fs.openSync(file, "r");
		const buffer = Buffer.alloc(1024);
		const length = fs.readSync(fd, buffer, 0, 1024, 0);
		fs.closeSync(fd);
		const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(buffer.toString("utf-8", 0, length))?.[1] ?? "";
		const type = /^\s*type\s*:\s*(\w+)/m.exec(head)?.[1];
		const stamp = /^\s*modified\s*:\s*(\S+)/m.exec(head)?.[1] ?? /^\s*created\s*:\s*(\S+)/m.exec(head)?.[1];
		const modified = stamp ? Date.parse(stamp) : Number.NaN;
		return { type, modified: Number.isNaN(modified) ? fs.statSync(file).mtimeMs : modified };
	} catch {
		return {};
	}
}

/** The memory block's two sections, tiered against one shared budget. */
export function buildSections(layers: { global: Layer; project: Layer }, now: number): string[] {
	const reads = loadReads(now);
	const prepared = [layers.global, layers.project].map((layer) => {
		const entries = parseIndex(readIndexQuietly(layer));
		const scores = new Map(
			entries.map((entry) => [entry.name, scoreMemory(metaOf(layer, entry.name), reads.get(entry.name) ?? [], now)]),
		);
		return {
			layer,
			entries,
			score: (name: string) => scores.get(name) ?? 0,
			hotNeed: entries.reduce((sum, entry) => sum + bytes(hotLine(entry)) + 1, 0),
		};
	});
	const hot = splitBudget(INDEX_MAX_BYTES - NAMES_MAX_BYTES, prepared[0].hotNeed, prepared[1].hotNeed);
	const firstPass = prepared.map((p, i) => tierEntries(p.entries, p.score, hot[i], Number.MAX_SAFE_INTEGER));
	const nameNeed = firstPass.map((tier) => tier.names.reduce((sum, name) => sum + bytes(name) + 2, 0));
	const names = splitBudget(NAMES_MAX_BYTES, nameNeed[0], nameNeed[1]);
	return prepared
		.map((p, i) => {
			const body = renderTier(tierEntries(p.entries, p.score, hot[i], names[i]));
			return body && `### ${p.layer.scope === "global" ? "Everywhere" : p.layer.subject}\n\n${body}`;
		})
		.filter(Boolean);
}

export interface SearchHit {
	name: string;
	scope: Scope;
	description: string;
	snippet: string;
	score: number;
}

/** Plain term matching over names, hooks and bodies. A few hundred small files are
 * scanned faster than an index of them could be kept honest. */
export function searchLayer(layer: Layer, query: string): SearchHit[] {
	const terms = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).filter((term) => term.length > 1))];
	if (!terms.length) return [];
	const described = new Map(parseIndex(readIndexQuietly(layer)).map((entry) => [entry.name, entry.description]));
	const hits: SearchHit[] = [];
	for (const name of bodyFiles(layer)) {
		let raw: string;
		try {
			raw = fs.readFileSync(path.join(layer.dir, `${name}.md`), "utf-8");
		} catch {
			continue;
		}
		const description = described.get(name) ?? frontmatterOf(layer, name)?.description ?? "";
		const body = stripNonLoaded(raw);
		const lowName = name.toLowerCase();
		const lowDescription = description.toLowerCase();
		const lowBody = body.toLowerCase();
		let score = 0;
		let matched = 0;
		for (const term of terms) {
			const inBody = Math.min(lowBody.split(term).length - 1, 3);
			const termScore = (lowName.includes(term) ? 5 : 0) + (lowDescription.includes(term) ? 3 : 0) + inBody;
			if (termScore > 0) matched++;
			score += termScore;
		}
		if (!matched) continue;
		// A memory matching every term beats one that repeats a single term.
		score *= matched / terms.length;
		const line = body.split("\n").find((l) => terms.some((term) => l.toLowerCase().includes(term))) ?? "";
		hits.push({ name, scope: layer.scope, description, snippet: line.trim().slice(0, 160), score });
	}
	return hits;
}

function capBody(body: string): string {
	if (Buffer.byteLength(body, "utf-8") <= BODY_MAX_BYTES) return body;
	return `${body.slice(0, BODY_MAX_BYTES)}\n\n[memory truncated — split it into smaller memories]`;
}

export function saveMemory(
	layer: Layer,
	name: string | undefined,
	description: string | undefined,
	content: string | undefined,
	type: MemoryType = "reference",
	now: string = new Date().toISOString(),
): string {
	if (!name || !description || !content) return "save requires name, description, and content.";
	const hook = description.replace(/\s+/g, " ").trim();
	if ([...hook].length > HOOK_MAX_CHARS) {
		return `The description is the index line and must fit ${HOOK_MAX_CHARS} characters (this one is ${[...hook].length}). Shorten it to a hook that says what the memory is about; dates, numbers and caveats belong in the content. Nothing was saved.`;
	}
	withIndexLock(layer, () => {
		const index = readIndex(layer);
		fs.writeFileSync(path.join(layer.dir, `${name}.md`), composeMemory(name, hook, type, content, now));
		writeIndex(layer, upsertIndexLine(index || projectHeader(layer), name, hook));
	});
	commitStore(`save ${layer.scope === "global" ? "global" : path.basename(layer.dir)}/${name}`);
	return `Saved ${layer.scope} memory ${name}.`;
}

const MemoryParams = Type.Object({
	action: StringEnum(["save", "read", "search", "delete", "list", "check", "reindex"] as const, {
		description: "What to do",
	}),
	query: Type.Optional(Type.String({ description: "Keywords to look for in names, hooks and bodies (search)" })),
	name: Type.Optional(Type.String({ description: "Short kebab-case memory name (save/read/delete)" })),
	description: Type.Optional(
		Type.String({ description: `One-line hook for the index, at most ${HOOK_MAX_CHARS} characters (save)` }),
	),
	content: Type.Optional(Type.String({ description: "The memory itself, in markdown. Frontmatter is added for you." })),
	type: Type.Optional(
		StringEnum(MEMORY_TYPES, {
			description:
				"user (who they are, their setup) | feedback (guidance and corrections they gave you) | project (goals, constraints, decisions) | reference (pointers to external resources)",
		}),
	),
	scope: Type.Optional(
		StringEnum(["global", "project"] as const, {
			description:
				'Which layer. "global" = true wherever you work. "project" = true of THIS repository only. Defaults to project inside a repository, global outside one. For read/delete, omit it to search both.',
		}),
	),
});

const text = (body: string) => ({ content: [{ type: "text" as const, text: body }], details: {} });

/** `context_with_system` arrived in pi 0.87.0. */
function supportsContextWithSystem(): boolean {
	const [major, minor] = String(VERSION ?? "").split(".").map(Number);
	return major > 0 || (major === 0 && minor >= 87);
}

export default function markdownMemory(pi: ExtensionAPI) {
	let layers = layersFor(process.cwd());
	let inRepository = false;
	// The block a session carries is built once and kept: another agent's save must
	// not change this one's system prompt mid-conversation, which would cost every
	// running session its prompt cache. A compaction is a free moment to refresh.
	let snapshot: { at: number; body: string | undefined } | undefined;

	const resolveTarget = (scope: Scope | undefined, forWriting: boolean): Layer => {
		if (scope) return scope === "global" ? layers.global : layers.project;
		// Saving without saying: a repository's session is usually saying something
		// about that repository. Outside one there is nothing else it could mean.
		return forWriting && inRepository ? layers.project : layers.global;
	};

	/** Where a named memory actually is — project first, since a project memory
	 * shadowing a global one is the specific case that wants the specific answer. */
	const locate = (name: string, scope?: Scope): Layer | undefined => {
		const candidates = scope ? [resolveTarget(scope, false)] : [layers.project, layers.global];
		return candidates.find((layer) => fs.existsSync(path.join(layer.dir, `${name}.md`)));
	};

	pi.on("session_start", async (_event, ctx) => {
		layers = layersFor(ctx.cwd);
		inRepository = repoRoot(ctx.cwd) !== undefined;
		snapshot = undefined;
		if (!memoryEnabled()) return;
		const counts = [layers.global, layers.project].map((layer) => entryNames(readIndexQuietly(layer)).length);
		if (counts[0] + counts[1] > 0) {
			ctx.ui.notify(`Memory: ${counts[0]} global, ${counts[1]} for this project`, "info");
		}
		for (const layer of [layers.global, layers.project]) {
			const { missing } = checkLayer(layer);
			if (!missing.length) continue;
			ctx.ui.notify(
				`Memory: ${missing.length} ${layer.scope} ${missing.length === 1 ? "entry has" : "entries have"} no file (${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}) — run the memory tool with action "check"`,
				"warning",
			);
		}
	});

	pi.on("session_compact", async () => {
		snapshot = undefined;
	});

	/** The memory block for the system prompt, or undefined when there is nothing to load. */
	const memoryPrompt = (): string | undefined => {
		if (!memoryEnabled()) return undefined;
		const now = Date.now();
		if (snapshot && now - snapshot.at < SNAPSHOT_MAX_AGE_MS) return snapshot.body;
		const body = buildPrompt();
		snapshot = { at: now, body };
		return body;
	};

	const buildPrompt = (): string | undefined => {
		const sections = buildSections(layers, Date.now());
		if (!sections.length) return undefined;

		return `# Memory

You keep a persistent memory across sessions: one markdown file per memory, with a
one-line index per layer. Only the index below is loaded — read a memory with the
memory tool (action "read") when its line looks relevant to what you are doing. A
one-line hook is a pointer, not a fact to act on. The store is larger than this
block: the memories used most are listed with their hook, others by name only, and
the rest not at all. So before concluding that something is not known, and before
saving something new, run action "search" with a few keywords: it looks through
every name, hook and body. The block is as of the start of this session.

Two layers. **Everywhere** is what stays true wherever you work: the user, this
machine, standing preferences. The other is scoped to one repository and is only
here while you are working in it.

${sections.join("\n\n")}

Save (action "save") the moment something proves durable — a fact about this setup, a
decision and its reason, a correction from the user, anything you would otherwise
rediscover. Give it a \`type\`:

- **user** — who they are, their setup, how they like to work.
- **feedback** — guidance they gave you, corrections and confirmed approaches. Follow
  the body with **Why:** and **How to apply:** lines, so a later session can act on it.
- **project** — goals, constraints and decisions not derivable from the code or git
  history. Convert relative dates to absolute ones.
- **reference** — pointers to external resources: URLs, dashboards, tickets.

Scope it honestly: "project" for what is only true of this repository (the default
while you are in one), "global" for what you would want in any session. The
\`description\` becomes the index line, so write it as a hook someone scanning would
follow, in at most ${HOOK_MAX_CHARS} characters — that index is what you carry every turn, and
dates, numbers and caveats belong in the body.

Maintain it, do not just append. Before saving, check whether a memory already covers
the subject and update that one instead of adding a near-duplicate; link related
memories with [[name]]; delete what turns out to be wrong. Do not save what the
repository already records — its structure, past fixes, git history, existing docs —
or what only matters to this conversation. The store never fills up, so never drop
or shorten a memory to make room; merge two only when they say the same thing.`;
	};

	// Every request, not only typed turns. A `before_agent_start` override lives for
	// one run and that hook only fires for `session.prompt()`, so a turn an extension
	// starts (a subagent's result, an intercom message, a background job finishing)
	// went out without the index — and paid a full cache miss both ways. pi 0.87's
	// `context_with_system` runs for every provider request; the block is added there
	// as a named section of the leading system message, same bytes every time.
	// Upstream: earendil-works/pi#9432. Older engines keep the per-run override.
	if (supportsContextWithSystem()) {
		pi.on("context_with_system", async (event) => {
			const body = memoryPrompt();
			const head = event.messages[0] as { role?: string; sections?: Record<string, string | null> } | undefined;
			if (!body || head?.role !== "system") return undefined;
			const sections = { ...(head.sections ?? {}), memory: `<memory>\n${body}\n</memory>` };
			return { messages: [{ ...head, sections }, ...event.messages.slice(1)] as typeof event.messages };
		});
	} else {
		pi.on("before_agent_start", async (event) => {
			const body = memoryPrompt();
			return body ? { systemPrompt: `${event.systemPrompt}\n\n${body}` } : undefined;
		});
	}

	pi.registerTool({
		name: "memory",
		label: "Memory",
		description:
			"Your persistent memory across sessions, in two layers: global (true wherever you work) and project (true of this repository only). Save durable facts, decisions, corrections and preferences that are not derivable from the code. Actions: save (name + description + content, plus type and scope), read (name), search (query: keywords matched against every name, hook and body, including memories your prompt does not list), delete (name), list (every hook, live), check (report index/file disagreements), reindex (rebuild an index from the files). Your prompt lists the most used memories; search before deciding something is unknown.",
		parameters: MemoryParams,
		async execute(_id, params) {
			if (!memoryEnabled()) {
				return text("Memory is disabled (PI_MEMORY_DISABLED). Nothing was read or written.");
			}
			const name = params.name ? slugifyName(params.name) : undefined;

			if (params.action === "save") {
				const layer = resolveTarget(params.scope, true);
				try {
					return text(saveMemory(layer, name, params.description, params.content, params.type));
				} catch (error) {
					return text(
						`Memory save failed: ${error instanceof Error ? error.message : String(error)}. The index was left untouched.`,
					);
				}
			}

			if (params.action === "read") {
				if (!name) return text("read requires name.");
				const layer = locate(name, params.scope);
				if (!layer) return text(`No memory named ${name}.`);
				try {
					const body = fs.readFileSync(path.join(layer.dir, `${name}.md`), "utf-8");
					logRead(name);
					return text(capBody(body));
				} catch {
					return text(`No memory named ${name}.`);
				}
			}

			if (params.action === "search") {
				const query = (params.query ?? params.name ?? "").trim();
				if (!query) return text("search requires query.");
				const targets = params.scope ? [resolveTarget(params.scope, false)] : [layers.project, layers.global];
				const hits = targets
					.flatMap((layer) => searchLayer(layer, query))
					.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
				if (!hits.length) return text(`No memory matches "${query}".`);
				const shown = hits.slice(0, 10).map((hit) => {
					const snippet = hit.snippet && !hit.description.includes(hit.snippet) ? `\n  > ${hit.snippet}` : "";
					return `- ${hit.name} (${hit.scope}): ${hit.description}${snippet}`;
				});
				const more = hits.length > 10 ? `\n(${hits.length - 10} weaker matches not shown; narrow the query)` : "";
				return text(`${shown.join("\n")}${more}\n\nRead one with action "read".`);
			}

			if (params.action === "delete") {
				if (!name) return text("delete requires name.");
				const layer = locate(name, params.scope);
				if (!layer) return text(`No memory named ${name}.`);
				try {
					withIndexLock(layer, () => {
						// Read the index before removing anything: refusing on a failed read
						// must leave both the file and the index as they were.
						const index = readIndex(layer);
						fs.rmSync(path.join(layer.dir, `${name}.md`), { force: true });
						const remaining = removeIndexLine(index, name);
						if (stripNonLoaded(remaining).trim()) writeIndex(layer, remaining);
						else fs.rmSync(indexPath(layer), { force: true });
					});
				} catch (error) {
					return text(
						`Memory delete failed: ${error instanceof Error ? error.message : String(error)}. Nothing was deleted.`,
					);
				}
				commitStore(`delete ${layer.scope === "global" ? "global" : path.basename(layer.dir)}/${name}`);
				return text(`Deleted ${layer.scope} memory ${name}.`);
			}

			if (params.action === "check") {
				const targets = params.scope ? [resolveTarget(params.scope, false)] : [layers.global, layers.project];
				const report = targets.map((layer) => {
					const { missing, orphans } = checkLayer(layer);
					const where = layer.scope === "global" ? "global" : `project (${layer.subject})`;
					if (!missing.length && !orphans.length) {
						const n = entryNames(readIndexQuietly(layer)).length;
						return `${where}: ${n} ${n === 1 ? "memory" : "memories"}, index and files agree.`;
					}
					const lines = [`${where}:`];
					if (missing.length) lines.push(`  indexed but no file: ${missing.join(", ")}`);
					if (orphans.length) lines.push(`  file but not indexed: ${orphans.join(", ")}`);
					lines.push(`  store: ${layer.dir}`);
					lines.push(`  fix with action "reindex" (rebuilds the index from the files).`);
					return lines.join("\n");
				});
				return text(report.join("\n"));
			}

			if (params.action === "reindex") {
				const targets = params.scope ? [resolveTarget(params.scope, false)] : [layers.global, layers.project];
				const report = targets.map((layer) => {
					const { added, removed, total } = reindexLayer(layer);
					const where = layer.scope === "global" ? "global" : `project (${layer.subject})`;
					const changes = [
						added.length ? `recovered ${added.length} (${added.join(", ")})` : "",
						removed.length ? `dropped ${removed.length} dead ${removed.length === 1 ? "line" : "lines"} (${removed.join(", ")})` : "",
					].filter(Boolean);
					return `${where}: ${total} ${total === 1 ? "memory" : "memories"} indexed${changes.length ? `, ${changes.join(", ")}` : ", nothing to fix"}.`;
				});
				return text(report.join("\n"));
			}

			const listing = [layers.global, layers.project]
				.map((layer) => {
					const index = stripNonLoaded(readIndexQuietly(layer)).trim();
					const where = layer.scope === "global" ? "### Everywhere" : `### ${layer.subject}`;
					return index ? `${where}\n\n${index}` : "";
				})
				.filter(Boolean);
			return text(listing.join("\n\n") || "No memories saved yet.");
		},
	});
}
