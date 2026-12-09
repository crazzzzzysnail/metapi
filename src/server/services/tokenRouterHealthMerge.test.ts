import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';

type DbModule = typeof import('../db/index.js');
type TokenRouterModule = typeof import('./tokenRouter.js');
type InsertHelpersModule = typeof import('../db/insertHelpers.js');
type Runtime = {
  db: DbModule['db'];
  schema: DbModule['schema'];
  tokenRouter: TokenRouterModule;
  closeDbConnections: DbModule['closeDbConnections'];
  requireInsertedRowId: InsertHelpersModule['requireInsertedRowId'];
};

const HEALTH_KEY = 'token_router_site_runtime_health_v1';

function buildState(overrides: Record<string, unknown> = {}) {
  return {
    penaltyScore: 1,
    latencyEmaMs: 100,
    transientFailureStreak: 0,
    lastTransientFailureAtMs: null,
    recentSuccessCount: 1,
    recentFailureCount: 0,
    recentWindowUpdatedAtMs: 1_000,
    breakerLevel: 0,
    breakerUntilMs: null,
    lastUpdatedAtMs: 1_000,
    lastFailureAtMs: null,
    lastSuccessAtMs: 1_000,
    ...overrides,
  };
}

describe('共享路由健康态', () => {
  let primaryRuntime: Runtime;
  let runtimes: Runtime[] = [];
  let dataDir = '';

  async function loadRuntime(runMigrations = false): Promise<Runtime> {
    if (runtimes.length > 0) vi.resetModules();
    if (runMigrations) await import('../db/migrate.js');
    const dbModule = await import('../db/index.js');
    const tokenRouter = await import('./tokenRouter.js');
    const insertHelpers = await import('../db/insertHelpers.js');
    const runtime = {
      db: dbModule.db,
      schema: dbModule.schema,
      tokenRouter,
      closeDbConnections: dbModule.closeDbConnections,
      requireInsertedRowId: insertHelpers.requireInsertedRowId,
    };
    runtimes.push(runtime);
    return runtime;
  }

  beforeAll(async () => {
    const configModule = await import('../config.js');
    if (configModule.config.dbType === 'sqlite') {
      dataDir = mkdtempSync(join(tmpdir(), 'metapi-health-merge-'));
      process.env.DATA_DIR = dataDir;
      primaryRuntime = await loadRuntime(true);
      return;
    }

    if (process.env.METAPI_TEST_ISOLATED_DB !== 'true') {
      throw new Error('METAPI_TEST_ISOLATED_DB=true is required for external database tests');
    }
    const bootstrapModule = await import('../runtimeDatabaseBootstrap.js');
    await bootstrapModule.ensureRuntimeDatabaseReady({
      dialect: configModule.config.dbType,
      connectionString: configModule.config.dbUrl,
      ssl: configModule.config.dbSsl,
    });
    primaryRuntime = await loadRuntime();
  });

  beforeEach(async () => {
    for (const runtime of runtimes) runtime.tokenRouter.resetSiteRuntimeHealthState();
    await primaryRuntime.db.delete(primaryRuntime.schema.settings).run();
    await primaryRuntime.db.delete(primaryRuntime.schema.routeChannels).run();
    await primaryRuntime.db.delete(primaryRuntime.schema.tokenRoutes).run();
    await primaryRuntime.db.delete(primaryRuntime.schema.accounts).run();
    await primaryRuntime.db.delete(primaryRuntime.schema.sites).run();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await Promise.all(runtimes.map((runtime) => runtime.closeDbConnections()));
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  async function seedBlob(payload: unknown) {
    await primaryRuntime.db.delete(primaryRuntime.schema.settings)
      .where(eq(primaryRuntime.schema.settings.key, HEALTH_KEY)).run();
    await primaryRuntime.db.insert(primaryRuntime.schema.settings)
      .values({ key: HEALTH_KEY, value: JSON.stringify(payload) }).run();
  }

  async function createSiteChannel(suffix: string): Promise<{ siteId: number; channelId: number }> {
    const siteResult = await primaryRuntime.db.insert(primaryRuntime.schema.sites).values({
      name: `health-${suffix}`,
      url: `https://${suffix}.example.com`,
      platform: 'new-api',
    }).run();
    const siteId = primaryRuntime.requireInsertedRowId(siteResult, 'failed to create test site');
    const routeResult = await primaryRuntime.db.insert(primaryRuntime.schema.tokenRoutes).values({
      modelPattern: `health-${suffix}`,
    }).run();
    const routeId = primaryRuntime.requireInsertedRowId(routeResult, 'failed to create test route');
    const accountResult = await primaryRuntime.db.insert(primaryRuntime.schema.accounts).values({
      siteId,
      username: `health-${suffix}`,
      accessToken: `token-${suffix}`,
    }).run();
    const accountId = primaryRuntime.requireInsertedRowId(accountResult, 'failed to create test account');
    const channelResult = await primaryRuntime.db.insert(primaryRuntime.schema.routeChannels).values({
      routeId,
      accountId,
    }).run();
    const channelId = primaryRuntime.requireInsertedRowId(channelResult, 'failed to create test channel');
    return { siteId, channelId };
  }

  it('首次从共享库加载健康态（含全局与模型层）', async () => {
    await seedBlob({
      version: 1,
      savedAtMs: 2_000,
      globalBySiteId: { '7': buildState({ lastUpdatedAtMs: 2_000, breakerUntilMs: 30_000 }) },
      modelBySiteId: { '9': { 'gpt-x': buildState({ lastUpdatedAtMs: 2_000 }) } },
    });

    const result = await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();

    expect(result).not.toBeNull();
    expect(result!.applied).toBe(2);
    expect(primaryRuntime.tokenRouter.isSiteRuntimeBreakerOpen(7, 10_000)).toBe(true);
  });

  it('读取到较旧远端状态时保留本地较新状态', async () => {
    await seedBlob({
      version: 1,
      savedAtMs: 9_000,
      globalBySiteId: { '7': buildState({ lastUpdatedAtMs: 9_000, breakerUntilMs: 30_000 }) },
    });
    await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    expect(primaryRuntime.tokenRouter.isSiteRuntimeBreakerOpen(7, 10_000)).toBe(true);

    await seedBlob({
      version: 1,
      savedAtMs: 1_000,
      globalBySiteId: { '7': buildState({ lastUpdatedAtMs: 1_000, breakerUntilMs: null }) },
    });
    const result = await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();

    expect(result!.applied).toBe(0);
    expect(primaryRuntime.tokenRouter.isSiteRuntimeBreakerOpen(7, 10_000)).toBe(true);
  });

  it('远端较新状态覆盖本地旧状态', async () => {
    await seedBlob({
      version: 1,
      savedAtMs: 1_000,
      globalBySiteId: { '7': buildState({ lastUpdatedAtMs: 1_000, breakerUntilMs: null }) },
    });
    await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    expect(primaryRuntime.tokenRouter.isSiteRuntimeBreakerOpen(7, 10_000)).toBe(false);

    await seedBlob({
      version: 1,
      savedAtMs: 9_000,
      globalBySiteId: { '7': buildState({ lastUpdatedAtMs: 9_000, breakerUntilMs: 30_000 }) },
    });
    const result = await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();

    expect(result!.applied).toBe(1);
    expect(primaryRuntime.tokenRouter.isSiteRuntimeBreakerOpen(7, 10_000)).toBe(true);
  });

  it('两个节点从空快照分别记录不同站点时，先后写回保留双方状态', async () => {
    const firstSite = await createSiteChannel('first');
    const secondSite = await createSiteChannel('second');
    const standbyRuntime = await loadRuntime();
    const primaryRouter = new primaryRuntime.tokenRouter.TokenRouter();
    const standbyRouter = new standbyRuntime.tokenRouter.TokenRouter();

    // 两个独立模块实例都先从空设置行加载，再各自更新不同站点。
    vi.useFakeTimers();
    await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    await standbyRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    await primaryRouter.recordFailure(firstSite.channelId, { status: 500, errorText: 'temporary failure' });
    await standbyRouter.recordFailure(secondSite.channelId, { status: 500, errorText: 'temporary failure' });

    // 备节点先写，主节点随后用更早读取的整行快照写回。
    await standbyRuntime.tokenRouter.flushSiteRuntimeHealthPersistence();
    await primaryRuntime.tokenRouter.flushSiteRuntimeHealthPersistence();
    vi.useRealTimers();

    const verifyRuntime = await loadRuntime();
    await verifyRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    expect(verifyRuntime.tokenRouter.getSiteRuntimeHealthMultiplier(firstSite.siteId)).toBeLessThan(1);
    expect(verifyRuntime.tokenRouter.getSiteRuntimeHealthMultiplier(secondSite.siteId)).toBeLessThan(1);
  });

  it('本地旧快照晚提交时不得覆盖共享库中较新的站点状态', async () => {
    const site = await createSiteChannel('same-site');
    const staleRuntime = await loadRuntime();
    const currentRuntime = await loadRuntime();
    const staleRouter = new staleRuntime.tokenRouter.TokenRouter();
    const currentRouter = new currentRuntime.tokenRouter.TokenRouter();

    vi.useFakeTimers();
    await staleRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    await currentRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    await staleRouter.recordFailure(site.channelId, { status: 400, errorText: 'old validation failure' });
    await vi.advanceTimersByTimeAsync(1_000);
    await currentRouter.recordFailure(site.channelId, { status: 500, errorText: 'current temporary failure' });
    await currentRouter.recordFailure(site.channelId, { status: 500, errorText: 'current temporary failure' });
    await currentRouter.recordFailure(site.channelId, { status: 500, errorText: 'current temporary failure' });

    // 更新快照先提交，旧快照随后提交。
    await currentRuntime.tokenRouter.flushSiteRuntimeHealthPersistence();
    await staleRuntime.tokenRouter.flushSiteRuntimeHealthPersistence();
    const verificationTime = Date.now();
    const verifyRuntime = await loadRuntime();
    await verifyRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    expect(verifyRuntime.tokenRouter.isSiteRuntimeBreakerOpen(site.siteId, verificationTime)).toBe(true);
  });

  it('清除健康态后，待提交的旧快照不能复活已删除状态', async () => {
    const site = await createSiteChannel('deleted-state');
    const staleRuntime = await loadRuntime();
    const clearingRuntime = await loadRuntime();
    const staleRouter = new staleRuntime.tokenRouter.TokenRouter();
    const clearingRouter = new clearingRuntime.tokenRouter.TokenRouter();

    vi.useFakeTimers();
    await staleRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    await staleRouter.recordFailure(site.channelId, { status: 500, errorText: 'pending stale failure' });
    await vi.advanceTimersByTimeAsync(1);
    await clearingRouter.clearChannelFailureState([site.channelId]);
    await staleRuntime.tokenRouter.flushSiteRuntimeHealthPersistence();

    const verificationTime = Date.now();
    const verifyRuntime = await loadRuntime();
    await verifyRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    expect(verifyRuntime.tokenRouter.getSiteRuntimeHealthMultiplier(site.siteId, verificationTime)).toBe(1);
  });

  it('settings 缺键或内容不是合法 JSON 时保持本地状态', async () => {
    const missing = await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    expect(missing).toBeNull();

    await primaryRuntime.db.delete(primaryRuntime.schema.settings)
      .where(eq(primaryRuntime.schema.settings.key, HEALTH_KEY)).run();
    await primaryRuntime.db.insert(primaryRuntime.schema.settings)
      .values({ key: HEALTH_KEY, value: 'not-a-valid-json-payload' }).run();
    const broken = await primaryRuntime.tokenRouter.reloadSiteRuntimeHealthFromSettings();
    expect(broken).toBeNull();
  });
});
