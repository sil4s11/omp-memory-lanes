# omp-memory-lanes

Hermes-style persistent memory for **[omp (Oh My Pi)](https://github.com/can1357/oh-my-pi)**: curated, bounded memory lanes plus an automatically generated and refreshed project knowledge brief—so new sessions start already knowing your preferences, environment, and repository without re-exploring the codebase every time.

## What it does

- **3 curated memory lanes** (always visible, strictly size-bounded):
  - `user` (`1400` chars) — user profile, language, preferences, communication style (`~/.omp/agent/USER.md`).
  - `memory` (`2200` chars) — cross-project machine, tooling, and workflow facts (`~/.omp/agent/MEMORY.md`).
  - `project` (`2200` chars) — durable repo decisions, gotchas, and corrections (`~/.omp/agent/memories/projects/<slug>-<hash>/MEMORY.md`).
- **Auto-generated & self-refreshing project brief (`BRIEF.md`, `4500` chars)**:
  - On your first turn in a recognizable project without a brief, it builds a bounded local snapshot (depth-2 tree, README/manifests/configs, and up to 2 entry points) and generates a concise brief via an ephemeral turn (`ctx.runEphemeralTurn`).
  - Tracks a lightweight structural fingerprint (directory layout + manifest mtimes/sizes). If the project structure changes, it injects the existing brief with zero startup delay and refreshes it silently in the background.
- **Centralized storage (clean repos, works outside Git)**:
  - Stores `BRIEF.md` and `MEMORY.md` under `~/.omp/agent/memories/projects/<slug>-<hash>/` instead of inside the repo.
  - Never dirties `git status` and **never creates `<repo>/.omp/AGENTS.md`** (which in `omp` shadows a repository's own `AGENTS.md` / `CLAUDE.md`).
  - Works in both Git repositories and non-Git project folders (skips `~`, `/`, `/tmp`, and `/var/tmp`).
  - If a repository already has a legacy `<repo>/.omp/MEMORY.md`, it is read automatically as a read-only fallback and migrated on write.
- **Frozen system-prompt snapshot (prompt-cache friendly & compaction-proof)**:
  - Injects `<project-brief>` and `<memory-notes>` into `systemPrompt` once per session via `before_agent_start`.
  - Stays byte-identical across turns (preserves prompt cache), survives context compaction, and cleans up on `session_clear`, `session_switch`, `session_branch`, and `session_shutdown`.
  - Automatically isolates subagents (`ctx.agent?.kind === "sub"`) so they don't inherit or pollute memory lanes.
- **Hermes-style automatic learning**:
  - Runs a silent background extraction turn on `agent_end` when a task involved ≥4 tool calls, every 5 turns, or when you express a preference/correction (e.g. `"remember..."`, `"always..."`, `"recuerda..."`, `"prefiero..."`) without the model already calling `memory`.
  - Runs a synchronous **pre-compaction flush** (`session_before_compact`) before long sessions are summarized, so durable learnings aren't lost.
- **Safety & concurrency guardrails**:
  - Rejects entries that look like secrets/credentials (`sk-...`, `ghp_...`, `Bearer ...`, private keys, `api_key=...`), invisible Unicode control characters, or prompt-injection/wrapper tags.
  - Uses atomic writes (`tmp` + `rename`) with stale-safe directory locks.

## Installation

### Option 1: Install as an `omp` plugin (recommended)

```bash
omp plugin install https://github.com/sil4s11/omp-memory-lanes
```

Upgrade later with:

```bash
omp plugin upgrade omp-memory-lanes
```

### Option 2: Manual install (single file)

Copy `memory-lanes.js` directly into your `omp` extensions directory:

```bash
mkdir -p ~/.omp/agent/extensions
curl -fsSL https://raw.githubusercontent.com/sil4s11/omp-memory-lanes/main/memory-lanes.js \
  -o ~/.omp/agent/extensions/memory-lanes.js
```

Start a new `omp` session and it works out of the box—no `AGENTS.md` edits required.

## Commands

| Command | Description |
| --- | --- |
| `/notes` | Show usage, character caps, file paths for all 3 lanes, and project brief status (`fresh` / `stale` / `missing`). |
| `/notes show` | Same as `/notes`, plus lists all current entries in each lane. |
| `/memory-init` | Immediately generate or refresh the centralized `BRIEF.md` from a fast bounded project snapshot. |
| `/memory-init deep` | Ask the active agent to inspect the repository with tools and write a deeper `BRIEF.md`. |
| `/memory-learn` | Trigger an immediate learning extraction pass on the current session. |

## Tool: `memory`

The extension registers a `memory` tool the model can call directly (for example when you say *"Remember that we use pnpm"* or *"Recuerda que..."*):

```json
{
  "target": "user | memory | project",
  "action": "add | patch | remove",
  "content": "One concise durable fact (<= 200 chars)",
  "old_text": "Unique substring to match for patch/remove"
}
```

If a lane reaches its character cap, the tool refuses the write with `LANE_FULL` and returns the current entries so the model can consolidate or prune stale items first.

## Storage layout

```text
~/.omp/agent/
├── USER.md                              # user lane (1400 chars)
├── MEMORY.md                            # global memory lane (2200 chars)
└── memories/
    └── projects/
        └── <repo-slug>-<hash>/
            ├── BRIEF.md                 # auto-maintained project brief (4500 chars)
            └── MEMORY.md                # project lane (2200 chars)
```

## Optional: pairing with `mnemopi`

`omp-memory-lanes` complements `omp`'s built-in `mnemopi` backend: lanes + brief give you curated, always-visible context every session, while `mnemopi` handles deep semantic/episodic recall.

Recommended snippet for `~/.omp/agent/config.yml`:

```yaml
memory:
  backend: mnemopi
mnemopi:
  scoping: per-project-tagged
  embeddingVariant: multilingual # use "en" if you work strictly in English
  recallRelevance: auto
  injectionTokenLimit: 2000
  polyphonicRecall: true
  proactiveLinking: true
  enhancedRecall: true
```

## Sharing memory with Antigravity CLI (`agy`) or other MCP clients

Because all memory lanes and project briefs are plain Markdown files with lock-safe atomic writes under `~/.omp/agent/`, this package also ships:

- `agy-hook.mjs` — an Antigravity `SessionStart` + `Stop` hook that injects `<project-brief>` and `<memory-notes>` at startup and automatically nudges memory consolidation after substantial work, every 5 turns, or on user cues (loop-safe via `continuationActive`).
- `mcp-server.mjs` — a zero-dependency stdio MCP server exposing `memory`, `memory_read`, `memory_project_snapshot`, and `memory_write_brief`.

Once installed in `omp` (`~/.omp/plugins/node_modules/omp-memory-lanes/`), configure `~/.gemini/config/hooks.json`:

```json
{
  "omp-memory-lanes": {
    "SessionStart": [
      {
        "type": "command",
        "command": "node ~/.omp/plugins/node_modules/omp-memory-lanes/agy-hook.mjs",
        "timeout": 10
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "node ~/.omp/plugins/node_modules/omp-memory-lanes/agy-hook.mjs",
        "timeout": 10
      }
    ]
  }
}
```

And `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "omp-memory-lanes": {
      "command": "node",
      "args": ["/path/to/home/.omp/plugins/node_modules/omp-memory-lanes/mcp-server.mjs"]
    }
  }
}
```

Both `omp` and `agy` will read and write the exact same memory files with lock protection and identical secret/injection guardrails.

## Requirements & testing

- `omp` v19.5+ (uses `before_agent_start` system-prompt injection, `agent_end`, `session_before_compact`, and `ctx.runEphemeralTurn`).
- Zero external npm dependencies (Node.js built-ins only).

Run the test suite locally:

```bash
npm test
```

## License

MIT
