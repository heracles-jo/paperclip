// Per-pool Anthropic quota aggregator (CMP-432 / CMP-419 plan §2-§4).
//
// The aggregator is intentionally dependency-injected so the route can supply
// real DB / quota / telemetry lookups in production, the integration test can
// inject mocks per §5.5 of the plan, and the QA synthetic feature flag
// (PAPERCLIP_POOL_QUOTA_SYNTHETIC) can substitute deterministic fixtures
// without burning real Anthropic credits.

import {
  auth401SpikeAlert,
  classifyPool,
  groupAgentsByPool,
  slidingBurstRate,
  type Auth401AlertResult,
  type Auth401Event,
  type BurstRun,
  type PoolAgent,
  type PoolKey,
} from "@paperclipai/adapter-claude-local/server";

export const POOL_UTILIZATION_ALERT_THRESHOLD = 0.8;

export interface PoolQuotaSnapshot {
  /** five_hour.utilization (0-1) when available, else null. */
  utilization: number | null;
  /** extra_usage.monthly_limit when surfaced by the upstream usage api (cents), else null. */
  monthlyLimit: number | null;
  /** five_hour.resets_at when available, else null. */
  resetsAt: string | null;
  /** raw response source — exposed for QA diagnostics, never a credential. */
  source: "anthropic-oauth" | "synthetic" | "unknown";
}

export interface PoolTileSummary {
  /** agents currently classified into this pool */
  agentCount: number;
  /** the upstream usage snapshot or `null` if the pool has no token / fetch failed */
  quota: PoolQuotaSnapshot | null;
  /** human-readable error string when the pool token could not be resolved or
   *  the upstream fetch failed — null when ok */
  error: string | null;
  /** sliding 15-minute heartbeat-run rate (count, not RPM) */
  burstRate: number;
  /** 401 spike alert decision per pool */
  auth401: Auth401AlertResult;
}

export interface PoolAlertEntry {
  pool: "poolA" | "poolB";
  utilization: number;
}

export interface PoolAlertState {
  /** any pool exceeds the 80% threshold */
  active: boolean;
  /** edges that just crossed threshold this tick — fired once per cross */
  fired: PoolAlertEntry[];
  /** all pools currently >= 0.80, regardless of edge */
  pools: PoolAlertEntry[];
  /** thresh echoed for diagnostics + UI subtitle */
  threshold: number;
}

export interface PoolQuotaReport {
  poolA: PoolTileSummary;
  poolB: PoolTileSummary;
  unassigned: number;
  other: number;
  /** banner state above the panel group */
  alert: PoolAlertState;
  /** ISO timestamp of the tick this snapshot was built at */
  generatedAt: string;
}

export interface PoolQuotaAggregatorDeps {
  /** list claude_local agents in a company; we only need id + adapterConfig */
  listClaudeLocalAgents: (companyId: string) => Promise<readonly PoolAgent[]>;
  /** resolve a usable Anthropic token for a pool given one of its agents.
   *  returns null when no token can be resolved (no agent / migration in flight). */
  resolveTokenForPool: (
    pool: "poolA" | "poolB",
    agents: readonly PoolAgent[],
  ) => Promise<string | null>;
  /** fetch the upstream Anthropic oauth/usage snapshot for a given token. */
  fetchPoolQuota: (token: string) => Promise<PoolQuotaSnapshot>;
  /** heartbeat-run timestamps for a pool inside the 15-min window. */
  fetchPoolBurstRuns: (
    pool: "poolA" | "poolB",
    companyId: string,
    now: number,
  ) => Promise<readonly BurstRun[]>;
  /** /api/oauth/usage 401 events for a pool inside the 15-min window. */
  fetchPool401Events: (
    pool: "poolA" | "poolB",
    companyId: string,
    now: number,
  ) => Promise<readonly Auth401Event[]>;
  /** previous tick's alert state used so we can emit `fired` only on inactive→active edges. */
  loadAlertState: (companyId: string) => Promise<Readonly<Record<string, boolean>>>;
  /** persist the new alert state so next tick can detect transitions. */
  saveAlertState: (
    companyId: string,
    state: Readonly<Record<string, boolean>>,
  ) => Promise<void>;
  /** stable clock for the aggregator — injectable so tests can pin `now`. */
  now: () => number;
}

/** Decide whether a synthetic fixture should be returned in place of real quota.
 *  Feature-flag gated so QA §5.3/§5.4 cannot accidentally run in prod. */
export function isPoolQuotaSyntheticEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const flag = env.PAPERCLIP_POOL_QUOTA_SYNTHETIC;
  return typeof flag === "string" && flag.trim().length > 0 && flag.trim() !== "0";
}

/** Build the synthetic fixture used by QA §5.3 (80% alert) and §5.4 (401 spike). */
export function buildSyntheticPoolQuotaReport(
  env: Readonly<Record<string, string | undefined>> = process.env,
  nowMs: number = Date.now(),
): PoolQuotaReport {
  const scenario = (env.PAPERCLIP_POOL_QUOTA_SYNTHETIC ?? "").trim();
  const generatedAt = new Date(nowMs).toISOString();
  // §5.3 scenario: Pool-A pinned at 81%, Pool-B healthy
  if (scenario === "80-alert" || scenario === "1") {
    return {
      poolA: {
        agentCount: 8,
        quota: { utilization: 0.81, monthlyLimit: null, resetsAt: null, source: "synthetic" },
        error: null,
        burstRate: 4,
        auth401: { active: false, fired: false, count: 0, windowMs: 900_000, threshold: 5 },
      },
      poolB: {
        agentCount: 13,
        quota: { utilization: 0.42, monthlyLimit: null, resetsAt: null, source: "synthetic" },
        error: null,
        burstRate: 9,
        auth401: { active: false, fired: false, count: 0, windowMs: 900_000, threshold: 5 },
      },
      unassigned: 0,
      other: 0,
      alert: {
        active: true,
        fired: [{ pool: "poolA", utilization: 0.81 }],
        pools: [{ pool: "poolA", utilization: 0.81 }],
        threshold: POOL_UTILIZATION_ALERT_THRESHOLD,
      },
      generatedAt,
    };
  }
  // §5.4 scenario: Pool-B with sustained 401 spike (7 events / 15min)
  if (scenario === "401-spike") {
    return {
      poolA: {
        agentCount: 8,
        quota: { utilization: 0.3, monthlyLimit: null, resetsAt: null, source: "synthetic" },
        error: null,
        burstRate: 2,
        auth401: { active: false, fired: false, count: 0, windowMs: 900_000, threshold: 5 },
      },
      poolB: {
        agentCount: 13,
        quota: { utilization: 0.55, monthlyLimit: null, resetsAt: null, source: "synthetic" },
        error: null,
        burstRate: 11,
        auth401: { active: true, fired: true, count: 7, windowMs: 900_000, threshold: 5 },
      },
      unassigned: 0,
      other: 0,
      alert: {
        active: false,
        fired: [],
        pools: [],
        threshold: POOL_UTILIZATION_ALERT_THRESHOLD,
      },
      generatedAt,
    };
  }
  // Default synthetic: healthy
  return {
    poolA: {
      agentCount: 8,
      quota: { utilization: 0.25, monthlyLimit: null, resetsAt: null, source: "synthetic" },
      error: null,
      burstRate: 3,
      auth401: { active: false, fired: false, count: 0, windowMs: 900_000, threshold: 5 },
    },
    poolB: {
      agentCount: 13,
      quota: { utilization: 0.4, monthlyLimit: null, resetsAt: null, source: "synthetic" },
      error: null,
      burstRate: 7,
      auth401: { active: false, fired: false, count: 0, windowMs: 900_000, threshold: 5 },
    },
    unassigned: 0,
    other: 0,
    alert: { active: false, fired: [], pools: [], threshold: POOL_UTILIZATION_ALERT_THRESHOLD },
    generatedAt,
  };
}

interface BuildTileInputs {
  pool: "poolA" | "poolB";
  agents: readonly PoolAgent[];
  deps: PoolQuotaAggregatorDeps;
  companyId: string;
  nowMs: number;
  previouslyActive: boolean;
}

async function buildPoolTile({
  pool,
  agents,
  deps,
  companyId,
  nowMs,
  previouslyActive,
}: BuildTileInputs): Promise<PoolTileSummary> {
  const [runs, events] = await Promise.all([
    deps.fetchPoolBurstRuns(pool, companyId, nowMs),
    deps.fetchPool401Events(pool, companyId, nowMs),
  ]);
  const burstRate = slidingBurstRate(runs, nowMs);
  const auth401 = auth401SpikeAlert(events, nowMs, { previouslyActive });

  if (agents.length === 0) {
    return {
      agentCount: 0,
      quota: null,
      error: null,
      burstRate,
      auth401,
    };
  }

  let token: string | null = null;
  try {
    token = await deps.resolveTokenForPool(pool, agents);
  } catch (err: unknown) {
    return {
      agentCount: agents.length,
      quota: null,
      error: errorMessage(err),
      burstRate,
      auth401,
    };
  }

  if (!token) {
    return {
      agentCount: agents.length,
      quota: null,
      error: `No usable Claude token resolved for ${pool}`,
      burstRate,
      auth401,
    };
  }

  try {
    const quota = await deps.fetchPoolQuota(token);
    return { agentCount: agents.length, quota, error: null, burstRate, auth401 };
  } catch (err: unknown) {
    return {
      agentCount: agents.length,
      quota: null,
      error: errorMessage(err),
      burstRate,
      auth401,
    };
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Aggregate per-pool quota for a single company tick. */
export async function buildPoolQuotaReport(
  companyId: string,
  deps: PoolQuotaAggregatorDeps,
): Promise<PoolQuotaReport> {
  const nowMs = deps.now();
  const generatedAt = new Date(nowMs).toISOString();
  const agents = await deps.listClaudeLocalAgents(companyId);
  const partition = groupAgentsByPool(agents);

  const prevAlertState = await deps.loadAlertState(companyId);

  const [poolA, poolB] = await Promise.all([
    buildPoolTile({
      pool: "poolA",
      agents: partition.poolA,
      deps,
      companyId,
      nowMs,
      previouslyActive: prevAlertState["poolA"] ?? false,
    }),
    buildPoolTile({
      pool: "poolB",
      agents: partition.poolB,
      deps,
      companyId,
      nowMs,
      previouslyActive: prevAlertState["poolB"] ?? false,
    }),
  ]);

  const alert = buildAlertState(poolA, poolB, prevAlertState);

  await deps.saveAlertState(companyId, {
    poolA: poolA.quota?.utilization != null && poolA.quota.utilization >= POOL_UTILIZATION_ALERT_THRESHOLD,
    poolB: poolB.quota?.utilization != null && poolB.quota.utilization >= POOL_UTILIZATION_ALERT_THRESHOLD,
  });

  return {
    poolA,
    poolB,
    unassigned: partition.unassigned.length,
    other: partition.other.length,
    alert,
    generatedAt,
  };
}

function buildAlertState(
  poolA: PoolTileSummary,
  poolB: PoolTileSummary,
  prev: Readonly<Record<string, boolean>>,
): PoolAlertState {
  const pools: PoolAlertEntry[] = [];
  const fired: PoolAlertEntry[] = [];
  for (const [key, summary] of [
    ["poolA", poolA] as const,
    ["poolB", poolB] as const,
  ]) {
    const utilization = summary.quota?.utilization;
    if (utilization == null) continue;
    if (utilization < POOL_UTILIZATION_ALERT_THRESHOLD) continue;
    pools.push({ pool: key, utilization });
    if (!(prev[key] ?? false)) {
      fired.push({ pool: key, utilization });
    }
  }
  return {
    active: pools.length > 0,
    pools,
    fired,
    threshold: POOL_UTILIZATION_ALERT_THRESHOLD,
  };
}

/** Re-export the pure classifier so route/UI can build typed fixtures. */
export { classifyPool };
export type { PoolAgent, PoolKey };
