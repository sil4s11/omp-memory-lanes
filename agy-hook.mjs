#!/usr/bin/env node
// Antigravity CLI (agy) lifecycle hook for omp-memory-lanes.
// - SessionStart: reads shared centralized memory lanes & project brief from
//   ~/.omp/agent/ and injects them once at startup via injectSteps.
// - Stop: Hermes-style automatic memory nudge after substantial work, every N
//   turns, or when the user expresses a memory/preference cue (guarded by
//   continuationActive so it never loops).

import { readFile, writeFile, mkdir, open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
	USER_MEMORY_CUE_RE,
	resolveProjectContext,
	isRecognizableProject,
	loadLanes,
	readBrief,
	computeProjectFingerprint,
	buildInjection,
} from "./memory-lanes.js";

const STOP_MIN_EXECUTIONS = 5;
const STOP_TURN_INTERVAL = 5;
const TRANSCRIPT_TAIL_BYTES = 65_536;
const MEMORY_TOOL_CALL_RE = /"(?:mcp_omp-memory-lanes_)?(?:memory|memory_write_brief)"/;

async function readStdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8").trim();
}

function resolveWorkspaceCwd(payload) {
	return (
		(typeof payload.cwd === "string" && payload.cwd.trim()) ||
		(Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0]) ||
		process.cwd()
	);
}

async function handleSessionStart(payload) {
	const cwd = resolveWorkspaceCwd(payload);
	const project = resolveProjectContext(cwd);
	const lanes = await loadLanes(cwd);
	const brief = project ? await readBrief(project.briefPath) : null;
	const fingerprint = project ? await computeProjectFingerprint(project.root) : null;
	const briefStale = Boolean(brief && fingerprint && brief.meta?.fingerprint && brief.meta.fingerprint !== fingerprint);

	const cwdHint = project ? ` (pass cwd="${project.root}")` : "";
	const protocolLines = [
		"Shared memory protocol (synced with omp via the omp-memory-lanes MCP server):",
		`- Read-write shared store: call the MCP \`memory\` tool (target: user | memory | project; actions: add | patch | remove${cwdHint}) when durable facts emerge: user preferences, corrections, environment/tool facts, or repo decisions/gotchas not obvious from code.`,
		'- If the user explicitly asks to remember something ("remember X" / "recuerda X"), call the MCP `memory` tool now and confirm.',
		project
			? `- If <project-brief> above is missing or stale (or after structural changes), call \`memory_project_snapshot\` and \`memory_write_brief\` with cwd="${project.root}" to keep the shared brief fresh for both agy and omp.`
			: "- Not inside a project directory: use only target=user or target=memory.",
		"- Keep one dense line per entry (<= 200 chars); patch/remove stale entries before adding. Never store secrets and never create <repo>/.omp/AGENTS.md.",
	];

	const content = buildInjection({ lanes, project, brief, briefStale, protocolLines });
	if (!content) {
		process.stdout.write("{}\n");
		return;
	}

	process.stdout.write(
		`${JSON.stringify({
			injectSteps: [
				{
					systemMessage: {
						systemMessage: content,
					},
				},
			],
		})}\n`,
	);
}

function stateFilePath(payload) {
	if (typeof payload.artifactDirectoryPath === "string" && payload.artifactDirectoryPath.trim()) {
		return join(payload.artifactDirectoryPath.trim(), "scratch", ".omp-memory-lanes-hook.json");
	}
	const conv = String(payload.conversationId ?? "default").replace(/[^a-zA-Z0-9._-]+/g, "_");
	return join(tmpdir(), `omp-memory-lanes-agy-${conv}.json`);
}

async function readHookState(path) {
	try {
		const parsed = JSON.parse(await readFile(path, "utf8"));
		if (parsed && typeof parsed === "object") {
			return {
				turnsSinceNudge: Number.isFinite(parsed.turnsSinceNudge) ? parsed.turnsSinceNudge : 0,
				lastTranscriptSize: Number.isFinite(parsed.lastTranscriptSize) ? parsed.lastTranscriptSize : 0,
			};
		}
	} catch {
		// No state yet.
	}
	return { turnsSinceNudge: 0, lastTranscriptSize: 0 };
}

async function writeHookState(path, state) {
	try {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, `${JSON.stringify(state)}\n`, "utf8");
	} catch {
		// Fail open if scratch dir is not writable.
	}
}

async function checkRecentMemoryToolUse(transcriptPath, lastSize) {
	if (typeof transcriptPath !== "string" || !transcriptPath.trim()) {
		return { usedMemory: false, nextSize: lastSize };
	}
	try {
		const info = await stat(transcriptPath);
		const size = info.size;
		const start = size >= lastSize ? Math.max(lastSize, size - TRANSCRIPT_TAIL_BYTES) : Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
		const length = size - start;
		if (length <= 0) return { usedMemory: false, nextSize: size };
		const fh = await open(transcriptPath, "r");
		try {
			const buf = Buffer.alloc(length);
			await fh.read(buf, 0, length, start);
			const text = buf.toString("utf8");
			return { usedMemory: MEMORY_TOOL_CALL_RE.test(text), nextSize: size };
		} finally {
			await fh.close();
		}
	} catch {
		return { usedMemory: false, nextSize: lastSize };
	}
}

async function handleStop(payload) {
	const allow = () => process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);

	// Never loop on a continuation, never interfere with errors/cancels or active background tasks.
	if (payload.continuationActive === true) return allow();
	if (payload.fullyIdle === false) return allow();
	if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") return allow();

	const statePath = stateFilePath(payload);
	const state = await readHookState(statePath);
	const { usedMemory, nextSize } = await checkRecentMemoryToolUse(payload.transcriptPath, state.lastTranscriptSize);
	state.lastTranscriptSize = nextSize;

	if (usedMemory) {
		state.turnsSinceNudge = 0;
		await writeHookState(statePath, state);
		return allow();
	}

	state.turnsSinceNudge += 1;
	const execNum = Number(payload.executionNum ?? 0);
	const userCue = USER_MEMORY_CUE_RE.test(String(payload.lastUserInput ?? ""));

	const cwd = resolveWorkspaceCwd(payload);
	const project = resolveProjectContext(cwd);
	let briefStatus = null;
	if (project && (await isRecognizableProject(project.root, project.isGit))) {
		const brief = await readBrief(project.briefPath);
		if (!brief?.body) {
			briefStatus = "missing";
		} else {
			const fp = await computeProjectFingerprint(project.root);
			briefStatus = brief.meta?.fingerprint && brief.meta.fingerprint !== fp ? "stale" : "fresh";
		}
	}

	const shouldNudge =
		execNum >= STOP_MIN_EXECUTIONS ||
		state.turnsSinceNudge >= STOP_TURN_INTERVAL ||
		userCue ||
		(execNum >= 3 && (briefStatus === "missing" || briefStatus === "stale"));

	if (!shouldNudge) {
		await writeHookState(statePath, state);
		return allow();
	}

	state.turnsSinceNudge = 0;
	await writeHookState(statePath, state);

	const cwdArg = project ? ` with cwd="${project.root}"` : "";
	const lines = [
		"[omp-memory-lanes auto-learn] Quick memory check before finishing:",
		`- If this turn revealed any NEW durable fact (user preference, correction, environment/tool fact, or non-obvious project decision/gotcha not derivable from code), save 1-2 dense entries (<= 200 chars, no secrets) via the \`memory\` MCP tool (target: user | memory | project${cwdArg}).`,
	];
	if (project) {
		if (briefStatus === "missing" || briefStatus === "stale") {
			lines.push(
				`- The shared project brief is currently ${briefStatus}: call \`memory_project_snapshot\` + \`memory_write_brief\`${cwdArg} to keep it up to date for both agy and omp.`,
			);
		} else {
			lines.push(
				`- Only if this turn made structural changes to the project's stack, layout, commands, or architecture, refresh the shared brief via \`memory_project_snapshot\` + \`memory_write_brief\`${cwdArg}.`,
			);
		}
	}
	lines.push("- If nothing genuinely durable needs saving, finish immediately without extra narration.");

	process.stdout.write(
		`${JSON.stringify({
			decision: "continue",
			reason: lines.join("\n"),
		})}\n`,
	);
}

async function main() {
	let payload = {};
	try {
		const raw = await readStdin();
		if (raw) payload = JSON.parse(raw);
	} catch {
		process.stdout.write("{}\n");
		return;
	}

	if (payload.hookEventName === "Stop") {
		await handleStop(payload);
		return;
	}
	await handleSessionStart(payload);
}

main().catch(() => {
	process.stdout.write("{}\n");
});
