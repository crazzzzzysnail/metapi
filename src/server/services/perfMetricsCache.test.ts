import { describe, expect, it, beforeEach } from 'vitest';
import {
  PERF_DATA_TTL_MS,
  PERF_FAILURE_BACKOFF_MS,
  PERF_HOURS,
  PERF_STALE_MAX_AGE_MS,
  __resetPerfMetricsCacheForTests,
  capDetailTasksPerSite,
  classifyPerfCacheAge,
  clearPerfProbeBackoff,
  computePerfHotSet,
  hasAnyFreshPerfCache,
  hasRecentPerfHttpRead,
  inPerfProbeBackoff,
  markPerfHttpRead,
  markPerfProbeBackoff,
  perfDetailCacheKey,
  perfRankKey,
  perfSummaryCacheKey,
  pickPerfGroupEntry,
  pickPerfModelEntry,
  requestPerfWarmWake,
  setPerfWarmWakeHandler,
  shouldWarmTask,
  storePerfDetail,
  type PerfWarmTask,
} from './perfMetricsCache.js';

/**
 * 预热缓存纯逻辑单测（S2.5-7）。
 * 重点验 L7（集合类改动必须验输出不变式）：热集是"去重 + 交叉积"，
 * 必须钉住「同一(site,model)多通道只产一份 detail」「能力站才产 summary」「空白模型丢弃」。
 */

const HOUR = 60 * 60_000;

describe('computePerfHotSet（热集计算，L7 集合运算）', () => {
  it('每能力站产 summary 双窗、每去重(site,model)产 detail 双窗', () => {
    const tasks = computePerfHotSet([1, 2], [
      { siteId: 1, model: 'gpt-4o' },
      { siteId: 1, model: 'gpt-4o' }, // 重复通道
      { siteId: 1, model: 'claude-x' },
      { siteId: 2, model: 'gpt-4o' },
    ]);
    // summary: 2 站 × 2 窗 = 4；detail: 去重后 (1,gpt-4o)(1,claude-x)(2,gpt-4o)=3 组 × 2 窗 = 6。
    expect(tasks.filter((t) => t.kind === 'summary')).toHaveLength(4);
    expect(tasks.filter((t) => t.kind === 'detail')).toHaveLength(6);
  });

  it('同一 (site,model) 多通道只产一份 detail（去重不变式）', () => {
    const tasks = computePerfHotSet([], [
      { siteId: 1, model: 'gpt-4o' },
      { siteId: 1, model: 'GPT-4O' }, // 大小写不同 = 同一模型（归一后去重）
      { siteId: 1, model: 'gpt-4o ' }, // 尾空格 = 同一
    ]);
    const detail = tasks.filter((t) => t.kind === 'detail');
    expect(detail).toHaveLength(PERF_HOURS.length); // 只 24h/1h 两条，不重复
  });

  it('空白模型丢弃，但仍产 summary；空输入产出空集', () => {
    const tasks = computePerfHotSet([1], [{ siteId: 1, model: '   ' }, { siteId: 1, model: '' }]);
    expect(tasks.every((t) => t.kind === 'summary')).toBe(true);
    expect(tasks).toHaveLength(PERF_HOURS.length);
    expect(computePerfHotSet([], [])).toEqual([]);
  });

  it('summary 任务 model 恒为 null，detail 带归一前原样 model', () => {
    const tasks = computePerfHotSet([1], [{ siteId: 1, model: 'DeepSeek-V4' }]);
    const summary = tasks.find((t) => t.kind === 'summary');
    const detail = tasks.find((t) => t.kind === 'detail');
    expect(summary?.model).toBeNull();
    expect(detail?.model).toBe('DeepSeek-V4');
  });
});

describe('缓存键归一（大小写不敏感对齐 perf，禁模糊）', () => {
  it('detail 键大小写/空白无关', () => {
    expect(perfDetailCacheKey(1, 'GPT-4o', 24)).toBe(perfDetailCacheKey(1, ' gpt-4O ', 24));
  });
  it('summary 键带 hours', () => {
    expect(perfSummaryCacheKey(1, 24)).not.toBe(perfSummaryCacheKey(1, 1));
  });
});

describe('shouldWarmTask（新鲜期 + 失败退避）', () => {
  const now = 1_000_000_000_000;
  it('无缓存 → 需要拉', () => {
    expect(shouldWarmTask({ kind: 'summary', siteId: 1, model: null, hours: 24 }, {}, now)).toBe(true);
  });
  it('新鲜期内 → 不拉', () => {
    expect(shouldWarmTask({ kind: 'summary', siteId: 1, model: null, hours: 24 }, { capturedAt: now - 1000 }, now)).toBe(false);
  });
  it('过新鲜期且无失败 → 拉', () => {
    expect(shouldWarmTask({ kind: 'summary', siteId: 1, model: null, hours: 24 }, { capturedAt: now - PERF_DATA_TTL_MS - 1 }, now)).toBe(true);
  });
  it('过新鲜期但在失败退避(60s)内 → 不拉', () => {
    expect(shouldWarmTask(
      { kind: 'summary', siteId: 1, model: null, hours: 24 },
      { capturedAt: now - PERF_DATA_TTL_MS - 1, lastFailureAt: now - PERF_FAILURE_BACKOFF_MS / 2 },
      now,
    )).toBe(false);
  });
  it('过新鲜期且退避已过 → 拉', () => {
    expect(shouldWarmTask(
      { kind: 'summary', siteId: 1, model: null, hours: 24 },
      { capturedAt: now - PERF_DATA_TTL_MS - 1, lastFailureAt: now - PERF_FAILURE_BACKOFF_MS - 1 },
      now,
    )).toBe(true);
  });
});

describe('classifyPerfCacheAge（stale 24h 窗口）', () => {
  const now = 100 * HOUR;
  it('缺失 capturedAt → expired', () => {
    expect(classifyPerfCacheAge(undefined, now)).toBe('expired');
  });
  it('新鲜期内 → fresh', () => {
    expect(classifyPerfCacheAge(now - 60_000, now)).toBe('fresh'); // 1min < 5min TTL
  });
  it('超新鲜但 ≤24h → stale（供旧值 + 标截至）', () => {
    expect(classifyPerfCacheAge(now - 3 * HOUR, now)).toBe('stale');
    expect(classifyPerfCacheAge(now - PERF_STALE_MAX_AGE_MS, now)).toBe('stale');
  });
  it('> 24h → expired（转未公示，不无限供旧值）', () => {
    expect(classifyPerfCacheAge(now - PERF_STALE_MAX_AGE_MS - 1, now)).toBe('expired');
  });
});

describe('pickPerfModelEntry / pickPerfGroupEntry（结构性选取，不做数值判定）', () => {
  it('按 model_name 精确(大小写无关)命中，原样返回条目', () => {
    const models = [
      { model_name: 'GPT-4o', avg_tps: 3_000_000, success_rate: 0 },
      { model_name: 'other', avg_tps: 1 },
    ];
    const hit = pickPerfModelEntry(models, 'gpt-4o') as { avg_tps: number };
    // 数值原样透传（3 百万不在这儿判存疑——那属 web perfMetricsValue）。
    expect(hit?.avg_tps).toBe(3_000_000);
  });
  it('挑不到 → null（不回退）', () => {
    expect(pickPerfModelEntry([], 'x')).toBeNull();
    expect(pickPerfModelEntry([{ model_name: 'a' }], 'b')).toBeNull();
  });
  it('分组按 group 名大小写无关命中', () => {
    const data = { groups: [{ group: '组甲', success_rate: 99 }, { group: 'default', success_rate: 50 }] };
    expect((pickPerfGroupEntry(data, '组甲') as { success_rate: number }).success_rate).toBe(99);
  });
  it('groups 缺失/非数组 → null；空组名 → null', () => {
    expect(pickPerfGroupEntry({ }, 'x')).toBeNull();
    expect(pickPerfGroupEntry({ groups: 'notarray' }, 'x')).toBeNull();
    expect(pickPerfGroupEntry({ groups: [{ group: 'a' }] }, '  ')).toBeNull();
  });
});

/* ------------------------------------------------------------------ *
 * 空闲流量优化 A/B/C 的纯层单测
 * ------------------------------------------------------------------ */

beforeEach(() => {
  __resetPerfMetricsCacheForTests();
  setPerfWarmWakeHandler(null);
});

describe('capDetailTasksPerSite（切片 C：每站 detail 封顶）', () => {
  const buildTasks = (siteModels: Record<number, string[]>): PerfWarmTask[] => {
    const tasks: PerfWarmTask[] = [];
    for (const [siteIdRaw, models] of Object.entries(siteModels)) {
      const siteId = Number(siteIdRaw);
      for (const hours of PERF_HOURS) {
        tasks.push({ kind: 'summary', siteId, model: null, hours });
      }
      for (const model of models) {
        for (const hours of PERF_HOURS) {
          tasks.push({ kind: 'detail', siteId, model, hours });
        }
      }
    }
    return tasks;
  };
  const detailModelsOf = (tasks: PerfWarmTask[], siteId: number): string[] =>
    [...new Set(tasks.filter((t) => t.kind === 'detail' && t.siteId === siteId).map((t) => t.model as string))];

  it('K<=0 → 不裁剪（原样返回）', () => {
    const tasks = buildTasks({ 1: ['a', 'b', 'c'] });
    expect(capDetailTasksPerSite(tasks, new Map(), undefined, 0)).toBe(tasks);
    expect(capDetailTasksPerSite(tasks, new Map(), undefined, -1)).toBe(tasks);
  });

  it('每站独立封顶，summary 不受影响', () => {
    const tasks = buildTasks({ 1: ['a', 'b', 'c'], 2: ['x', 'y'] });
    const capped = capDetailTasksPerSite(tasks, new Map(), undefined, 2);
    expect(detailModelsOf(capped, 1)).toHaveLength(2);
    expect(detailModelsOf(capped, 2)).toHaveLength(2); // 只有 2 个模型 < K 的部分全留
    expect(capped.filter((t) => t.kind === 'summary')).toHaveLength(4);
  });

  it('某站模型数 < K → 全留', () => {
    const tasks = buildTasks({ 1: ['a', 'b'] });
    const capped = capDetailTasksPerSite(tasks, new Map(), undefined, 20);
    expect(detailModelsOf(capped, 1)).toEqual(['a', 'b']);
    expect(capped).toHaveLength(tasks.length);
  });

  it('按用量降序保留；同量按 tieBreak 通道数降序', () => {
    const tasks = buildTasks({ 7: ['hot', 'warm', 'cold', 'idle'] });
    const rank = new Map([
      [perfRankKey(7, 'hot'), 100],
      [perfRankKey(7, 'warm'), 50],
      [perfRankKey(7, 'cold'), 50], // 与 warm 同量
      // idle 无键 = 0
    ]);
    const tie = new Map([[perfRankKey(7, 'cold'), 5]]); // cold 通道数更多
    const capped = capDetailTasksPerSite(tasks, rank, tie, 2);
    expect(detailModelsOf(capped, 7)).toEqual(['hot', 'cold']);
  });

  it('rankKey 全空（低流量部署主路径）→ 退化为通道数→名字序', () => {
    const tasks = buildTasks({ 3: ['zeta', 'alpha', 'mid'] });
    const tie = new Map([
      [perfRankKey(3, 'mid'), 2],
      [perfRankKey(3, 'zeta'), 1],
      [perfRankKey(3, 'alpha'), 1],
    ]);
    const capped = capDetailTasksPerSite(tasks, new Map(), tie, 2);
    // 保留集合 = {mid(通道数最多), alpha(zeta/alpha 同通道数按名字升序取 alpha)}；返回顺序保持输入序。
    expect(detailModelsOf(capped, 3).slice().sort()).toEqual(['alpha', 'mid']);
  });

  it('双窗同进同出：保留模型的 24h/1h 两条都在，裁掉的都不在', () => {
    const tasks = buildTasks({ 5: ['a', 'b'] });
    const capped = capDetailTasksPerSite(tasks, new Map([[perfRankKey(5, 'a'), 1]]), undefined, 1);
    const keptA = capped.filter((t) => t.kind === 'detail' && t.model === 'a');
    const keptB = capped.filter((t) => t.kind === 'detail' && t.model === 'b');
    expect(keptA).toHaveLength(PERF_HOURS.length);
    expect(keptB).toHaveLength(0);
  });

  it('输入顺序无关（可重放）：乱序任务产出同一保留集合', () => {
    const tasks = buildTasks({ 9: ['m1', 'm2', 'm3', 'm4'] });
    const shuffled = [...tasks].reverse();
    const rank = new Map([
      [perfRankKey(9, 'm1'), 4],
      [perfRankKey(9, 'm2'), 3],
      [perfRankKey(9, 'm3'), 2],
      [perfRankKey(9, 'm4'), 1],
    ]);
    const a = capDetailTasksPerSite(tasks, rank, undefined, 2);
    const b = capDetailTasksPerSite(shuffled, rank, undefined, 2);
    expect(detailModelsOf(a, 9).sort()).toEqual(detailModelsOf(b, 9).sort());
    expect(new Set(detailModelsOf(a, 9))).toEqual(new Set(['m1', 'm2']));
  });
});

describe('读者门控（切片 A：读窗登记）', () => {
  const now = 2_000_000_000_000;
  it('未登记 → 假；登记后窗内真、超窗假', () => {
    expect(hasRecentPerfHttpRead('models-marketplace', now, 300_000)).toBe(false);
    markPerfHttpRead('models-marketplace', now);
    expect(hasRecentPerfHttpRead('models-marketplace', now + 299_999, 300_000)).toBe(true);
    expect(hasRecentPerfHttpRead('models-marketplace', now + 300_001, 300_000)).toBe(false);
  });

  it('命名空间隔离：一个登记不满足另一个', () => {
    markPerfHttpRead('channel-perf', now);
    expect(hasRecentPerfHttpRead('models-marketplace', now + 1000, 300_000)).toBe(false);
    expect(hasRecentPerfHttpRead('channel-perf', now + 1000, 300_000)).toBe(true);
  });

  it('hasAnyFreshPerfCache：无存储/过期假、新鲜真', () => {
    expect(hasAnyFreshPerfCache(now)).toBe(false);
    storePerfDetail(1, 'm', 24, {}, now - PERF_DATA_TTL_MS - 1);
    expect(hasAnyFreshPerfCache(now)).toBe(false);
    storePerfDetail(1, 'm', 1, {}, now - 1000);
    expect(hasAnyFreshPerfCache(now)).toBe(true);
  });

  it('唤醒回调：登记后 request 触发、置空后不触发', () => {
    let fired = 0;
    setPerfWarmWakeHandler(() => { fired += 1; });
    requestPerfWarmWake();
    expect(fired).toBe(1);
    setPerfWarmWakeHandler(null);
    requestPerfWarmWake();
    expect(fired).toBe(1);
  });
});

describe('探测退避（切片 B：null 站退避）', () => {
  const now = 3_000_000_000_000;
  it('登记后窗内命中、超窗放行并自清', () => {
    markPerfProbeBackoff(42, now, 60_000);
    expect(inPerfProbeBackoff(42, now + 59_999)).toBe(true);
    expect(inPerfProbeBackoff(42, now + 60_001)).toBe(false);
    expect(inPerfProbeBackoff(42, now + 60_002)).toBe(false); // 已清
  });
  it('backoffMs<=0 不登记（env 调 0 = 关闭退避）', () => {
    markPerfProbeBackoff(43, now, 0);
    expect(inPerfProbeBackoff(43, now)).toBe(false);
  });
  it('clear 后立即放行', () => {
    markPerfProbeBackoff(44, now, 60_000);
    clearPerfProbeBackoff(44);
    expect(inPerfProbeBackoff(44, now)).toBe(false);
  });
  it('按站隔离', () => {
    markPerfProbeBackoff(45, now, 60_000);
    expect(inPerfProbeBackoff(46, now)).toBe(false);
  });
});
