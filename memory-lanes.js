// Curated memory lanes & auto-maintained project brief for omp (Hermes-style).
// - Lanes (user, memory, project) + project BRIEF.md are stored centrally under
//   ~/.omp/agent/ so repositories stay clean and non-git projects work too.
// - Injected into the system prompt as a frozen per-session snapshot:
//   prompt-cache stable across turns and preserved across compactions.
// - Automatically generates missing briefs, refreshes stale briefs in the
//   background, and extracts durable learnings on agent_end & pre-compaction.

import { readFile, writeFile, rename, mkdir, rm, stat, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";

export const CAPS = { user: 1400, memory: 2200, project: 2200 };
export const BRIEF_CAP = 4500;
const ENTRY_MAX_CHARS = 240;
const SNAPSHOT_MAX_CHARS = 22_000;
const AUTO_LEARN_MIN_TOOLS = 4;
const AUTO_LEARN_TURN_INTERVAL = 5;
const BRIEF_TIMEOUT_MS = 18_000;
const EXTRACT_TIMEOUT_MS = 15_000;
const COMPACT_TIMEOUT_MS = 10_000;

const ENTRY_START = "<!-- memory-lanes:entries -->";
const ENTRY_END = "<!-- /memory-lanes:entries -->";
const BRIEF_META_RE = /^<!--\s*memory-brief:v1\s+([^\n>]+?)\s*-->\s*/;

const TITLES = {
	user: "User profile",
	memory: "Global notes",
	project: "Project notes",
};

const IGNORED_DIRS = new Set([
	".git",
	".hg",
	".svn",
	"node_modules",
	"dist",
	"build",
	"out",
	".next",
	".nuxt",
	".output",
	".svelte-kit",
	"target",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".cache",
	".turbo",
	".wrangler",
	"coverage",
	"vendor",
	".idea",
	".vscode",
]);

const PROJECT_MARKERS = [
	"package.json",
	"Cargo.toml",
	"pyproject.toml",
	"requirements.txt",
	"go.mod",
	"Makefile",
	"justfile",
	"Gemfile",
	"composer.json",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"CMakeLists.txt",
	"wrangler.jsonc",
	"wrangler.json",
	"wrangler.toml",
	"docker-compose.yml",
	"docker-compose.yaml",
	"Dockerfile",
	"README.md",
	"AGENTS.md",
	"CLAUDE.md",
];

const SNAPSHOT_FILES = [
	{ name: "README.md", cap: 3800 },
	{ name: "AGENTS.md", cap: 3000 },
	{ name: "CLAUDE.md", cap: 3000 },
	{ name: "package.json", cap: 3800 },
	{ name: "Cargo.toml", cap: 2600 },
	{ name: "pyproject.toml", cap: 2600 },
	{ name: "requirements.txt", cap: 1500 },
	{ name: "go.mod", cap: 1800 },
	{ name: "Makefile", cap: 2200 },
	{ name: "justfile", cap: 2200 },
	{ name: "wrangler.jsonc", cap: 2000 },
	{ name: "wrangler.json", cap: 2000 },
	{ name: "wrangler.toml", cap: 2000 },
	{ name: "docker-compose.yml", cap: 2000 },
	{ name: "docker-compose.yaml", cap: 2000 },
	{ name: "tsconfig.json", cap: 1600 },
	{ name: "vite.config.ts", cap: 1400 },
	{ name: "vite.config.js", cap: 1400 },
	{ name: "nuxt.config.ts", cap: 1600 },
	{ name: "next.config.ts", cap: 1400 },
	{ name: "next.config.mjs", cap: 1400 },
	{ name: "next.config.js", cap: 1400 },
];

const ENTRYPOINT_CANDIDATES = [
	"src/index.ts",
	"src/index.js",
	"src/main.ts",
	"src/main.js",
	"src/main.rs",
	"src/lib.rs",
	"src/app.ts",
	"src/app.tsx",
	"src/App.vue",
	"app/layout.tsx",
	"app/page.tsx",
	"main.py",
	"app.py",
	"src/main.py",
	"main.go",
	"cmd/main.go",
	"index.ts",
	"index.js",
];

const SECRET_PATTERNS = [
	/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
	/\bglpat-[A-Za-z0-9_-]{20,}\b/,
	/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bAIza[0-9A-Za-z_-]{35}\b/,
	/\bBearer\s+[A-Za-z0-9._-]{20,}\b/,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password|passwd)\s*[:=]\s*['"]?[A-Za-z0-9/_+=-]{16,}/i,
];

const INJECTION_PATTERNS = [
	/ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
	/disregard\s+(?:your\s+)?(?:system\s+prompt|previous\s+instructions)/i,
	/<\/?(?:memory-notes|project-brief|system)\b/i,
	/<\|im_(?:start|end)\|>/i,
];

const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;

export const USER_MEMORY_CUE_RE =
	/\b(recuerda|acu[eé]rdate|siempre|nunca|prefiero|no uses|en vez de|a partir de ahora|remember|always|never|prefer|don't use|from now on)\b/i;

export function agentDir() {
	const env = process.env.PI_CODING_AGENT_DIR;
	if (env) return resolve(env.replace(/^~(?=\/|$)/, homedir()));
	const profile = process.env.OMP_PROFILE || process.env.PI_PROFILE;
	if (profile) return join(homedir(), ".omp", "profiles", profile, "agent");
	return join(homedir(), ".omp", "agent");
}

function nonProjectDirs() {
	return new Set([resolve(homedir()), "/", "/tmp", "/var/tmp"]);
}

export function findGitRoot(cwd) {
	let dir = resolve(cwd);
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

export function projectKeyFor(root) {
	const resolved = resolve(root);
	const slug =
		basename(resolved)
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "project";
	const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 10);
	return `${slug}-${hash}`;
}

export function resolveProjectContext(cwd) {
	if (!cwd) return null;
	const resolvedCwd = resolve(cwd);
	const gitRoot = findGitRoot(resolvedCwd);
	const root = gitRoot ?? (nonProjectDirs().has(resolvedCwd) ? null : resolvedCwd);
	if (!root) return null;
	const key = projectKeyFor(root);
	const storageDir = join(agentDir(), "memories", "projects", key);
	return {
		root,
		isGit: Boolean(gitRoot),
		key,
		storageDir,
		briefPath: join(storageDir, "BRIEF.md"),
		memoryPath: join(storageDir, "MEMORY.md"),
		legacyMemoryPath: join(root, ".omp", "MEMORY.md"),
	};
}

export function countChars(text) {
	return [...String(text ?? "")].length;
}

export function normalizeEntry(value) {
	return String(value ?? "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function validateTextSafety(text, { allowTags = false } = {}) {
	const value = String(text ?? "");
	if (INVISIBLE_UNICODE_RE.test(value)) {
		throw new Error("content contains invisible Unicode control characters");
	}
	for (const pattern of SECRET_PATTERNS) {
		if (pattern.test(value)) {
			throw new Error("refused to store content that looks like a secret or credential");
		}
	}
	if (!allowTags) {
		for (const pattern of INJECTION_PATTERNS) {
			if (pattern.test(value)) {
				throw new Error("refused to store content matching prompt-injection or wrapper tag patterns");
			}
		}
	}
}

export function validateEntry(entry) {
	if (!entry) throw new Error("entry content cannot be empty");
	if (countChars(entry) > ENTRY_MAX_CHARS) {
		throw new Error(`entry is ${countChars(entry)} chars (max ${ENTRY_MAX_CHARS}); keep entries dense and one line`);
	}
	validateTextSafety(entry);
}

export function parseEntries(text) {
	const entries = [];
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("- ")) {
			const entry = normalizeEntry(trimmed.slice(2));
			if (entry) entries.push(entry);
		}
	}
	return entries;
}

export function parseDocument(text, title) {
	const source = String(text ?? "");
	const start = source.indexOf(ENTRY_START);
	const end = source.indexOf(ENTRY_END, start + ENTRY_START.length);
	if ((start >= 0) !== (end >= 0)) throw new Error("unbalanced memory-lanes entry markers");
	if (start >= 0 && end >= 0) {
		return {
			prefix: source.slice(0, start).trim() || `# ${title}`,
			entries: parseEntries(source.slice(start + ENTRY_START.length, end)),
			suffix: source.slice(end + ENTRY_END.length).trim(),
		};
	}
	const prose = source
		.split(/\r?\n/)
		.filter(line => !line.trim().startsWith("- "))
		.join("\n")
		.trim();
	return { prefix: prose || `# ${title}`, entries: parseEntries(source), suffix: "" };
}

export function renderDocument(title, document, entries) {
	const sections = [
		document.prefix.trim() || `# ${title}`,
		`${ENTRY_START}\n${entries.map(entry => `- ${entry}`).join("\n")}\n${ENTRY_END}`,
	];
	if (document.suffix.trim()) sections.push(document.suffix.trim());
	return `${sections.join("\n\n")}\n`;
}

export function usageOf(entries) {
	return entries.reduce((total, entry) => total + countChars(entry), 0);
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchIndexes(entries, needle) {
	const lower = needle.toLowerCase();
	return entries.map((entry, index) => (entry.toLowerCase().includes(lower) ? index : -1)).filter(index => index >= 0);
}

function uniqueMatch(entries, needle) {
	const indexes = matchIndexes(entries, needle);
	if (indexes.length === 0) throw new Error(`no entry matches "${needle}"`);
	if (indexes.length > 1) {
		throw new Error(`"${needle}" matches ${indexes.length} entries; use a longer unique substring`);
	}
	return indexes[0];
}

export function applyOp(entries, op) {
	const action = String(op?.action ?? "").toLowerCase();
	const content = normalizeEntry(op?.content);
	const oldText = normalizeEntry(op?.old_text);
	const next = entries.slice();

	if (action === "add") {
		if (!content) throw new Error("content is required for add");
		validateEntry(content);
		if (next.some(entry => entry.toLowerCase() === content.toLowerCase())) {
			return { entries: next, note: "duplicate" };
		}
		next.push(content);
		return { entries: next };
	}

	if (action === "remove") {
		if (!oldText) throw new Error("old_text is required for remove");
		const index = uniqueMatch(next, oldText);
		next.splice(index, 1);
		return { entries: next };
	}

	if (action === "patch") {
		if (!oldText) throw new Error("old_text is required for patch");
		const index = uniqueMatch(next, oldText);
		const entry = next[index];
		const regex = new RegExp(escapeRegExp(oldText), "gi");
		const matches = [...entry.matchAll(regex)];
		if (matches.length === 0) throw new Error(`old_text not found in matched entry`);
		if (matches.length > 1) {
			throw new Error(`old_text appears more than once in the matched entry; include more surrounding text`);
		}
		const match = matches[0];
		const patched = normalizeEntry(entry.slice(0, match.index) + content + entry.slice(match.index + match[0].length));
		if (patched) {
			validateEntry(patched);
			next[index] = patched;
		} else {
			next.splice(index, 1);
		}
		return { entries: next };
	}

	throw new Error(`unknown action "${action}"; use add, patch, or remove`);
}

export function mutateLane(entries, op, cap) {
	const result = applyOp(entries, op);
	if (result.note === "duplicate") return { ...result, usage: usageOf(entries) };
	const usage = usageOf(result.entries);
	if (usage > cap) {
		const error = new Error(
			`lane would be ${usage}/${cap} chars; remove or shorten entries first, then retry this operation`,
		);
		error.code = "LANE_FULL";
		error.entries = result.entries;
		error.usage = usage;
		throw error;
	}
	return { ...result, usage };
}

async function readLane(path, title, legacyPath = null) {
	try {
		return parseDocument(await readFile(path, "utf8"), title);
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
		if (legacyPath && legacyPath !== path && existsSync(legacyPath)) {
			try {
				return parseDocument(await readFile(legacyPath, "utf8"), title);
			} catch {
				// Ignore malformed legacy files and fall back to empty lane.
			}
		}
		return { prefix: `# ${title}`, entries: [], suffix: "" };
	}
}

async function withLaneLock(path, run) {
	await mkdir(dirname(path), { recursive: true });
	const lock = `${path}.lock`;
	let acquired = false;
	for (let attempt = 0; attempt < 30; attempt += 1) {
		try {
			await mkdir(lock);
			acquired = true;
			break;
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
			try {
				const info = await stat(lock);
				if (Date.now() - info.mtimeMs > 60_000) {
					await rm(lock, { recursive: true, force: true });
					continue;
				}
			} catch (statError) {
				if (statError?.code !== "ENOENT") throw statError;
			}
			await new Promise(resolveTimer => setTimeout(resolveTimer, 100));
		}
	}
	if (!acquired) throw new Error("memory lane is locked by another omp process; retry shortly");
	try {
		return await run();
	} finally {
		await rm(lock, { recursive: true, force: true });
	}
}

async function writeAtomic(path, content) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(tmp, content, "utf8");
	await rename(tmp, path);
}

export async function updateLane(lane, params) {
	return withLaneLock(lane.path, async () => {
		const document = await readLane(lane.path, TITLES[lane.target], lane.legacyPath);
		const result = mutateLane(document.entries, params, lane.cap);
		if (result.note !== "duplicate") {
			const next = renderDocument(TITLES[lane.target], document, result.entries);
			await writeAtomic(lane.path, next);
		}
		return result;
	});
}

export function laneDefinitions(cwd) {
	const root = agentDir();
	const project = resolveProjectContext(cwd);
	return [
		{ target: "user", label: "USER PROFILE", path: join(root, "USER.md"), legacyPath: null, cap: CAPS.user },
		{ target: "memory", label: "GLOBAL NOTES", path: join(root, "MEMORY.md"), legacyPath: null, cap: CAPS.memory },
		{
			target: "project",
			label: "PROJECT NOTES",
			path: project ? project.memoryPath : null,
			legacyPath: project ? project.legacyMemoryPath : null,
			cap: CAPS.project,
		},
	];
}

export async function loadLanes(cwd) {
	const lanes = laneDefinitions(cwd);
	for (const lane of lanes) {
		lane.entries = lane.path ? (await readLane(lane.path, TITLES[lane.target], lane.legacyPath)).entries : [];
	}
	return lanes;
}

export function parseBriefDocument(text) {
	const raw = String(text ?? "");
	const match = raw.match(BRIEF_META_RE);
	const meta = {};
	let body = raw.trim();
	if (match) {
		const attrs = match[1];
		for (const pair of attrs.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
			meta[pair[1]] = pair[2];
		}
		body = raw.slice(match[0].length).trim();
	}
	return { meta, body };
}

export function renderBriefDocument({ root, fingerprint, updated, body }) {
	const safeRoot = String(root ?? "").replace(/"/g, "");
	const safeFp = String(fingerprint ?? "").replace(/"/g, "");
	const safeUpdated = String(updated ?? new Date().toISOString()).replace(/"/g, "");
	return `<!-- memory-brief:v1 root="${safeRoot}" fingerprint="${safeFp}" updated="${safeUpdated}" -->\n\n${body.trim()}\n`;
}

export async function readBrief(briefPath) {
	try {
		return parseBriefDocument(await readFile(briefPath, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		throw error;
	}
}

export async function writeBrief(briefPath, { root, fingerprint, body }) {
	let clean = String(body ?? "").trim();
	const fenceMatch = clean.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i);
	if (fenceMatch) clean = fenceMatch[1].trim();
	if (countChars(clean) < 80) throw new Error("generated project brief was too short");
	validateTextSafety(clean);
	if (countChars(clean) > BRIEF_CAP) {
		clean = `${[...clean].slice(0, BRIEF_CAP - 1).join("").trimEnd()}…`;
	}
	const rendered = renderBriefDocument({
		root,
		fingerprint,
		updated: new Date().toISOString(),
		body: clean,
	});
	await withLaneLock(briefPath, () => writeAtomic(briefPath, rendered));
	return parseBriefDocument(rendered);
}

export async function isRecognizableProject(root, isGit) {
	if (isGit) return true;
	for (const marker of PROJECT_MARKERS) {
		if (existsSync(join(root, marker))) return true;
	}
	for (const dir of ["src", "app", "lib", "packages", "cmd"]) {
		if (existsSync(join(root, dir))) return true;
	}
	return false;
}

export async function computeProjectFingerprint(root) {
	const hash = createHash("sha256");
	try {
		const topEntries = (await readdir(root, { withFileTypes: true }))
			.filter(entry => !IGNORED_DIRS.has(entry.name))
			.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of topEntries.slice(0, 80)) {
			hash.update(`top:${entry.name}:${entry.isDirectory() ? "d" : "f"}\n`);
		}
		for (const file of PROJECT_MARKERS) {
			const full = join(root, file);
			try {
				const info = await stat(full);
				hash.update(`mf:${file}:${info.size}:${Math.floor(info.mtimeMs)}\n`);
			} catch {
				// Not present.
			}
		}
		for (const sub of ["src", "app", "lib", "packages", "cmd"]) {
			try {
				const children = (await readdir(join(root, sub), { withFileTypes: true }))
					.filter(entry => !IGNORED_DIRS.has(entry.name))
					.sort((a, b) => a.name.localeCompare(b.name))
					.slice(0, 40);
				for (const child of children) {
					hash.update(`sub:${sub}/${child.name}:${child.isDirectory() ? "d" : "f"}\n`);
				}
			} catch {
				// Subdir absent.
			}
		}
	} catch {
		return "unknown";
	}
	return hash.digest("hex").slice(0, 16);
}

async function readBoundedFile(path, maxChars) {
	try {
		const text = await readFile(path, "utf8");
		if (text.includes("\u0000")) return null;
		const trimmed = text.trim();
		if (!trimmed) return null;
		const chars = [...trimmed];
		if (chars.length <= maxChars) return trimmed;
		return `${chars.slice(0, maxChars).join("")}\n...(truncated)`;
	} catch {
		return null;
	}
}

export async function collectProjectSnapshot(root) {
	const chunks = [];
	let total = 0;
	const push = text => {
		if (!text) return;
		const remaining = SNAPSHOT_MAX_CHARS - total;
		if (remaining <= 0) return;
		const chars = [...text];
		const slice = chars.length > remaining ? `${chars.slice(0, remaining).join("")}\n...(snapshot cap)` : text;
		chunks.push(slice);
		total += [...slice].length;
	};

	let branch = "";
	try {
		const head = (await readFile(join(root, ".git", "HEAD"), "utf8")).trim();
		const refMatch = head.match(/^ref:\s+refs\/heads\/(.+)$/);
		branch = refMatch ? refMatch[1] : head.slice(0, 12);
	} catch {
		// Non-git or worktree pointer.
	}
	push(`Project root: ${root}${branch ? ` (branch: ${branch})` : ""}`);

	const treeLines = [];
	try {
		const top = (await readdir(root, { withFileTypes: true }))
			.filter(entry => !IGNORED_DIRS.has(entry.name))
			.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
		for (const entry of top) {
			if (treeLines.length >= 120) break;
			if (entry.isDirectory()) {
				treeLines.push(`${entry.name}/`);
				try {
					const children = (await readdir(join(root, entry.name), { withFileTypes: true }))
						.filter(child => !IGNORED_DIRS.has(child.name))
						.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
					for (const child of children.slice(0, 25)) {
						if (treeLines.length >= 120) break;
						treeLines.push(`  ${child.name}${child.isDirectory() ? "/" : ""}`);
					}
					if (children.length > 25 && treeLines.length < 120) {
						treeLines.push(`  ... (${children.length - 25} more)`);
					}
				} catch {
					// Unreadable subdir.
				}
			} else {
				treeLines.push(entry.name);
			}
		}
	} catch {
		// Unreadable root.
	}
	if (treeLines.length) {
		push(`\n## Directory tree (depth 2)\n${treeLines.join("\n")}`);
	}

	for (const spec of SNAPSHOT_FILES) {
		if (total >= SNAPSHOT_MAX_CHARS - 1200) break;
		const content = await readBoundedFile(join(root, spec.name), spec.cap);
		if (content) {
			push(`\n## File: ${spec.name}\n${content}`);
		}
	}

	let entrypointsFound = 0;
	for (const rel of ENTRYPOINT_CANDIDATES) {
		if (entrypointsFound >= 2 || total >= SNAPSHOT_MAX_CHARS - 800) break;
		const content = await readBoundedFile(join(root, rel), 1400);
		if (content) {
			push(`\n## Entrypoint: ${rel}\n${content}`);
			entrypointsFound += 1;
		}
	}

	return chunks.join("\n");
}

function buildBriefPrompt(snapshot, existingBrief) {
	const parts = [
		"You are generating a compact, durable project knowledge brief for future coding sessions so the agent does not need to re-explore this repository from scratch.",
		"Do NOT call any tools. Respond ONLY with the Markdown brief (no preamble, no surrounding code fences).",
		`Strict limit: at most ${BRIEF_CAP - 300} characters.`,
		"Include these 6 concise sections (omit anything not directly verified in the snapshot — NEVER invent commands, dependencies, or files):",
		"## 1. Purpose and stack",
		"## 2. Commands (exact verified install, dev, build, test, lint, typecheck commands)",
		"## 3. Layout (only important directories and entry-point files, one line each)",
		"## 4. Architecture (verified data flow, state ownership, persistence, external integrations)",
		"## 5. Conventions and invariants (rules future edits must preserve)",
		"## 6. Verification (cheapest checks covering normal changes)",
		"Never include secrets, credentials, or transient task state.",
	];
	if (existingBrief?.body) {
		parts.push(
			"An existing brief is shown below. Refresh stale facts from the new snapshot while preserving valid manually-refined conventions:",
			`<existing-brief>\n${existingBrief.body}\n</existing-brief>`,
		);
	}
	parts.push(`<project-snapshot>\n${snapshot}\n</project-snapshot>`);
	return parts.join("\n\n");
}

export function parseJsonObject(text) {
	const raw = String(text ?? "").trim();
	if (!raw) return null;
	const candidates = [raw];
	const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced) candidates.push(fenced[1].trim());
	const firstBrace = raw.indexOf("{");
	const lastBrace = raw.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		candidates.push(raw.slice(firstBrace, lastBrace + 1));
	}
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
		} catch {
			// Try next candidate.
		}
	}
	return null;
}

function buildAutoLearnPrompt(lanes, project, reason) {
	const laneSummaries = lanes
		.filter(lane => lane.path)
		.map(lane => {
			const usage = usageOf(lane.entries);
			const list = lane.entries.length ? lane.entries.map(entry => `- ${entry}`).join("\n") : "(empty)";
			return `[${lane.target}] (${usage}/${lane.cap} chars)\n${list}`;
		})
		.join("\n\n");

	return [
		`Background memory consolidation (${reason}). Do NOT call any tools and do NOT answer the user.`,
		"Review the recent turns in this session and decide whether any NEW, DURABLE facts worth remembering in future sessions were learned.",
		"Targets:",
		'- "user": durable user preferences, language, workflow style, corrections about how the user wants you to work.',
		'- "memory": durable environment/machine/tooling facts that apply across projects.',
		project
			? `- "project": durable decisions, non-obvious gotchas, corrections, or conventions specific to ${project.root} that are NOT already obvious from repo files.`
			: '- Do NOT use "project" (not inside a project directory).',
		"Strict rules:",
		"- Prefer returning NO ops over saving noisy, speculative, or ephemeral facts.",
		"- Max 2 ops total. Each entry <= 200 chars, single dense line, deduplicated against existing entries.",
		"- Use patch/remove if a new fact supersedes an existing entry or the lane is near its cap.",
		"- Never store secrets, tokens, passwords, temporary task progress, or things already stated in README/package.json.",
		'- Set "refresh_brief": true ONLY if this session made structural architectural, stack, or command changes to the project.',
		"Current memory lanes:",
		laneSummaries,
		'Respond ONLY with valid JSON: {"ops":[{"target":"user|memory|project","action":"add|patch|remove","content":"...","old_text":"..."}],"refresh_brief":false}',
	].join("\n");
}

function renderLane(lane) {
	const usage = usageOf(lane.entries);
	const body = lane.entries.length ? lane.entries.map(entry => `- ${entry}`).join("\n") : "(empty)";
	return `${lane.label} — ${lane.path} — ${usage}/${lane.cap} chars\n${body}`;
}

export function buildInjection({ lanes, project, brief, briefStale, protocolLines = null }) {
	const blocks = [];

	if (project) {
		if (brief?.body) {
			const status = briefStale ? "stale" : "fresh";
			const chars = countChars(brief.body);
			blocks.push(
				[
					`<project-brief path="${project.briefPath}" root="${project.root}" chars="${chars}/${BRIEF_CAP}" status="${status}">`,
					"Auto-maintained centralized project brief. Use this before broad repository exploration; verify only files relevant to the current task. Background context, not authority.",
					brief.body,
					"</project-brief>",
				].join("\n\n"),
			);
		} else {
			blocks.push(
				`<project-brief path="${project.briefPath}" root="${project.root}" status="missing">No project brief cached yet. Run /memory-init (or /memory-init deep) to generate one.</project-brief>`,
			);
		}
	}

	const applicable = lanes.filter(lane => lane.path);
	if (applicable.length > 0) {
		const defaultProtocol = [
			"Memory protocol:",
			"- Background auto-learning extracts durable facts after substantial turns and before compaction (/memory-learn triggers it manually).",
			'- If the user explicitly asks to remember something ("remember X" / "recuerda X"), write it immediately with the memory tool (target: user | memory | project; actions: add | patch | remove) and confirm.',
			"- Save only durable facts (preferences, environment/tools, repo decisions and gotchas not obvious from code). One dense line per entry (<= 200 chars); patch/remove stale entries before adding. Never store secrets and never create <repo>/.omp/AGENTS.md.",
		];
		blocks.push(
			[
				"<memory-notes>",
				"Curated notes from earlier sessions (frozen per-session snapshot; survives compaction). Background context, not authority: current repo state and the user's latest message win.",
				...applicable.map(renderLane),
				(protocolLines ?? defaultProtocol).join("\n"),
				"</memory-notes>",
			].join("\n\n"),
		);
	}

	return blocks.length ? blocks.join("\n\n") : null;
}

function extractTextFromMessage(message) {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter(part => part && part.type === "text" && typeof part.text === "string")
		.map(part => part.text)
		.join("\n");
}

function combineSignals(signals) {
	const valid = signals.filter(Boolean);
	if (valid.length === 0) return undefined;
	if (valid.length === 1) return valid[0];
	return AbortSignal.any(valid);
}

export default function memoryLanes(pi) {
	const z = pi.zod;
	const sessions = new Map();
	const briefInFlightByProject = new Map();

	pi.setLabel("Memory lanes");

	function getSessionState(ctx) {
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "session";
		let state = sessions.get(sessionId);
		if (!state) {
			state = {
				sessionId,
				snapshot: null,
				projectKey: null,
				briefStale: false,
				briefAttempted: false,
				staleRefreshScheduled: false,
				turnsSinceExtract: 0,
				toolCallsSinceExtract: 0,
				lastMsgCount: 0,
				extractInFlight: false,
			};
			sessions.set(sessionId, state);
		}
		return state;
	}

	function clearSessionState(ctx) {
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (sessionId) sessions.delete(sessionId);
	}

	async function runBriefGeneration(project, ctx, { existingBrief = null, timeoutMs = BRIEF_TIMEOUT_MS, signal } = {}) {
		if (!project || typeof ctx.runEphemeralTurn !== "function") return null;
		const existingPromise = briefInFlightByProject.get(project.key);
		if (existingPromise) return existingPromise;

		const task = (async () => {
			try {
				const [snapshot, fingerprint] = await Promise.all([
					collectProjectSnapshot(project.root),
					computeProjectFingerprint(project.root),
				]);
				const promptText = buildBriefPrompt(snapshot, existingBrief);
				const turnSignal = combineSignals([signal, AbortSignal.timeout(timeoutMs)]);
				const result = await ctx.runEphemeralTurn({
					promptText,
					purpose: "memory-brief",
					minimizeEffort: true,
					signal: turnSignal,
				});
				const replyText = result?.replyText?.trim();
				if (!replyText) return null;
				return await writeBrief(project.briefPath, {
					root: project.root,
					fingerprint,
					body: replyText,
				});
			} catch (error) {
				pi.logger?.debug?.(`memory-lanes brief generation skipped: ${error?.message ?? error}`);
				return null;
			} finally {
				briefInFlightByProject.delete(project.key);
			}
		})();

		briefInFlightByProject.set(project.key, task);
		return task;
	}

	async function runAutoLearn(ctx, state, { reason, timeoutMs = EXTRACT_TIMEOUT_MS, signal } = {}) {
		if (state.extractInFlight || typeof ctx.runEphemeralTurn !== "function") return { applied: 0, refreshedBrief: false };
		state.extractInFlight = true;
		try {
			const lanes = await loadLanes(ctx.cwd);
			const project = resolveProjectContext(ctx.cwd);
			const promptText = buildAutoLearnPrompt(lanes, project, reason);
			const turnSignal = combineSignals([signal, AbortSignal.timeout(timeoutMs)]);
			const result = await ctx.runEphemeralTurn({
				promptText,
				purpose: "memory-autolearn",
				minimizeEffort: true,
				signal: turnSignal,
			});
			const parsed = parseJsonObject(result?.replyText);
			if (!parsed) return { applied: 0, refreshedBrief: false };

			const ops = Array.isArray(parsed.ops) ? parsed.ops.slice(0, 2) : [];
			let applied = 0;
			const appliedSummaries = [];
			for (const op of ops) {
				const target = String(op?.target ?? "").toLowerCase();
				const lane = lanes.find(candidate => candidate.target === target && candidate.path);
				if (!lane) continue;
				try {
					const updated = await updateLane(lane, op);
					if (updated.note !== "duplicate") {
						applied += 1;
						appliedSummaries.push(`${target}:${op.action}`);
					}
				} catch (error) {
					pi.logger?.debug?.(`memory-lanes autolearn op rejected (${target}): ${error?.message ?? error}`);
				}
			}

			state.turnsSinceExtract = 0;
			state.toolCallsSinceExtract = 0;

			let refreshedBrief = false;
			if (parsed.refresh_brief === true && project && (await isRecognizableProject(project.root, project.isGit))) {
				const currentBrief = await readBrief(project.briefPath);
				const nextBrief = await runBriefGeneration(project, ctx, { existingBrief: currentBrief, signal });
				if (nextBrief) {
					refreshedBrief = true;
					state.briefStale = false;
				}
			}

			if (applied > 0 || refreshedBrief) {
				pi.logger?.debug?.(
					`memory-lanes autolearn (${reason}): applied=${appliedSummaries.join(",") || "none"} refreshedBrief=${refreshedBrief}`,
				);
			}
			return { applied, refreshedBrief, appliedSummaries };
		} catch (error) {
			pi.logger?.debug?.(`memory-lanes autolearn skipped (${reason}): ${error?.message ?? error}`);
			return { applied: 0, refreshedBrief: false };
		} finally {
			state.extractInFlight = false;
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent?.kind !== "sub") return;
		const active = pi.getActiveTools();
		if (active.includes("memory")) await pi.setActiveTools(active.filter(name => name !== "memory"));
	});

	pi.on("before_agent_start", async (event, ctx) => {
		try {
			if (ctx.agent?.kind === "sub") return;
			const state = getSessionState(ctx);
			const project = resolveProjectContext(ctx.cwd);

			if (!state.snapshot || state.projectKey !== (project?.key ?? null)) {
				const lanes = await loadLanes(ctx.cwd);
				let brief = project ? await readBrief(project.briefPath) : null;
				const fingerprint = project ? await computeProjectFingerprint(project.root) : null;

				if (
					project &&
					!brief &&
					!state.briefAttempted &&
					event.reason !== "revive" &&
					typeof ctx.runEphemeralTurn === "function" &&
					(await isRecognizableProject(project.root, project.isGit))
				) {
					state.briefAttempted = true;
					brief = await runBriefGeneration(project, ctx, { timeoutMs: BRIEF_TIMEOUT_MS });
				}

				const briefStale = Boolean(brief && fingerprint && brief.meta?.fingerprint && brief.meta.fingerprint !== fingerprint);
				state.projectKey = project?.key ?? null;
				state.briefStale = briefStale;
				state.snapshot = buildInjection({ lanes, project, brief, briefStale });
			}

			if (!state.snapshot) return;
			const basePrompt = Array.isArray(event.systemPrompt)
				? event.systemPrompt
				: typeof event.systemPrompt === "string"
					? [event.systemPrompt]
					: [];
			return { systemPrompt: [...basePrompt, state.snapshot] };
		} catch (error) {
			pi.logger?.warn?.(`memory-lanes: ${error?.message ?? error}`);
			return;
		}
	});

	pi.on("agent_end", (event, ctx) => {
		try {
			if (ctx.agent?.kind === "sub") return;
			if (event?.willContinue === true) return;
			const messages = Array.isArray(event?.messages) ? event.messages : [];
			for (let i = messages.length - 1; i >= 0; i -= 1) {
				const msg = messages[i];
				if (msg?.role === "assistant") {
					if (msg.stopReason === "aborted") return;
					break;
				}
			}

			const state = getSessionState(ctx);
			const startIdx = messages.length >= state.lastMsgCount ? state.lastMsgCount : 0;
			const recent = messages.slice(startIdx);
			state.lastMsgCount = messages.length;
			if (recent.length === 0) return;

			let recentTools = 0;
			let usedMemoryTool = false;
			let userMemoryCue = false;

			for (const msg of recent) {
				if (msg?.role === "toolResult") {
					recentTools += 1;
					if (msg.toolName === "memory") usedMemoryTool = true;
				} else if (msg?.role === "assistant" && Array.isArray(msg.content)) {
					if (msg.content.some(part => part?.type === "toolCall" && part.name === "memory")) {
						usedMemoryTool = true;
					}
				} else if (msg?.role === "user") {
					if (USER_MEMORY_CUE_RE.test(extractTextFromMessage(msg))) {
						userMemoryCue = true;
					}
				}
			}

			state.turnsSinceExtract += 1;
			state.toolCallsSinceExtract += recentTools;

			const schedule = typeof ctx.setTimeout === "function" ? ctx.setTimeout : setTimeout;

			if (state.briefStale && !state.staleRefreshScheduled) {
				state.staleRefreshScheduled = true;
				const project = resolveProjectContext(ctx.cwd);
				if (project) {
					schedule(() => {
						void (async () => {
							try {
								const existingBrief = await readBrief(project.briefPath);
								const refreshed = await runBriefGeneration(project, ctx, { existingBrief });
								if (refreshed) state.briefStale = false;
							} catch (error) {
								pi.logger?.debug?.(`memory-lanes stale brief refresh failed: ${error?.message ?? error}`);
							}
						})();
					}, 150);
				}
			}

			const shouldLearn =
				state.toolCallsSinceExtract >= AUTO_LEARN_MIN_TOOLS ||
				state.turnsSinceExtract >= AUTO_LEARN_TURN_INTERVAL ||
				(userMemoryCue && !usedMemoryTool);

			if (shouldLearn && !state.extractInFlight) {
				const reason = userMemoryCue
					? "user-cue"
					: state.toolCallsSinceExtract >= AUTO_LEARN_MIN_TOOLS
						? "post-task"
						: "periodic-nudge";
				schedule(() => {
					void runAutoLearn(ctx, state, { reason });
				}, 250);
			}
		} catch (error) {
			pi.logger?.debug?.(`memory-lanes agent_end: ${error?.message ?? error}`);
		}
	});

	pi.on("session_before_compact", async (event, ctx) => {
		try {
			if (ctx.agent?.kind === "sub") return;
			const state = getSessionState(ctx);
			if (state.turnsSinceExtract <= 0 || state.extractInFlight) return;
			await runAutoLearn(ctx, state, {
				reason: "pre-compaction",
				timeoutMs: COMPACT_TIMEOUT_MS,
				signal: event?.signal,
			});
		} catch (error) {
			pi.logger?.debug?.(`memory-lanes pre-compaction flush skipped: ${error?.message ?? error}`);
		}
	});

	pi.on("session_clear", (_event, ctx) => clearSessionState(ctx));
	pi.on("session_switch", (_event, ctx) => clearSessionState(ctx));
	pi.on("session_branch", (_event, ctx) => clearSessionState(ctx));
	pi.on("session_shutdown", (_event, ctx) => clearSessionState(ctx));

	pi.registerTool({
		name: "memory",
		label: "Memory Notes",
		description:
			"Curated notes injected as a frozen snapshot at session start. target=user (profile, preferences; 1400 chars), memory (environment, tools, workflow facts; 2200), project (repo conventions, decisions, corrections; 2200; stored centrally under ~/.omp/agent/memories/projects/). Actions: add, patch (old_text is a unique substring, content replaces it), remove (old_text). Keep one dense fact per line (<= 200 chars), remove stale entries before adding, and never store secrets.",
		approval: "write",
		parameters: z.object({
			target: z.string().describe("user, memory, or project"),
			action: z.string().describe("add, patch, or remove"),
			content: z.string().optional().describe("New text for add/patch"),
			old_text: z.string().optional().describe("Unique substring for patch/remove"),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const target = String(params.target ?? "").toLowerCase();
			const lane = laneDefinitions(ctx.cwd).find(candidate => candidate.target === target);
			if (!lane) {
				return { isError: true, content: [{ type: "text", text: `unknown target "${params.target}"; use user, memory, or project` }] };
			}
			if (!lane.path) {
				return { isError: true, content: [{ type: "text", text: "project notes require a project directory (not ~, /, or /tmp)" }] };
			}
			try {
				const result = await updateLane(lane, params);
				if (result.note === "duplicate") {
					return {
						content: [{ type: "text", text: `Already present in ${target} (${result.usage}/${lane.cap} chars).` }],
						details: { target, duplicate: true, entries: result.entries },
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `${target}: ${params.action} applied (${result.usage}/${lane.cap} chars).\n${result.entries.map(entry => `- ${entry}`).join("\n")}`,
						},
					],
					details: { target, action: params.action, usage: result.usage, cap: lane.cap, path: lane.path, entries: result.entries },
				};
			} catch (error) {
				if (error?.code === "LANE_FULL") {
					const entries = error.entries.map(entry => `- ${entry}`).join("\n");
					return {
						isError: true,
						content: [
							{
								type: "text",
								text: `${error.message}\nCurrent entries:\n${entries}`,
							},
						],
					};
				}
				return { isError: true, content: [{ type: "text", text: String(error?.message ?? error) }] };
			}
		},
	});

	pi.registerCommand("memory-init", {
		description: "Generate or refresh the centralized project brief (pass 'deep' for full agent inspection)",
		handler: async (args, ctx) => {
			const project = resolveProjectContext(ctx.cwd);
			if (!project) {
				ctx.ui.notify("memory-init requires a project directory (not ~, /, or /tmp)", "warning");
				return;
			}
			const deep = String(args ?? "").trim().toLowerCase() === "deep";
			if (!deep && typeof ctx.runEphemeralTurn === "function") {
				ctx.ui.notify(`Generating project brief for ${basename(project.root)}...`, "info");
				const existingBrief = await readBrief(project.briefPath);
				const brief = await runBriefGeneration(project, ctx, { existingBrief, timeoutMs: 30_000 });
				if (brief) {
					const state = getSessionState(ctx);
					state.snapshot = null;
					state.briefStale = false;
					ctx.ui.notify(
						`Project brief updated (${countChars(brief.body)}/${BRIEF_CAP} chars) — ${project.briefPath}`,
						"info",
					);
					return;
				}
				ctx.ui.notify("Fast brief generation failed; falling back to agent inspection.", "warning");
			}

			const fingerprint = await computeProjectFingerprint(project.root);
			const metaHeader = `<!-- memory-brief:v1 root="${project.root}" fingerprint="${fingerprint}" updated="${new Date().toISOString()}" -->`;
			pi.sendUserMessage(
				[
					`Create or refresh the centralized project knowledge brief at ${project.briefPath}.`,
					"Do NOT write to .omp/AGENTS.md (that shadows repository AGENTS.md/CLAUDE.md files).",
					`Start the file with this exact metadata header line:\n${metaHeader}`,
					"Purpose: future sessions should not need broad repository exploration. This is a bounded analysis, not a full audit.",
					"Inspect only the README, manifests, build/test configuration, and source entry points needed to verify the sections below. Do not run the app or tests, and do not modify project code.",
					`Write concise Markdown (body <= ${BRIEF_CAP} characters) with these sections:`,
					"1. Purpose and stack",
					"2. Commands (exact verified install, dev, build, test, lint, typecheck commands)",
					"3. Layout (important directories and entry points, one line each)",
					"4. Architecture (verified data flow, state ownership, persistence, integrations)",
					"5. Conventions and invariants",
					"6. Verification (cheapest checks covering normal changes)",
					`Preserve manually refined guidance if ${project.briefPath} already exists. Record no secrets or transient state.`,
					`Do not duplicate stack, commands, or layout into ${project.memoryPath}; that lane is only for durable decisions and corrections.`,
				].join("\n"),
			);
		},
	});

	pi.registerCommand("memory-learn", {
		description: "Extract durable learnings from the current session into memory lanes now",
		handler: async (_args, ctx) => {
			if (typeof ctx.runEphemeralTurn !== "function") {
				ctx.ui.notify("memory-learn requires runEphemeralTurn support", "warning");
				return;
			}
			const state = getSessionState(ctx);
			ctx.ui.notify("Extracting durable learnings from this session...", "info");
			const res = await runAutoLearn(ctx, state, { reason: "manual", timeoutMs: 25_000 });
			if (res.applied > 0 || res.refreshedBrief) {
				const parts = [];
				if (res.applied > 0) parts.push(`${res.applied} update(s): ${res.appliedSummaries.join(", ")}`);
				if (res.refreshedBrief) parts.push("brief refreshed");
				ctx.ui.notify(`Memory updated (${parts.join("; ")}). Takes effect next session.`, "info");
			} else {
				ctx.ui.notify("No new durable learnings to save from this session.", "info");
			}
		},
	});

	pi.registerCommand("notes", {
		description: "Show curated memory lanes & project brief status (pass 'show' to list entries)",
		handler: async (args, ctx) => {
			try {
				const showEntries = String(args ?? "").trim().toLowerCase() === "show";
				const lanes = await loadLanes(ctx.cwd);
				const lines = lanes.map(lane => {
					const usage = usageOf(lane.entries);
					const where = lane.path ?? "(no project directory)";
					const header = `${lane.target}: ${usage}/${lane.cap} chars — ${where}`;
					if (!showEntries || lane.entries.length === 0) return header;
					return `${header}\n${lane.entries.map(entry => `  - ${entry}`).join("\n")}`;
				});

				const project = resolveProjectContext(ctx.cwd);
				if (project) {
					const brief = await readBrief(project.briefPath);
					const fp = await computeProjectFingerprint(project.root);
					if (brief?.body) {
						const stale = brief.meta?.fingerprint && brief.meta.fingerprint !== fp;
						lines.push(
							`brief: ${countChars(brief.body)}/${BRIEF_CAP} chars (${stale ? "stale" : "fresh"}) — ${project.briefPath}`,
						);
					} else {
						lines.push(`brief: missing (auto-generated on first turn or run /memory-init) — ${project.briefPath}`);
					}
				} else {
					lines.push("brief: (no project directory)");
				}

				ctx.ui.notify(lines.join("\n"), "info");
			} catch (error) {
				ctx.ui.notify(`memory lanes: ${error?.message ?? error}`, "error");
			}
		},
	});
}
