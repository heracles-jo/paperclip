// Per-pool quota observability panel (CMP-432 / CMP-419 plan §3).
//
// Renders six tiles in two columns (Pool-A, Pool-B), plus the 80% threshold
// banner above them when either pool crosses. The shape mirrors the
// PoolQuotaReport produced by `buildPoolQuotaReport` on the server so the
// component can be driven directly off the /pool-quota route.

import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";

export interface PoolQuotaSnapshot {
  utilization: number | null;
  monthlyLimit: number | null;
  resetsAt: string | null;
  source: "anthropic-oauth" | "synthetic" | "unknown";
}

export interface PoolAuth401State {
  active: boolean;
  fired: boolean;
  count: number;
  windowMs: number;
  threshold: number;
}

export interface PoolTileSummary {
  agentCount: number;
  quota: PoolQuotaSnapshot | null;
  error: string | null;
  burstRate: number;
  auth401: PoolAuth401State;
}

export interface PoolAlertEntry {
  pool: "poolA" | "poolB";
  utilization: number;
}

export interface PoolAlertState {
  active: boolean;
  fired: PoolAlertEntry[];
  pools: PoolAlertEntry[];
  threshold: number;
}

export interface PoolQuotaReport {
  poolA: PoolTileSummary;
  poolB: PoolTileSummary;
  unassigned: number;
  other: number;
  alert: PoolAlertState;
  generatedAt: string;
}

interface PoolQuotaPanelProps {
  report: PoolQuotaReport | null;
  loading?: boolean;
}

function formatUtilizationPercent(utilization: number | null): string {
  if (utilization == null) return "—";
  return `${Math.round(utilization * 100)}%`;
}

function utilizationFillClass(utilization: number | null): string {
  if (utilization == null) return "bg-muted";
  if (utilization >= 0.9) return "bg-red-400";
  if (utilization >= 0.8) return "bg-yellow-400";
  if (utilization >= 0.5) return "bg-primary/60";
  return "bg-green-400";
}

export function PoolQuotaPanel({ report, loading = false }: PoolQuotaPanelProps) {
  if (loading || report == null) {
    return (
      <Card>
        <CardHeader className="px-4 pt-4 pb-2">
          <CardTitle className="text-sm font-semibold">Per-pool quota</CardTitle>
          <CardDescription className="text-xs">Loading pool snapshots…</CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2">
          <div className="grid grid-cols-2 gap-3" data-testid="pool-quota-loading-grid">
            {Array.from({ length: 2 }).map((_, i) => (
              <div key={i} className="border border-border h-32 animate-pulse" />
            ))}
          </div>
        </CardContent>
      </Card>
    );
  }

  const showSyntheticBadge =
    report.poolA.quota?.source === "synthetic" || report.poolB.quota?.source === "synthetic";

  return (
    <div className="space-y-3" data-testid="pool-quota-panel">
      {report.alert.active && <PoolAlertBanner alert={report.alert} />}
      <Card>
        <CardHeader className="px-4 pt-4 pb-2">
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle className="text-sm font-semibold">Per-pool quota</CardTitle>
              <CardDescription className="text-xs mt-0.5">
                Anthropic OAuth utilization grouped by{" "}
                <span className="font-mono">claudeConfigDir</span> pool, 15-min sliding window.
              </CardDescription>
            </div>
            <div className="flex items-center gap-2 shrink-0 text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
              {showSyntheticBadge && (
                <span
                  className="px-1.5 py-0.5 border border-yellow-400 text-yellow-400"
                  data-testid="pool-quota-synthetic-badge"
                >
                  Synthetic
                </span>
              )}
              <span>
                {new Date(report.generatedAt).toLocaleTimeString(undefined, { hour12: false })}
              </span>
            </div>
          </div>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <PoolTile label="Pool A" pool="poolA" tile={report.poolA} />
            <PoolTile label="Pool B" pool="poolB" tile={report.poolB} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <MigrationTile
              label="Unassigned"
              count={report.unassigned}
              tone="warning"
              testId="pool-tile-unassigned"
              description="Agents with no claudeConfigDir — expected during CMP-418 rollout, must drop to 0 after."
            />
            <MigrationTile
              label="Other / typo"
              count={report.other}
              tone="danger"
              testId="pool-tile-other"
              description="adapterConfig.claudeConfigDir didn't match /pool-a/.claude or /pool-b/.claude — likely a typo."
            />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

interface PoolTileProps {
  label: string;
  pool: "poolA" | "poolB";
  tile: PoolTileSummary;
}

function PoolTile({ label, pool, tile }: PoolTileProps) {
  const utilization = tile.quota?.utilization ?? null;
  const widthPct =
    utilization == null ? 0 : Math.min(100, Math.round(utilization * 100));
  return (
    <div
      className="border border-border px-3.5 py-3 space-y-2"
      data-testid={`pool-tile-${pool}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-semibold">{label}</p>
          <p className="text-[11px] text-muted-foreground">
            {tile.agentCount} agent{tile.agentCount === 1 ? "" : "s"}
          </p>
        </div>
        <span
          className="text-base font-bold tabular-nums"
          data-testid={`pool-tile-${pool}-utilization`}
        >
          {formatUtilizationPercent(utilization)}
        </span>
      </div>
      <div className="h-2 w-full border border-border overflow-hidden">
        <div
          className={`h-full transition-[width] duration-150 ${utilizationFillClass(utilization)}`}
          style={{ width: `${widthPct}%` }}
          data-testid={`pool-tile-${pool}-bar`}
        />
      </div>
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span
          className="font-mono"
          data-testid={`pool-tile-${pool}-burst`}
          title="Heartbeat runs in the last 15 minutes"
        >
          {tile.burstRate} runs / 15m
        </span>
        {tile.auth401.active ? (
          <span
            className="px-1.5 py-0.5 border border-red-400 text-red-400 font-semibold tracking-wide"
            data-testid={`pool-tile-${pool}-401-chip`}
          >
            401 spike ({tile.auth401.count})
          </span>
        ) : (
          <span data-testid={`pool-tile-${pool}-401-chip-quiet`}>
            {tile.auth401.count} 401s / 15m
          </span>
        )}
      </div>
      {tile.error ? (
        <p className="text-[11px] text-destructive" data-testid={`pool-tile-${pool}-error`}>
          {tile.error}
        </p>
      ) : tile.quota?.resetsAt ? (
        <p className="text-[11px] text-muted-foreground">
          resets {new Date(tile.quota.resetsAt).toLocaleTimeString(undefined, { hour12: false })}
        </p>
      ) : null}
    </div>
  );
}

interface MigrationTileProps {
  label: string;
  count: number;
  tone: "warning" | "danger";
  testId: string;
  description: string;
}

function MigrationTile({ label, count, tone, testId, description }: MigrationTileProps) {
  const isLit = count > 0;
  const chipClass =
    !isLit
      ? "border-border text-muted-foreground"
      : tone === "danger"
        ? "border-red-400 text-red-400"
        : "border-yellow-400 text-yellow-400";
  return (
    <div className="border border-border px-3.5 py-3 space-y-1.5" data-testid={testId}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold">{label}</p>
        <span className={`text-base font-bold tabular-nums px-1.5 py-0.5 border ${chipClass}`}>
          {count}
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground leading-snug">{description}</p>
    </div>
  );
}

interface PoolAlertBannerProps {
  alert: PoolAlertState;
}

function PoolAlertBanner({ alert }: PoolAlertBannerProps) {
  const thresholdPercent = Math.round(alert.threshold * 100);
  return (
    <div
      className="border border-yellow-400 bg-yellow-400/10 px-3 py-2"
      data-testid="pool-quota-alert-banner"
    >
      <p className="text-xs font-semibold text-yellow-400 tracking-wide">
        Quota alert · {thresholdPercent}% threshold crossed
      </p>
      <ul className="mt-1 space-y-0.5">
        {alert.pools.map((entry) => (
          <li
            key={entry.pool}
            className="text-xs text-yellow-400/90"
            data-testid={`pool-quota-alert-${entry.pool}`}
          >
            {entry.pool === "poolA" ? "Pool A" : "Pool B"} at{" "}
            <span className="font-semibold tabular-nums">{Math.round(entry.utilization * 100)}%</span>
            {alert.fired.some((f) => f.pool === entry.pool) && (
              <span className="ml-1 text-[10px] uppercase tracking-[0.16em]">new</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
