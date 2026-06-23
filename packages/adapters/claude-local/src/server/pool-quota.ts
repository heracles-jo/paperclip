// Pool-aware quota observability primitives (CMP-432 / CMP-419 plan §2-§4).
//
// These are pure functions intentionally kept free of I/O so they can be unit
// tested in isolation and reused by the server aggregator that fetches per-pool
// Anthropic quota and renders the Providers tab tiles.

export type PoolKey = "poolA" | "poolB" | "unassigned" | "other";

const POOL_A_SUFFIX = "/pool-a/.claude";
const POOL_B_SUFFIX = "/pool-b/.claude";

export const AUTH_401_WINDOW_MS = 15 * 60 * 1000;
export const AUTH_401_THRESHOLD = 5;
export const BURST_WINDOW_MS = 15 * 60 * 1000;

/** Classify a single agent's `adapterConfig.claudeConfigDir` value.
 *
 * The contract (CMP-419 plan §2) is suffix-anchored on `/pool-a/.claude` and
 * `/pool-b/.claude` — anything matching falls into the named pool, empty /
 * missing values are `unassigned` (rendered during migration; must drop to 0
 * after CMP-418), and anything else is `other` (rendered with a yellow chip
 * so typos surface before they burn the wrong pool quota). */
export function classifyPool(claudeConfigDir: string | null | undefined): PoolKey {
  if (claudeConfigDir == null) return "unassigned";
  const trimmed = claudeConfigDir.trim();
  if (trimmed.length === 0) return "unassigned";
  const normalized = trimmed.replace(/\/+$/, "");
  if (normalized.endsWith(POOL_A_SUFFIX)) return "poolA";
  if (normalized.endsWith(POOL_B_SUFFIX)) return "poolB";
  return "other";
}

export interface PoolAgent {
  id: string;
  adapterConfig?: { claudeConfigDir?: string | null } | null;
}

export interface PoolPartition<A extends PoolAgent = PoolAgent> {
  poolA: A[];
  poolB: A[];
  unassigned: A[];
  other: A[];
}

/** Partition agents into pool buckets per the CMP-419 §2 contract. */
export function groupAgentsByPool<A extends PoolAgent>(agents: readonly A[]): PoolPartition<A> {
  const partition: PoolPartition<A> = { poolA: [], poolB: [], unassigned: [], other: [] };
  for (const agent of agents) {
    const dir = agent.adapterConfig?.claudeConfigDir;
    partition[classifyPool(dir)].push(agent);
  }
  return partition;
}

export interface BurstRun {
  /** epoch milliseconds */
  timestamp: number;
}

/** Count timestamped items inside the open-closed `(now - windowMs, now]` window.
 *
 * The lower edge is exclusive so an event exactly at the cutoff is dropped from
 * the window in the same tick it expires — required for the §4 boundary case at
 * exactly 15 min. The upper edge is inclusive so events stamped at `now` count
 * for the current tick. */
export function slidingBurstRate(
  runs: readonly BurstRun[],
  now: number,
  windowMs: number = BURST_WINDOW_MS,
): number {
  if (!Number.isFinite(windowMs) || windowMs <= 0) return 0;
  const cutoff = now - windowMs;
  let count = 0;
  for (const run of runs) {
    if (run.timestamp > cutoff && run.timestamp <= now) count++;
  }
  return count;
}

export interface Auth401Event {
  /** epoch milliseconds */
  timestamp: number;
}

export interface Auth401AlertOptions {
  windowMs?: number;
  threshold?: number;
  /** previous alert state — used to dedupe consecutive identical spikes so the
   *  banner does not thrash when the rolling window stays above threshold for
   *  multiple polls in a row. */
  previouslyActive?: boolean;
}

export interface Auth401AlertResult {
  /** the alert should be visible right now */
  active: boolean;
  /** the alert just transitioned from inactive to active — useful for paging /
   *  notification side-effects that should fire once per spike, not per poll. */
  fired: boolean;
  /** count of 401s observed inside the window */
  count: number;
  /** the window used, echoed back for diagnostics */
  windowMs: number;
  /** the threshold used, echoed back for diagnostics */
  threshold: number;
}

/** Decide whether the per-pool 401 spike chip should be lit.
 *
 * Threshold semantics (CMP-419 §3 tile 5): >5 events / 15 min sustained ⇒ alert.
 * `>` is strict — exactly 5 events does NOT fire. `fired` flips true only on
 * the inactive→active edge so callers can dedupe pages without losing the
 * "alert is currently active" signal. */
export function auth401SpikeAlert(
  events: readonly Auth401Event[],
  now: number,
  options: Auth401AlertOptions = {},
): Auth401AlertResult {
  const windowMs = options.windowMs ?? AUTH_401_WINDOW_MS;
  const threshold = options.threshold ?? AUTH_401_THRESHOLD;
  const prev = options.previouslyActive ?? false;

  const count = slidingBurstRate(events, now, windowMs);
  const active = count > threshold;
  return {
    active,
    fired: active && !prev,
    count,
    windowMs,
    threshold,
  };
}
