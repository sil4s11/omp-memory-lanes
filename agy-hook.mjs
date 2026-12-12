#!/usr/bin/env node
// Antigravity CLI (agy) SessionStart hook for omp-memory-lanes.
// Reads the shared centralized memory lanes & project brief from ~/.omp/agent/
// and injects them once at session startup via the documented injectSteps contract.

import {
	resolveProjectContext,
	loadLanes,
	readBrief,
	computeProjectFingerprint,
	buildInjection,
} from "./memory-lanes.js";

async function readStdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8").trim();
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

	const cwd =
		(typeof payload.cwd === "string" && payload.cwd.trim()) ||
		(Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === "string" && payload.workspacePaths[0]) ||
		process.cwd();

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

	const output = {
		injectSteps: [
			{
				systemMessage: {
					systemMessage: content,
				},
			},
		],
	};
	process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch(() => {
	process.stdout.write("{}\n");
});
