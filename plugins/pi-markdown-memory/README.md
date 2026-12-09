# @abarisain/pi-markdown-memory

No bullshit memory store. Folders & Markdown, global & project stores, that's it.

One file per memory, one line per file in a `MEMORY.md` index. Only the index goes
into the prompt, so the store has no size limit — the agent reads a body when a line
looks relevant.

```
~/.pi/agent/memory/
├── MEMORY.md                     # the index, loaded every turn
├── user-prefers-tabs.md
├── grafana-dashboards.md
└── projects/
    └── -home-you-code-app-3f2a1b9c/
        ├── MEMORY.md             # loaded only while working in that repo
        └── migration-plan.md
```

## Two layers

**Global** is what stays true wherever the agent works: who you are, this machine,
standing preferences. **Project** is keyed to the repository root, so subdirectory
sessions and worktrees share one store, and it is only in the prompt while the agent
is in that repo.

Saving defaults to project inside a repository and global outside one; the agent can
say which explicitly.

## The index, and why the store never fills up

`MEMORY.md` is one line per memory: name, then a hook of at most 140 characters. The
body stays on disk until something reads it.

The prompt has a budget (25 KB for both layers together); the store does not. When
there are more memories than the budget shows, they are ranked and tiered:

- **with their hook** — the ones read most (reads fade with a 30-day half-life), the
  ones written or revised in the last month, and what the user said about themselves
  or corrected (`user` and `feedback` types);
- **by name only** — the next ones, as one comma-separated line (5 KB);
- **not listed** — the least used. `search` still finds them.

Each layer takes what it needs, and when both need more than half the budget each gets
half, so a large global store cannot push a project's memories out. A save is never
refused for being one too many, and nothing has to be merged or deleted to make room.

The block is built once per session and again after a compaction (or after six
hours), not on every request: another agent's save would otherwise change every
running session's system prompt and cost each of them its prompt cache.

Reads are counted in `reads.jsonl` at the store root, one line per read.

## Tool

`memory` — `save`, `read`, `search`, `delete`, `list`, `check`, `reindex`.

`save` takes a `name`, a `description` (the index line), the `content`, an optional
`type` (`user` / `feedback` / `project` / `reference`) and an optional `scope`.
Frontmatter is written for you.

`search` takes a `query` and matches its words against every name, hook and body in
both layers, listed or not.

`check` reports index lines with no file and files with no index line. `reindex`
rebuilds an index from the files' own frontmatter. Both exist because an index that
drifts from its files is a store that has silently lost memories: reads fail one at a
time while the index still looks healthy.

## Several agents, one store

Index updates take a lock directory, so two agents saving at once do not lose a line.

Run `git init` in the store root and every save and delete becomes a commit: that is
the undo for anything an agent overwrote or removed. Add `reads.jsonl` to its
`.gitignore`.

## Install

```bash
pi install npm:@abarisain/pi-markdown-memory
```

Restart pi afterwards.

| Variable | Effect |
|---|---|
| `PI_MEMORY_DIR` | Move the store root (absolute or `~/…`). Default `$PI_CODING_AGENT_DIR/memory` |
| `PI_MEMORY_DISABLED` | `1` to load and write nothing |

## Credit

The index format, the overflow rule and the tool shape come from the memory extension
in [pi-code](https://github.com/ilovepixelart/pi-code) (MIT), which is worth using
whole if you want the rest of the Claude Code experience in pi. This packages that
idea standalone and adds the second layer, the frontmatter contract and the index
repair.
