import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./accountsOverviewService.js", () => ({
  getAccountsSnapshot: vi.fn(async () => ({ payload: {}, cacheStatus: "miss" })),
}));
vi.mock("./dashboardSnapshotService.js", () => ({
  getDashboardSummarySnapshot: vi.fn(async () => ({ payload: {}, cacheStatus: "miss" })),
  getDashboardInsightsSnapshot: vi.fn(async () => ({ payload: {}, cacheStatus: "miss" })),
}));
vi.mock("./siteStatsSnapshotService.js", () => ({
  getSiteStatsSnapshot: vi.fn(async () => ({ payload: {}, cacheStatus: "miss" })),
}));
vi.mock("./usageAggregationService.js", () => ({
  runUsageAggregationProjectionPass: vi.fn(async () => ({ processedLogs: 0 })),
}));
vi.mock("./adminSnapshotStore.js", () => ({
  deleteExpiredAdminSnapshots: vi.fn(async () => {}),
}));

describe("adminSnapshotWarmService 读者门控", () => {
  let warmAdminSnapshotsOnce: () => Promise<void>;
  let reset: () => Promise<void>;
  let markSnapshotHttpRead: (namespace: string) => void;
  let getAccountsSnapshot: ReturnType<typeof vi.fn>;
  let getDashboardInsightsSnapshot: ReturnType<typeof vi.fn>;
  let projectionPass: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    // 必须在 resetModules 之后取：门控状态挂在模块实例上，跨实例互不可见。
    const cache = await import("./snapshotCacheService.js");
    const warm = await import("./adminSnapshotWarmService.js");
    const accounts = await import("./accountsOverviewService.js");
    const dash = await import("./dashboardSnapshotService.js");
    const agg = await import("./usageAggregationService.js");

    cache.clearSnapshotCache();
    markSnapshotHttpRead = cache.markSnapshotHttpRead;
    warmAdminSnapshotsOnce = warm.warmAdminSnapshotsOnce;
    reset = warm.__resetAdminSnapshotWarmSchedulerForTests;
    getAccountsSnapshot = accounts.getAccountsSnapshot as unknown as ReturnType<typeof vi.fn>;
    getDashboardInsightsSnapshot = dash.getDashboardInsightsSnapshot as unknown as ReturnType<typeof vi.fn>;
    projectionPass = agg.runUsageAggregationProjectionPass as unknown as ReturnType<typeof vi.fn>;
  });

  afterEach(async () => {
    await reset();
  });

  it("无管理端读取时跳过整轮预热，也不跑投影", async () => {
    await warmAdminSnapshotsOnce();

    expect(getAccountsSnapshot).not.toHaveBeenCalled();
    expect(getDashboardInsightsSnapshot).not.toHaveBeenCalled();
    expect(projectionPass).not.toHaveBeenCalled();
  });

  it("登记读取后对应 namespace 被预热，未登记的仍跳过", async () => {
    markSnapshotHttpRead("dashboard-insights");

    await warmAdminSnapshotsOnce();

    expect(getDashboardInsightsSnapshot).toHaveBeenCalledTimes(1);
    expect(getAccountsSnapshot).not.toHaveBeenCalled();
    expect(projectionPass).toHaveBeenCalledTimes(1);
  });

  it("登记按 namespace 隔离，互不牵连", async () => {
    markSnapshotHttpRead("dashboard-insights");
    await warmAdminSnapshotsOnce();
    expect(getAccountsSnapshot).not.toHaveBeenCalled();

    markSnapshotHttpRead("accounts-snapshot");
    await warmAdminSnapshotsOnce();
    expect(getAccountsSnapshot).toHaveBeenCalledTimes(1);
  });
});
