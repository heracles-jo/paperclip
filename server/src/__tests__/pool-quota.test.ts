import { describe, expect, it } from "vitest";

import {
  classifyPool,
  groupAgentsByPool,
  slidingBurstRate,
  auth401SpikeAlert,
  AUTH_401_WINDOW_MS,
  AUTH_401_THRESHOLD,
  BURST_WINDOW_MS,
} from "@paperclipai/adapter-claude-local/server";
import type { Auth401Event, BurstRun, PoolAgent } from "@paperclipai/adapter-claude-local/server";

// ---------------------------------------------------------------------------
// classifyPool — the four §2 cases
// ---------------------------------------------------------------------------

describe("classifyPool", () => {
  it("classifies a pool-a suffix as poolA", () => {
    expect(classifyPool("/var/lib/paperclip/claude-pools/pool-a/.claude")).toBe("poolA");
  });

  it("classifies a pool-b suffix as poolB", () => {
    expect(classifyPool("/var/lib/paperclip/claude-pools/pool-b/.claude")).toBe("poolB");
  });

  it("classifies empty string as unassigned", () => {
    expect(classifyPool("")).toBe("unassigned");
  });

  it("classifies whitespace-only as unassigned", () => {
    expect(classifyPool("   ")).toBe("unassigned");
  });

  it("classifies null as unassigned", () => {
    expect(classifyPool(null)).toBe("unassigned");
  });

  it("classifies undefined as unassigned", () => {
    expect(classifyPool(undefined)).toBe("unassigned");
  });

  it("classifies anything not matching pool-a/pool-b as other", () => {
    expect(classifyPool("/home/qa/.claude")).toBe("other");
    expect(classifyPool("/var/lib/paperclip/claude-pools/pool-c/.claude")).toBe("other");
    expect(classifyPool("/var/lib/paperclip/claude-pools/pool-a/.calude")).toBe("other"); // typo
  });

  it("tolerates trailing slashes on the canonical pool dir", () => {
    expect(classifyPool("/var/lib/paperclip/claude-pools/pool-a/.claude/")).toBe("poolA");
    expect(classifyPool("/var/lib/paperclip/claude-pools/pool-b/.claude//")).toBe("poolB");
  });

  it("ignores leading/trailing whitespace", () => {
    expect(classifyPool("  /opt/pool-a/.claude  ")).toBe("poolA");
  });

  it("does not match pool-a as a substring inside another segment", () => {
    // confidence: a dir that contains "pool-a" but doesn't end on /pool-a/.claude is not Pool-A
    expect(classifyPool("/opt/pool-a-archive/.claude")).toBe("other");
  });
});

// ---------------------------------------------------------------------------
// groupAgentsByPool — partitions across the §2 cases
// ---------------------------------------------------------------------------

describe("groupAgentsByPool", () => {
  function agent(id: string, dir: string | null | undefined): PoolAgent {
    return { id, adapterConfig: { claudeConfigDir: dir ?? null } };
  }

  it("returns four empty buckets when given no agents", () => {
    const out = groupAgentsByPool([]);
    expect(out).toEqual({ poolA: [], poolB: [], unassigned: [], other: [] });
  });

  it("partitions the four canonical cases", () => {
    const a = agent("a", "/x/pool-a/.claude");
    const b = agent("b", "/x/pool-b/.claude");
    const u = agent("u", null);
    const o = agent("o", "/home/qa/.claude");
    const out = groupAgentsByPool([a, b, u, o]);
    expect(out.poolA).toEqual([a]);
    expect(out.poolB).toEqual([b]);
    expect(out.unassigned).toEqual([u]);
    expect(out.other).toEqual([o]);
  });

  it("preserves input order within each bucket", () => {
    const agents = [
      agent("a1", "/x/pool-a/.claude"),
      agent("b1", "/x/pool-b/.claude"),
      agent("a2", "/x/pool-a/.claude"),
      agent("a3", "/x/pool-a/.claude"),
      agent("b2", "/x/pool-b/.claude"),
    ];
    const out = groupAgentsByPool(agents);
    expect(out.poolA.map((agent) => agent.id)).toEqual(["a1", "a2", "a3"]);
    expect(out.poolB.map((agent) => agent.id)).toEqual(["b1", "b2"]);
  });

  it("treats a missing adapterConfig as unassigned", () => {
    const stripped: PoolAgent = { id: "x", adapterConfig: null };
    const out = groupAgentsByPool([stripped]);
    expect(out.unassigned).toEqual([stripped]);
  });

  it("treats expected Pool-A/Pool-B counts for the CMP-409 §2 scenario (8 / 13)", () => {
    // CMP-419 plan §5.2: expect 8 Pool-A, 13 Pool-B after CMP-418 rollout
    const agents: PoolAgent[] = [];
    for (let i = 0; i < 8; i++) agents.push(agent(`a${i}`, "/x/pool-a/.claude"));
    for (let i = 0; i < 13; i++) agents.push(agent(`b${i}`, "/x/pool-b/.claude"));
    const out = groupAgentsByPool(agents);
    expect(out.poolA.length).toBe(8);
    expect(out.poolB.length).toBe(13);
    expect(out.unassigned.length).toBe(0);
    expect(out.other.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// slidingBurstRate — §4 edge cases
// ---------------------------------------------------------------------------

describe("slidingBurstRate", () => {
  const NOW = 1_700_000_000_000;
  function run(offsetMs: number): BurstRun {
    return { timestamp: NOW - offsetMs };
  }

  it("uses the §3 15-min window by default", () => {
    expect(BURST_WINDOW_MS).toBe(15 * 60 * 1000);
  });

  it("returns 0 for an empty input", () => {
    expect(slidingBurstRate([], NOW)).toBe(0);
  });

  it("counts everything inside the window", () => {
    const runs = [run(0), run(60_000), run(14 * 60_000)];
    expect(slidingBurstRate(runs, NOW)).toBe(3);
  });

  it("excludes events older than the window cutoff", () => {
    const runs = [run(0), run(20 * 60_000)];
    expect(slidingBurstRate(runs, NOW)).toBe(1);
  });

  it("treats the boundary at exactly 15 min as outside the window", () => {
    // §4: 'boundary at exactly 15min' must not double-count after the
    // window slides — events exactly at `now - 15m` are dropped this tick.
    const runs = [run(15 * 60_000)];
    expect(slidingBurstRate(runs, NOW)).toBe(0);
  });

  it("treats an event exactly at `now` as in-window", () => {
    expect(slidingBurstRate([run(0)], NOW)).toBe(1);
  });

  it("returns 0 for a zero or negative windowMs", () => {
    expect(slidingBurstRate([run(0)], NOW, 0)).toBe(0);
    expect(slidingBurstRate([run(0)], NOW, -1)).toBe(0);
  });

  it("ignores future-dated events that have not yet happened", () => {
    const future: BurstRun = { timestamp: NOW + 5_000 };
    expect(slidingBurstRate([future], NOW)).toBe(0);
  });

  it("accepts a custom window for unit-test injection", () => {
    const runs = [run(0), run(3 * 60_000)];
    expect(slidingBurstRate(runs, NOW, 5 * 60_000)).toBe(2);
    expect(slidingBurstRate(runs, NOW, 60_000)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// auth401SpikeAlert — fires above 5, dedupes consecutive identical spikes
// ---------------------------------------------------------------------------

describe("auth401SpikeAlert", () => {
  const NOW = 1_700_000_000_000;
  function event(offsetMs: number): Auth401Event {
    return { timestamp: NOW - offsetMs };
  }

  it("uses the §3 15-min / >5 contract by default", () => {
    expect(AUTH_401_WINDOW_MS).toBe(15 * 60 * 1000);
    expect(AUTH_401_THRESHOLD).toBe(5);
  });

  it("does not fire on an empty event stream", () => {
    const out = auth401SpikeAlert([], NOW);
    expect(out.active).toBe(false);
    expect(out.fired).toBe(false);
    expect(out.count).toBe(0);
  });

  it("does not fire at exactly the threshold (>5 is strict)", () => {
    const events = Array.from({ length: 5 }, (_, i) => event(i * 60_000));
    const out = auth401SpikeAlert(events, NOW);
    expect(out.count).toBe(5);
    expect(out.active).toBe(false);
  });

  it("fires above the threshold", () => {
    const events = Array.from({ length: 6 }, (_, i) => event(i * 60_000));
    const out = auth401SpikeAlert(events, NOW);
    expect(out.count).toBe(6);
    expect(out.active).toBe(true);
    expect(out.fired).toBe(true);
  });

  it("dedupes the fired edge on consecutive active polls", () => {
    const events = Array.from({ length: 7 }, (_, i) => event(i * 60_000));
    const first = auth401SpikeAlert(events, NOW, { previouslyActive: false });
    expect(first.fired).toBe(true);
    const second = auth401SpikeAlert(events, NOW, { previouslyActive: true });
    expect(second.active).toBe(true);
    expect(second.fired).toBe(false);
  });

  it("suppresses once events age out of the window", () => {
    const events = Array.from({ length: 7 }, (_, i) => event(i * 60_000));
    // 60 min later: every event is well outside the 15min window
    const out = auth401SpikeAlert(events, NOW + 60 * 60_000, { previouslyActive: true });
    expect(out.count).toBe(0);
    expect(out.active).toBe(false);
    expect(out.fired).toBe(false);
  });

  it("respects custom window and threshold for synthetic test scenarios (§5.4)", () => {
    // §5.4 synthetic 401 spike: feature flag emits 6 events in a 15-min window
    const events = Array.from({ length: 6 }, (_, i) => event(i * 60_000));
    const out = auth401SpikeAlert(events, NOW, { windowMs: 15 * 60_000, threshold: 5 });
    expect(out.active).toBe(true);
    expect(out.count).toBe(6);
  });

  it("echoes back the windowMs/threshold used for diagnostics", () => {
    const out = auth401SpikeAlert([], NOW, { windowMs: 60_000, threshold: 2 });
    expect(out.windowMs).toBe(60_000);
    expect(out.threshold).toBe(2);
  });
});
