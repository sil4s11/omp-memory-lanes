#!/usr/bin/env node
// Zero-dependency stdio MCP server exposing shared omp-memory-lanes tools
// (memory, memory_read, memory_project_snapshot, memory_write_brief)
// for Antigravity CLI (agy) and any other MCP-compatible client.

import {
	CAPS,
	BRIEF_CAP,
	resolveProjectContext,
	laneDefinitions,
	loadLanes,
	updateLane,
	readBrief,
	writeBrief,
	usageOf,
	countChars,
	computeProjectFingerprint,
	collectProjectSnapshot,
} from "./memory-lanes.js";

const SERVER_INFO = {
	name: "omp-memory-lanes",
	version: "1.1.0",
};

const SUPPORTED_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

const TOOLS = [
	{
		name: "memory",
		description:
			"Read-write shared curated memory lanes synced with omp (user: 1400 chars, memory: 2200, project: 2200). Actions: add, patch (old_text unique substring replaced by content), remove (old_text). Keep one dense fact per line (<= 200 chars), remove stale entries before adding, and never store secrets.",
		inputSchema: {
			type: "object",
			properties: {
				target: {
					type: "string",
					enum: ["user", "memory", "project"],
					description: "Memory lane target",
				},
				action: {
					type: "string",
					enum: ["add", "patch", "remove"],
					description: "Mutation action",
				},
				content: {
					type: "string",
					description: "New entry text for add, or replacement text for patch",
				},
				old_text: {
					type: "string",
					description: "Unique substring identifying the target entry for patch or remove",
				},
				cwd: {
					type: "string",
					description: "Workspace or repository path (required when target is project)",
				},
			},
			required: ["target", "action"],
		},
	},
	{
		name: "memory_read",
		description:
			"Read current curated memory lanes (user, memory, project) and centralized project brief status/content for a workspace path.",
		inputSchema: {
			type: "object",
			properties: {
				cwd: {
					type: "string",
					description: "Workspace or repository path (optional; needed to include project lane and brief)",
				},
				include_brief: {
					type: "boolean",
					description: "Include full BRIEF.md text (default true)",
				},
			},
		},
	},
	{
		name: "memory_project_snapshot",
		description:
			"Collect a bounded deterministic snapshot (depth-2 tree, manifests, README, entry points) and structural fingerprint for a project directory so you can author or refresh BRIEF.md with memory_write_brief.",
		inputSchema: {
			type: "object",
			properties: {
				cwd: {
					type: "string",
					description: "Workspace or repository path",
				},
			},
			required: ["cwd"],
		},
	},
	{
		name: "memory_write_brief",
		description:
			"Write or refresh the centralized project knowledge brief (~/.omp/agent/memories/projects/<slug>-<hash>/BRIEF.md, max 4500 chars) shared with omp. Automatically records the structural fingerprint and rejects secrets.",
		inputSchema: {
			type: "object",
			properties: {
				cwd: {
					type: "string",
					description: "Workspace or repository path",
				},
				body: {
					type: "string",
					description:
						"Concise Markdown brief (<= 4500 chars) with sections: Purpose and stack, Commands, Layout, Architecture, Conventions and invariants, Verification",
				},
			},
			required: ["cwd", "body"],
		},
	},
];

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
	send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

function textResult(text, isError = false) {
	return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function handleToolCall(name, args = {}) {
	const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : process.cwd();

	if (name === "memory") {
		const target = String(args.target ?? "").toLowerCase();
		const lane = laneDefinitions(cwd).find(candidate => candidate.target === target);
		if (!lane) {
			return textResult(`unknown target "${args.target}"; use user, memory, or project`, true);
		}
		if (!lane.path) {
			return textResult("project notes require a project cwd (not ~, /, or /tmp)", true);
		}
		try {
			const result = await updateLane(lane, args);
			if (result.note === "duplicate") {
				return textResult(`Already present in ${target} (${result.usage}/${lane.cap} chars).`);
			}
			const list = result.entries.map(entry => `- ${entry}`).join("\n");
			return textResult(`${target}: ${args.action} applied (${result.usage}/${lane.cap} chars) — ${lane.path}\n${list}`);
		} catch (error) {
			if (error?.code === "LANE_FULL") {
				const entries = error.entries.map(entry => `- ${entry}`).join("\n");
				return textResult(`${error.message}\nCurrent entries:\n${entries}`, true);
			}
			return textResult(String(error?.message ?? error), true);
		}
	}

	if (name === "memory_read") {
		const lanes = await loadLanes(cwd);
		const project = resolveProjectContext(cwd);
		const parts = lanes
			.filter(lane => lane.path)
			.map(lane => {
				const usage = usageOf(lane.entries);
				const body = lane.entries.length ? lane.entries.map(entry => `- ${entry}`).join("\n") : "(empty)";
				return `${lane.label} — ${lane.path} — ${usage}/${lane.cap} chars\n${body}`;
			});

		if (project) {
			const brief = await readBrief(project.briefPath);
			const fp = await computeProjectFingerprint(project.root);
			if (brief?.body) {
				const stale = Boolean(brief.meta?.fingerprint && brief.meta.fingerprint !== fp);
				const header = `PROJECT BRIEF — ${project.briefPath} — ${countChars(brief.body)}/${BRIEF_CAP} chars (${stale ? "stale" : "fresh"})`;
				parts.push(args.include_brief === false ? header : `${header}\n\n${brief.body}`);
			} else {
				parts.push(`PROJECT BRIEF — ${project.briefPath} — missing`);
			}
		}
		return textResult(parts.join("\n\n"));
	}

	if (name === "memory_project_snapshot") {
		const project = resolveProjectContext(cwd);
		if (!project) return textResult("cwd must be a project directory (not ~, /, or /tmp)", true);
		const [snapshot, fingerprint] = await Promise.all([
			collectProjectSnapshot(project.root),
			computeProjectFingerprint(project.root),
		]);
		return textResult(
			`root: ${project.root}\nbriefPath: ${project.briefPath}\nfingerprint: ${fingerprint}\n\n${snapshot}`,
		);
	}

	if (name === "memory_write_brief") {
		const project = resolveProjectContext(cwd);
		if (!project) return textResult("cwd must be a project directory (not ~, /, or /tmp)", true);
		try {
			const fingerprint = await computeProjectFingerprint(project.root);
			const written = await writeBrief(project.briefPath, {
				root: project.root,
				fingerprint,
				body: args.body,
			});
			return textResult(
				`Project brief written (${countChars(written.body)}/${BRIEF_CAP} chars, fingerprint=${fingerprint}) — ${project.briefPath}`,
			);
		} catch (error) {
			return textResult(String(error?.message ?? error), true);
		}
	}

	return textResult(`Unknown tool: ${name}`, true);
}

async function handleMessage(msg) {
	if (!msg || typeof msg !== "object") return;
	const { id, method, params } = msg;

	// Notifications have no id and expect no reply.
	if (id === undefined || id === null) return;

	try {
		if (method === "initialize") {
			const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
			const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : "2024-11-05";
			sendResult(id, {
				protocolVersion,
				capabilities: { tools: {} },
				serverInfo: SERVER_INFO,
			});
			return;
		}
		if (method === "ping") {
			sendResult(id, {});
			return;
		}
		if (method === "tools/list") {
			sendResult(id, { tools: TOOLS });
			return;
		}
		if (method === "tools/call") {
			const toolName = params?.name;
			const toolArgs = params?.arguments ?? {};
			const result = await handleToolCall(toolName, toolArgs);
			sendResult(id, result);
			return;
		}
		sendError(id, -32601, `Method not found: ${method}`);
	} catch (error) {
		sendError(id, -32603, String(error?.message ?? error));
	}
}

let buffer = "";
let queue = Promise.resolve();

process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
	buffer += chunk;
	for (;;) {
		const nl = buffer.indexOf("\n");
		if (nl === -1) break;
		const line = buffer.slice(0, nl).trim();
		buffer = buffer.slice(nl + 1);
		if (!line) continue;
		queue = queue.then(async () => {
			try {
				await handleMessage(JSON.parse(line));
			} catch (error) {
				sendError(null, -32700, `Parse error: ${error?.message ?? error}`);
			}
		});
	}
});

process.stdin.on("end", () => {
	void queue.finally(() => process.exit(0));
});
