import { describe, expect, it, vi } from "vitest";

import {
  buildPoolQuotaReport,
  buildSyntheticPoolQuotaReport,
  isPoolQuotaSyntheticEnabled,
  POOL_UTILIZATION_ALERT_THRESHOLD,
  type PoolQuotaAggregatorDeps,
  type PoolQuotaSnapshot,
} from "../services/pool-quota-aggregator.js";
import type { PoolAgent } from "@paperclipai/adapter-claude-local/server";

const COMPANY_ID = "company-test";
const FROZEN_NOW = 1_700_000_000_000;

function agent(id: string, dir: string | null): PoolAgent {
  return { id, adapterConfig: { claudeConfigDir: dir } };
}

function buildDeps(
  overrides: Partial<PoolQuotaAggregatorDeps> = {},
): PoolQuotaAggregatorDeps {
  const noopState: Record<string, boolean> = {};
  return {
    listClaudeLocalAgents: async () => [],
    resolveTokenForPool: async (_pool, agents) => (agents.length > 0 ? `token-${agents[0]!.id}` : null),
    fetchPoolQuota: async () => ({
      utilization: 0.1,
      monthlyLimit: null,
      resetsAt: null,
      source: "anthropic-oauth",
    }),
    fetchPoolBurstRuns: async () => [],
    fetchPool401Events: async () => [],
    loadAlertState: async () => ({ ...noopState }),
    saveAlertState: async (_id, state) => {
      Object.assign(noopState, state);
    },
    now: () => FROZEN_NOW,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Plan §5.5: mock fetchClaudeQuota returns {utilization: 0.81} → alert payload
// includes pool + value.
// ---------------------------------------------------------------------------

describe("buildPoolQuotaReport — 80% alert", () => {
  it("emits a Pool-A alert payload including pool + utilization when upstream returns 0.81", async () => {
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [
        agent("a1", "/var/lib/paperclip/claude-pools/pool-a/.claude"),
        agent("b1", "/var/lib/paperclip/claude-pools/pool-b/.claude"),
      ],
      fetchPoolQuota: vi.fn(async (token: string): Promise<PoolQuotaSnapshot> => {
        if (token === "token-a1") {
          return { utilization: 0.81, monthlyLimit: null, resetsAt: null, source: "anthropic-oauth" };
        }
        return { utilization: 0.2, monthlyLimit: null, resetsAt: null, source: "anthropic-oauth" };
      }),
    });

    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(report.poolA.quota?.utilization).toBe(0.81);
    expect(report.alert.active).toBe(true);
    expect(report.alert.pools).toEqual([{ pool: "poolA", utilization: 0.81 }]);
    expect(report.alert.fired).toEqual([{ pool: "poolA", utilization: 0.81 }]);
    expect(report.alert.threshold).toBe(POOL_UTILIZATION_ALERT_THRESHOLD);
  });

  it("does not fire on the active→active transition (no thrash)", async () => {
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [agent("a1", "/x/pool-a/.claude")],
      fetchPoolQuota: async () => ({ utilization: 0.85, monthlyLimit: null, resetsAt: null, source: "anthropic-oauth" }),
      loadAlertState: async () => ({ poolA: true }),
    });
    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(report.alert.active).toBe(true);
    expect(report.alert.fired).toEqual([]);
    expect(report.alert.pools).toEqual([{ pool: "poolA", utilization: 0.85 }]);
  });

  it("clears the alert when utilization drops below threshold", async () => {
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [agent("a1", "/x/pool-a/.claude")],
      fetchPoolQuota: async () => ({ utilization: 0.55, monthlyLimit: null, resetsAt: null, source: "anthropic-oauth" }),
      loadAlertState: async () => ({ poolA: true }),
    });
    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(report.alert.active).toBe(false);
    expect(report.alert.fired).toEqual([]);
    expect(report.alert.pools).toEqual([]);
  });

  it("treats exactly 0.80 as in-threshold (≥, not strict)", async () => {
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [agent("a1", "/x/pool-a/.claude")],
      fetchPoolQuota: async () => ({ utilization: 0.8, monthlyLimit: null, resetsAt: null, source: "anthropic-oauth" }),
    });
    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(report.alert.active).toBe(true);
    expect(report.alert.pools[0]).toEqual({ pool: "poolA", utilization: 0.8 });
  });
});

// ---------------------------------------------------------------------------
// Partition counts: unassigned / other
// ---------------------------------------------------------------------------

describe("buildPoolQuotaReport — partitioning", () => {
  it("counts unassigned + other agents without fetching their quota", async () => {
    const fetchPoolQuota = vi.fn(async () => ({
      utilization: 0.1,
      monthlyLimit: null,
      resetsAt: null,
      source: "anthropic-oauth" as const,
    }));
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [
        agent("u1", null),
        agent("u2", ""),
        agent("o1", "/home/qa/.claude"),
      ],
      fetchPoolQuota,
    });

    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(report.unassigned).toBe(2);
    expect(report.other).toBe(1);
    expect(report.poolA.agentCount).toBe(0);
    expect(report.poolB.agentCount).toBe(0);
    expect(fetchPoolQuota).not.toHaveBeenCalled();
  });

  it("calls fetchPoolQuota exactly once per pool (one token reuse)", async () => {
    const fetchPoolQuota = vi.fn(async (token: string) => ({
      utilization: token === "token-a1" ? 0.4 : 0.5,
      monthlyLimit: null,
      resetsAt: null,
      source: "anthropic-oauth" as const,
    }));
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [
        agent("a1", "/x/pool-a/.claude"),
        agent("a2", "/x/pool-a/.claude"),
        agent("a3", "/x/pool-a/.claude"),
        agent("b1", "/x/pool-b/.claude"),
        agent("b2", "/x/pool-b/.claude"),
      ],
      fetchPoolQuota,
    });

    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(fetchPoolQuota).toHaveBeenCalledTimes(2);
    expect(report.poolA.agentCount).toBe(3);
    expect(report.poolB.agentCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Resilience: a fetch failure on one pool does not poison the other.
// ---------------------------------------------------------------------------

describe("buildPoolQuotaReport — resilience", () => {
  it("isolates a Pool-A fetch failure from Pool-B", async () => {
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [
        agent("a1", "/x/pool-a/.claude"),
        agent("b1", "/x/pool-b/.claude"),
      ],
      fetchPoolQuota: async (token: string) => {
        if (token === "token-a1") throw new Error("upstream 503");
        return { utilization: 0.42, monthlyLimit: null, resetsAt: null, source: "anthropic-oauth" };
      },
    });
    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(report.poolA.error).toBe("upstream 503");
    expect(report.poolA.quota).toBeNull();
    expect(report.poolB.error).toBeNull();
    expect(report.poolB.quota?.utilization).toBe(0.42);
  });

  it("records a missing-token error rather than throwing", async () => {
    const deps = buildDeps({
      listClaudeLocalAgents: async () => [agent("a1", "/x/pool-a/.claude")],
      resolveTokenForPool: async () => null,
    });
    const report = await buildPoolQuotaReport(COMPANY_ID, deps);
    expect(report.poolA.error).toMatch(/No usable Claude token/);
    expect(report.poolA.quota).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Synthetic feature flag (§5.3 + §5.4) — pure functions, env-driven.
// ---------------------------------------------------------------------------

describe("isPoolQuotaSyntheticEnabled", () => {
  it("returns false for missing / empty / '0' values", () => {
    expect(isPoolQuotaSyntheticEnabled({})).toBe(false);
    expect(isPoolQuotaSyntheticEnabled({ PAPERCLIP_POOL_QUOTA_SYNTHETIC: "" })).toBe(false);
    expect(isPoolQuotaSyntheticEnabled({ PAPERCLIP_POOL_QUOTA_SYNTHETIC: "0" })).toBe(false);
  });

  it("returns true for any non-empty / non-zero scenario string", () => {
    expect(isPoolQuotaSyntheticEnabled({ PAPERCLIP_POOL_QUOTA_SYNTHETIC: "80-alert" })).toBe(true);
    expect(isPoolQuotaSyntheticEnabled({ PAPERCLIP_POOL_QUOTA_SYNTHETIC: "401-spike" })).toBe(true);
    expect(isPoolQuotaSyntheticEnabled({ PAPERCLIP_POOL_QUOTA_SYNTHETIC: "1" })).toBe(true);
  });
});

describe("buildSyntheticPoolQuotaReport", () => {
  it("returns a Pool-A 81% alert fixture under PAPERCLIP_POOL_QUOTA_SYNTHETIC=80-alert", () => {
    const fixture = buildSyntheticPoolQuotaReport(
      { PAPERCLIP_POOL_QUOTA_SYNTHETIC: "80-alert" },
      FROZEN_NOW,
    );
    expect(fixture.poolA.quota?.utilization).toBe(0.81);
    expect(fixture.alert.active).toBe(true);
    expect(fixture.alert.fired).toEqual([{ pool: "poolA", utilization: 0.81 }]);
  });

  it("returns a Pool-B 401 spike fixture under PAPERCLIP_POOL_QUOTA_SYNTHETIC=401-spike", () => {
    const fixture = buildSyntheticPoolQuotaReport(
      { PAPERCLIP_POOL_QUOTA_SYNTHETIC: "401-spike" },
      FROZEN_NOW,
    );
    expect(fixture.poolB.auth401.active).toBe(true);
    expect(fixture.poolB.auth401.count).toBe(7);
    expect(fixture.alert.active).toBe(false); // 80% alert orthogonal to 401 spike
  });
});
