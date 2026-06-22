# @paperclipai/adapter-claude-local

Paperclip adapter for spawning local `claude` (Claude Code) processes.

## `adapterConfig.claudeConfigDir` — per-agent Claude.ai login pool

For deployments that run multiple Paperclip agents against multiple Claude.ai
logins (to spread "extra usage" quota across pools, see CMP-409), each
`claude_local` agent can be pinned to a specific Claude config directory:

```jsonc
{
  "adapterType": "claude_local",
  "adapterConfig": {
    "claudeConfigDir": "/var/lib/paperclip/claude-pools/pool-a/.claude"
  }
}
```

When set, the adapter injects `CLAUDE_CONFIG_DIR=<value>` into the env of the
spawned `claude` child process. Other inherited env vars are preserved.

### Pool-A / Pool-B convention

The recommended on-disk layout for a 2-login fleet is:

```
/var/lib/paperclip/claude-pools/pool-a/.claude/   # Claude.ai login A
/var/lib/paperclip/claude-pools/pool-b/.claude/   # Claude.ai login B
```

Each `.claude` directory holds an independent Claude Code login state. Assign
each agent to exactly one pool via `adapterConfig.claudeConfigDir`. Agents
sharing a pool will burn quota out of the same Claude.ai account.

### Validation (fail-fast)

`claudeConfigDir` is validated in two places:

1. **Agent PATCH** — the server rejects the field unless it is an absolute path.
2. **Spawn time** — the adapter rechecks the path exists, is readable, and is
   a directory. On failure the run aborts with a structured error of the form
   `ADAPTER_CONFIG_INVALID: claudeConfigDir <reason> at <path>` (variants:
   `not found`, `unreadable`, `not a directory`, `must be an absolute path`).

Silent fall-through to the host default `CLAUDE_CONFIG_DIR` is explicitly
rejected — a typo or missing pool directory must surface immediately rather
than quietly burning the wrong pool's quota.

### Programmatic helpers

The server entry point exports the validator and override applicator for
preflight checks:

```ts
import {
  AdapterConfigInvalidError,
  applyClaudeConfigDirOverride,
  assertClaudeConfigDirValid,
} from "@paperclipai/adapter-claude-local/server";
```

## Other adapter config fields

See the `agentConfigurationDoc` constant exported from the adapter for the full
list of supported `adapterConfig` fields.
