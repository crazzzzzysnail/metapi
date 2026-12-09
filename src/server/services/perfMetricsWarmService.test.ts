import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * perf 预热空闲流量优化（A 读者门控 / B null 站探测退避 / C detail 裁剪与懒补拉并发帽）。
 * 真实 SQLite 临时库 + stub 全局 fetch，验证「何时不打上游、打多少」。
 */

const schedulerRoleAllowedMock = vi.hoisted(() => vi.fn(() => true));

vi.mock('./leaderElection.js', () => ({
  isSchedulerRoleAllowed: () => schedulerRoleAllowedMock(),
}));

vi.mock('./siteApiEndpointService.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runWithSiteApiEndpointPool: (site: { id: number }, operation: (target: unknown) => Promise<unknown>) =>
      operation({
        kind: 'site-fallback',
        siteId: site.id,
        endpointId: null,
        baseUrl: 'https://site-' + site.id + '.test',
        configuredEndpointCount: 0,
        endpoint: null,
      }),
  };
});

vi.mock('./siteProxy.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    withSiteRecordProxyRequestInit: (_site: unknown, init: unknown) => init,
  };
});

const runningTasks = new Map<string, Promise<unknown>>();
vi.mock('./backgroundTaskService.js', () => ({
  getRunningTaskByDedupeKey: (key: string) => runningTasks.get(key) ?? null,
  startBackgroundTask: (options: { dedupeKey?: string }, runner: () => Promise<unknown>) => {
    const key = String(options.dedupeKey || '').trim();
    if (key && runningTasks.has(key)) return { task: { id: key }, reused: true };
    const promise = (async () => {
      await Promise.resolve();
      return runner();
    })();
    if (key) {
      runningTasks.set(key, promise);
      const clear = () => { runningTasks.delete(key); };
      promise.then(clear, clear);
    }
    return { task: { id: key || 'anonymous' }, reused: false };
  },
}));

type FetchResponseLike = { status: number; text: () => Promise<string> };
let fetchHandler: (url: string) => FetchResponseLike = () => ({ status: 404, text: async () => '' });
const fetchMock = vi.fn((url: unknown) => Promise.resolve(fetchHandler(String(url))));
vi.stubGlobal('fetch', fetchMock);

type DbModule = typeof import('../db/index.js');
type WarmModule = typeof import('./perfMetricsWarmService.js');
type CacheModule = typeof import('./perfMetricsCache.js');

const jsonResponse = (body: unknown, status = 200): FetchResponseLike => ({
  status,
  text: async () => JSON.stringify(body),
});
const summaryBody = { data: { models: [{ model_name: 'm', avg_tps: 10, avg_latency_ms: 5, success_rate: 99 }], window_start: 1 } };

describe('perfMetricsWarmService 空闲流量优化', () => {
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let warm: WarmModule;
  let cache: CacheModule;
  let config: typeof import('../config.js')['config'];
  let dataDir = '';
  let originalDataDir: string | undefined;
  const originalConfig = {
    perfWarmIdleGateEnabled: true,
    perfWarmReadWindowSec: 300,
    perfProbeBackoffSec: 1800,
    perfWarmMaxDetailPerSite: 20,
    perfWarmUsageWindowDays: 7,
    perfWarmLazyPerSite: 2,
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-perf-warm-'));
    originalDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    await import('../db/migrate.js');
    const dbModule = await import('../db/index.js');
    const configModule = await import('../config.js');
    warm = await import('./perfMetricsWarmService.js');
    cache = await import('./perfMetricsCache.js');
    db = dbModule.db;
    schema = dbModule.schema;
    config = configModule.config;
    Object.assign(originalConfig, {
      perfWarmIdleGateEnabled: config.perfWarmIdleGateEnabled,
      perfWarmReadWindowSec: config.perfWarmReadWindowSec,
      perfProbeBackoffSec: config.perfProbeBackoffSec,
      perfWarmMaxDetailPerSite: config.perfWarmMaxDetailPerSite,
      perfWarmUsageWindowDays: config.perfWarmUsageWindowDays,
      perfWarmLazyPerSite: config.perfWarmLazyPerSite,
    });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  beforeEach(async () => {
    vi.useRealTimers();
    fetchMock.mockClear();
    fetchHandler = () => ({ status: 404, text: async () => '' });
    schedulerRoleAllowedMock.mockReturnValue(true);
    runningTasks.clear();
    cache.__resetPerfMetricsCacheForTests();
    warm.__resetPerfWarmServiceStateForTests();
    config.perfWarmIdleGateEnabled = originalConfig.perfWarmIdleGateEnabled;
    config.perfWarmReadWindowSec = originalConfig.perfWarmReadWindowSec;
    config.perfProbeBackoffSec = originalConfig.perfProbeBackoffSec;
    config.perfWarmMaxDetailPerSite = originalConfig.perfWarmMaxDetailPerSite;
    config.perfWarmUsageWindowDays = originalConfig.perfWarmUsageWindowDays;
    config.perfWarmLazyPerSite = originalConfig.perfWarmLazyPerSite;
    await db.delete(schema.routeChannels).run();
    await db.delete(schema.tokenRoutes).run();
    await db.delete(schema.accounts).run();
    await db.delete(schema.sites).run();
    await db.delete(schema.modelDayUsage).run();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const insertSite = async (input: { id?: number; capability: string | null; platform?: string }) => {
    const row = await db.insert(schema.sites).values({
      name: 'site-' + Math.random().toString(36).slice(2, 8),
      url: 'https://site-' + Math.random().toString(36).slice(2, 10) + '.test',
      platform: input.platform || 'new-api',
      status: 'active',
      perfMetricsCapability: input.capability,
    }).returning().get();
    return row as { id: number };
  };

  const insertAccount = async (siteId: number) => {
    const row = await db.insert(schema.accounts).values({
      siteId,
      username: 'u' + Math.random().toString(36).slice(2, 6),
      accessToken: 'sk-test-DUMMY-' + Math.random().toString(36).slice(2, 10),
      status: 'active',
    }).returning().get();
    return row as { id: number };
  };

  const insertChannel = async (siteId: number, accountId: number, model: string) => {
    const route = await db.insert(schema.tokenRoutes).values({
      modelPattern: model,
      enabled: true,
    }).returning().get();
    await db.insert(schema.routeChannels).values({
      routeId: (route as { id: number }).id,
      accountId,
      sourceModel: model,
      enabled: true,
    }).run();
  };

  /** 轮询等待条件成立（避免固定 sleep 在慢机上抖动）。 */
  const waitFor = async (cond: () => boolean, timeoutMs = 3000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return cond();
  };
  /** 等待在途 sweep 收尾（以 fetch 计数连续不变为近似）。 */
  const settle = async (): Promise<void> => {
    let last = -1;
    for (let i = 0; i < 50; i += 1) {
      const current = fetchMock.mock.calls.length;
      if (current === last) return;
      last = current;
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  describe('切片 A：读者门控', () => {
    it('boot 放行（无读者也跑一次）', async () => {
      await insertSite({ capability: 'public' });
      fetchHandler = () => jsonResponse(summaryBody);
      warm.startPerfMetricsWarmScheduler(60_000);
      expect(await waitFor(() => fetchMock.mock.calls.length > 0)).toBe(true);
      warm.stopPerfMetricsWarmScheduler();
      await settle();
    });

    it('interval 拍：无读者不跑、登记读后放行', async () => {
      await insertSite({ capability: 'public' });
      fetchHandler = () => jsonResponse(summaryBody);
      // 无读者：本拍不产生任何上游请求。
      warm.__runPerfWarmTickForTests();
      await new Promise((r) => setTimeout(r, 100));
      expect(fetchMock.mock.calls.length).toBe(0);
      // 登记读后：下一拍恢复。
      cache.markPerfHttpRead(cache.PERF_READ_NAMESPACE_MODELS_MARKETPLACE);
      warm.__runPerfWarmTickForTests();
      expect(await waitFor(() => fetchMock.mock.calls.length > 0)).toBe(true);
      await settle();
    });

    it('channel-perf 命名空间同样放行', async () => {
      await insertSite({ capability: 'public' });
      fetchHandler = () => jsonResponse(summaryBody);
      cache.markPerfHttpRead(cache.PERF_READ_NAMESPACE_CHANNEL_PERF);
      warm.__runPerfWarmTickForTests();
      expect(await waitFor(() => fetchMock.mock.calls.length > 0)).toBe(true);
      await settle();
    });

    it('门控开关关闭 → 每拍都跑（回退语义）', async () => {
      await insertSite({ capability: 'public' });
      fetchHandler = () => jsonResponse(summaryBody);
      config.perfWarmIdleGateEnabled = false;
      warm.__runPerfWarmTickForTests();
      expect(await waitFor(() => fetchMock.mock.calls.length > 0)).toBe(true);
      await settle();
    });
  });

  describe('切片 A：首访唤醒（仅 leader、仅不新鲜时）', () => {
    it('leader + 缓存不新鲜 → 触发一轮 sweep', async () => {
      await insertSite({ capability: 'public' });
      fetchHandler = () => jsonResponse(summaryBody);
      cache.requestPerfWarmWake();
      expect(await waitFor(() => fetchMock.mock.calls.length > 0)).toBe(true);
      await settle();
    });

    it('follower → 不唤醒（备节点零上游出站不变式）', async () => {
      await insertSite({ capability: 'public' });
      fetchHandler = () => jsonResponse(summaryBody);
      schedulerRoleAllowedMock.mockReturnValue(false);
      cache.requestPerfWarmWake();
      await new Promise((r) => setTimeout(r, 100));
      expect(fetchMock.mock.calls.length).toBe(0);
    });

    it('缓存已新鲜 → 不重复唤醒', async () => {
      await insertSite({ capability: 'public' });
      fetchHandler = () => jsonResponse(summaryBody);
      cache.requestPerfWarmWake();
      expect(await waitFor(() => fetchMock.mock.calls.length > 0)).toBe(true);
      await settle();
      await settle();
      fetchMock.mockClear();
      cache.requestPerfWarmWake();
      await new Promise((r) => setTimeout(r, 100));
      expect(fetchMock.mock.calls.length).toBe(0);
    });
  });

  describe('切片 B：null 站探测退避', () => {
    it('null 站连不上 → 首轮探测后进入退避，第二轮不再 fetch', async () => {
      const site = await insertSite({ capability: null });
      await insertAccount(site.id);
      fetchHandler = () => { throw new Error('network down'); };
      await warm.runPerfWarmSweep({ nowMs: Date.now() });
      expect(fetchMock.mock.calls.length).toBe(1);
      // 退避窗口内再扫：探测步跳过。
      await warm.runPerfWarmSweep({ nowMs: Date.now() + 1000 });
      expect(fetchMock.mock.calls.length).toBe(1);
    });

    it('退避过期后恢复探测；拿到明确分类（none）后清除退避', async () => {
      const site = await insertSite({ capability: null });
      await insertAccount(site.id);
      fetchHandler = () => { throw new Error('network down'); };
      await warm.runPerfWarmSweep({ nowMs: Date.now() });
      expect(fetchMock.mock.calls.length).toBe(1);
      // 30min 后：再次探测；这次 404 → none，写列并清退避。
      fetchHandler = () => ({ status: 404, text: async () => '' });
      await warm.runPerfWarmSweep({ nowMs: Date.now() + 31 * 60_000 });
      expect(fetchMock.mock.calls.length).toBe(2);
      const siteRow = await db.select().from(schema.sites).where(eq(schema.sites.id, site.id)).get();
      expect((siteRow as { perfMetricsCapability: string }).perfMetricsCapability).toBe('none');
      // 再扫：none 不在探测步候选里，不再 fetch。
      await warm.runPerfWarmSweep({ nowMs: Date.now() + 32 * 60_000 });
      expect(fetchMock.mock.calls.length).toBe(2);
    });

    it('cred_invalid 不受退避影响：每轮仍重探', async () => {
      const site = await insertSite({ capability: 'cred_invalid' });
      await insertAccount(site.id);
      fetchHandler = () => { throw new Error('network down'); };
      await warm.runPerfWarmSweep({ nowMs: Date.now() });
      await warm.runPerfWarmSweep({ nowMs: Date.now() + 1000 });
      expect(fetchMock.mock.calls.length).toBe(2);
      void site;
    });
  });

  describe('切片 C：detail 每站裁剪', () => {
    it('单站 25 个模型 → detail 只热前 20（双窗 40）+ summary 2', async () => {
      const site = await insertSite({ capability: 'public' });
      const account = await insertAccount(site.id);
      for (let i = 1; i <= 25; i += 1) {
        await insertChannel(site.id, account.id, 'model-' + String(i).padStart(2, '0'));
      }
      config.perfWarmMaxDetailPerSite = 20;
      fetchHandler = () => jsonResponse(summaryBody);
      await warm.runPerfWarmSweep({ nowMs: Date.now() });
      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      const detailUrls = urls.filter((u) => u.includes('/api/perf-metrics?'));
      const summaryUrls = urls.filter((u) => u.includes('/api/perf-metrics/summary'));
      expect(summaryUrls).toHaveLength(2);
      expect(detailUrls).toHaveLength(40); // 20 模型 × 2 窗
      // 无用量记录（rankKey 恒空）→ 按通道数(全 1)→名字升序：保留 model-01..model-20。
      expect(detailUrls.some((u) => u.includes('model-21'))).toBe(false);
      expect(detailUrls.some((u) => u.includes('model-01'))).toBe(true);
      void site;
    });

    it('K=0 → 不裁剪（回退语义）', async () => {
      const site = await insertSite({ capability: 'public' });
      const account = await insertAccount(site.id);
      for (let i = 1; i <= 3; i += 1) {
        await insertChannel(site.id, account.id, 'model-' + i);
      }
      config.perfWarmMaxDetailPerSite = 0;
      fetchHandler = () => jsonResponse(summaryBody);
      await warm.runPerfWarmSweep({ nowMs: Date.now() });
      const detailUrls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/api/perf-metrics?'));
      expect(detailUrls).toHaveLength(6); // 3 模型 × 2 窗
      void site;
    });

    it('model_day_usage 有量 → 按近 N 天调用量降序保留', async () => {
      const site = await insertSite({ capability: 'public' });
      const account = await insertAccount(site.id);
      for (const model of ['cold', 'hot', 'warm']) {
        await insertChannel(site.id, account.id, model);
      }
      const { formatLocalDate } = await import('./localTimeService.js');
      const today = formatLocalDate(new Date());
      await db.insert(schema.modelDayUsage).values([
        { localDay: today, siteId: site.id, model: 'hot', totalCalls: 100 },
        { localDay: today, siteId: site.id, model: 'warm', totalCalls: 10 },
      ]).run();
      config.perfWarmMaxDetailPerSite = 2;
      fetchHandler = () => jsonResponse(summaryBody);
      await warm.runPerfWarmSweep({ nowMs: Date.now() });
      const detailUrls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/api/perf-metrics?'));
      expect(detailUrls.some((u) => u.includes('model=hot'))).toBe(true);
      expect(detailUrls.some((u) => u.includes('model=warm'))).toBe(true);
      expect(detailUrls.some((u) => u.includes('model=cold'))).toBe(false);
      expect(detailUrls).toHaveLength(4);
      void site;
    });
  });

  describe('切片 C：懒补拉每站并发帽', () => {
    it('同站超帽跳过、跨站互不影响、完成后可再触发', async () => {
      const siteA = await insertSite({ capability: 'public' });
      await insertAccount(siteA.id);
      const siteB = await insertSite({ capability: 'public' });
      await insertAccount(siteB.id);
      config.perfWarmLazyPerSite = 2;
      fetchHandler = () => jsonResponse(summaryBody);
      // 在途计数在 request 时同步 +1：同一 tick 内三次请求即可确定性触发超帽。
      expect(warm.requestPerfDetailWarm(siteA.id, 'ma-1')).toBe(true);
      expect(warm.requestPerfDetailWarm(siteA.id, 'ma-2')).toBe(true);
      // 第三个同站：超帽跳过。
      expect(warm.requestPerfDetailWarm(siteA.id, 'ma-3')).toBe(false);
      // 另一站不受影响。
      expect(warm.requestPerfDetailWarm(siteB.id, 'mb-1')).toBe(true);
      // 等任务收尾（两窗 + 计数递减）。
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 5));
      // 在途清零后可再触发。
      expect(warm.requestPerfDetailWarm(siteA.id, 'ma-3')).toBe(true);
    });
  });
});
