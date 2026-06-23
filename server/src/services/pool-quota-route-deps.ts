// Production-side dependency wiring for the per-pool quota aggregator.
// Kept separate from the pure aggregator so the aggregator stays unit-testable
// without dragging in db/adapter wiring.

import {
  classifyPool,
  fetchClaudeQuota,
  readClaudeToken,
  type PoolAgent,
} from "@paperclipai/adapter-claude-local/server";
import type { Db } from "@paperclipai/db";
import type {
  PoolQuotaAggregatorDeps,
  PoolQuotaSnapshot,
} from "./pool-quota-aggregator.js";
import type { agentService } from "./agents.js";
import type { Auth401Event, BurstRun } from "@paperclipai/adapter-claude-local/server";

// In-memory previous-tick alert state. The aggregator runs at request time
// (Costs page fetch), and the panel is observed on the order of seconds-to-
// minutes, so an in-process map is sufficient for the fire-on-cross semantics
// the §3 banner requires. Replace with a durable store only if we later add
// page-side notifications that must persist across server restarts.
const previousAlertStateByCompany = new Map<string, Record<string, boolean>>();

export function _resetPoolAlertStateForTests(): void {
  previousAlertStateByCompany.clear();
}

interface BuildPoolQuotaDepsInput {
  db: Db;
  agents: ReturnType<typeof agentService>;
  /** override fetchClaudeQuota in tests so we don't burn real Anthropic credits */
  fetchQuotaOverride?: (token: string) => Promise<PoolQuotaSnapshot>;
  /** override token resolver in tests / synthetic mode */
  tokenResolverOverride?: (
    pool: "poolA" | "poolB",
    agents: readonly PoolAgent[],
  ) => Promise<string | null>;
}

function snapshotFromClaudeQuotaResponse(): (token: string) => Promise<PoolQuotaSnapshot> {
  return async (token: string) => {
    const windows = await fetchClaudeQuota(token);
    const fiveHour = windows.find((w) => w.label === "Current session");
    const sevenDay = windows.find((w) => w.label === "Current week (all models)");
    const extra = windows.find((w) => w.label === "Extra usage");
    // Prefer five_hour utilization for the 80% alert (matches the live session
    // window the operators react to). Fall back to seven_day for visibility
    // when five_hour is missing — e.g. on accounts without a session window.
    const utilizationPercent = fiveHour?.usedPercent ?? sevenDay?.usedPercent ?? null;
    const utilization = utilizationPercent == null ? null : utilizationPercent / 100;
    return {
      utilization,
      monthlyLimit: typeof extra?.usedPercent === "number" ? extra.usedPercent : null,
      resetsAt: fiveHour?.resetsAt ?? sevenDay?.resetsAt ?? null,
      source: "anthropic-oauth",
    };
  };
}

/** Build the production deps bundle for `buildPoolQuotaReport`. */
export function buildPoolQuotaDeps(input: BuildPoolQuotaDepsInput): PoolQuotaAggregatorDeps {
  const { db: _db, agents, fetchQuotaOverride, tokenResolverOverride } = input;
  const fetchPoolQuota = fetchQuotaOverride ?? snapshotFromClaudeQuotaResponse();
  const resolveTokenForPool =
    tokenResolverOverride ??
    (async (_pool, _agents) => {
      // The first impl reuses the host's globally-configured Claude token
      // (CLAUDE_CONFIG_DIR / ~/.claude). CMP-417 wires per-agent
      // claudeConfigDir but the per-pool token-from-fs lookup is added in a
      // follow-up so we don't ship half-correct credential plumbing. The
      // synthetic feature flag covers QA's needs in the meantime.
      return readClaudeToken();
    });

  return {
    listClaudeLocalAgents: async (companyId: string) => {
      const rows = await agents.list(companyId);
      // Only consider claude_local agents — other adapters do not contribute
      // to the Anthropic per-pool quota.
      const claudeLocal = rows.filter((row) => row.adapterType === "claude_local");
      return claudeLocal.map((row): PoolAgent => {
        const adapterConfig =
          typeof row.adapterConfig === "object" && row.adapterConfig !== null
            ? (row.adapterConfig as Record<string, unknown>)
            : null;
        const rawConfigDir = adapterConfig?.["claudeConfigDir"];
        return {
          id: row.id,
          adapterConfig: {
            claudeConfigDir:
              typeof rawConfigDir === "string" && rawConfigDir.trim().length > 0
                ? rawConfigDir
                : null,
          },
        };
      });
    },
    resolveTokenForPool,
    fetchPoolQuota,
    // Burst-run + 401 telemetry sources are wired up by a follow-up child issue
    // — for now we surface zero counts so the tile renders the safe-default
    // copy ("no activity in window"). Synthetic feature flag drives the
    // §5.3/§5.4 QA scenarios.
    fetchPoolBurstRuns: async (): Promise<readonly BurstRun[]> => [],
    fetchPool401Events: async (): Promise<readonly Auth401Event[]> => [],
    loadAlertState: async (companyId: string) => {
      return { ...(previousAlertStateByCompany.get(companyId) ?? {}) };
    },
    saveAlertState: async (companyId: string, state) => {
      previousAlertStateByCompany.set(companyId, { ...state });
    },
    now: () => Date.now(),
  };
}

// Re-export classify so the route can produce typed fixtures.
export { classifyPool };
