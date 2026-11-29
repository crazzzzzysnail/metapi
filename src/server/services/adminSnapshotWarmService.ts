import { getAccountsSnapshot } from "./accountsOverviewService.js";
import { collapseStatementText } from "../db/queryErrorSanitizer.js";
import { deleteExpiredAdminSnapshots } from "./adminSnapshotStore.js";
import {
  getDashboardInsightsSnapshot,
  getDashboardSummarySnapshot,
} from "./dashboardSnapshotService.js";
import { hasRecentSnapshotHttpRead } from "./snapshotCacheService.js";
import { getSiteStatsSnapshot } from "./siteStatsSnapshotService.js";
import { runUsageAggregationProjectionPass } from "./usageAggregationService.js";

const ADMIN_SNAPSHOT_WARM_INTERVAL_MS = 20_000;
/** 超过该窗口无管理端 HTTP 读取的 namespace 跳过预热。 */
const ADMIN_WARM_READ_WINDOW_MS = 5 * 60_000;
/** 每 N 个实际执行过的 pass 清理一次过期快照。 */
const ADMIN_SNAPSHOT_PRUNE_EVERY_PASSES = 6;

type SnapshotWarmTarget = {
  namespace: string;
  refresh: () => Promise<unknown>;
};

let adminSnapshotWarmTimer: ReturnType<typeof setInterval> | null = null;
let adminSnapshotWarmInFlight: Promise<void> | null = null;
let completedWarmPassCount = 0;

const snapshotWarmTargets: SnapshotWarmTarget[] = [
  {
    namespace: "dashboard-summary",
    refresh: () => getDashboardSummarySnapshot({ forceRefresh: true }),
  },
  {
    namespace: "accounts-snapshot",
    refresh: () => getAccountsSnapshot({ forceRefresh: true }),
  },
  {
    namespace: "site-stats",
    refresh: () => getSiteStatsSnapshot({ days: 7, forceRefresh: true }),
  },
  {
    namespace: "dashboard-insights",
    refresh: () => getDashboardInsightsSnapshot({ forceRefresh: true }),
  },
];

async function runAdminSnapshotWarmPass() {
  const nowMs = Date.now();
  const dueTargets = snapshotWarmTargets.filter((target) =>
    hasRecentSnapshotHttpRead(target.namespace, nowMs, ADMIN_WARM_READ_WINDOW_MS),
  );
  if (dueTargets.length <= 0) return;

  await runUsageAggregationProjectionPass();
  const settled = await Promise.allSettled(
    dueTargets.map(async (target) => {
      await target.refresh();
      return target.namespace;
    }),
  );

  for (const result of settled) {
    if (result.status === "rejected") {
      const raw = result.reason instanceof Error
        ? `${result.reason.name}: ${result.reason.message}`
        : String(result.reason || "unknown error");
      console.warn(
        `[AdminSnapshotWarm] Failed to refresh snapshot: ${
          collapseStatementText(raw).split("\n", 1)[0].slice(0, 240)
        }`,
      );
    }
  }

  completedWarmPassCount += 1;
  if (completedWarmPassCount % ADMIN_SNAPSHOT_PRUNE_EVERY_PASSES === 0) {
    await deleteExpiredAdminSnapshots();
  }
}

export async function warmAdminSnapshotsOnce(): Promise<void> {
  if (adminSnapshotWarmInFlight) {
    return adminSnapshotWarmInFlight;
  }

  adminSnapshotWarmInFlight = runAdminSnapshotWarmPass().finally(() => {
    adminSnapshotWarmInFlight = null;
  });
  return adminSnapshotWarmInFlight;
}

export function startAdminSnapshotWarmScheduler() {
  if (adminSnapshotWarmTimer) return;
  void warmAdminSnapshotsOnce();
  adminSnapshotWarmTimer = setInterval(() => {
    void warmAdminSnapshotsOnce();
  }, ADMIN_SNAPSHOT_WARM_INTERVAL_MS);
}

export async function stopAdminSnapshotWarmScheduler() {
  if (adminSnapshotWarmTimer) {
    clearInterval(adminSnapshotWarmTimer);
    adminSnapshotWarmTimer = null;
  }
  if (adminSnapshotWarmInFlight) {
    await adminSnapshotWarmInFlight;
  }
}

export async function __resetAdminSnapshotWarmSchedulerForTests() {
  await stopAdminSnapshotWarmScheduler();
  completedWarmPassCount = 0;
}
