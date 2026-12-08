import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('lockSelfCheck 判据归类', () => {
  let mod: typeof import('./lockSelfCheck.js');
  let dataDir = '';

  beforeAll(async () => {
    // 传递依赖会初始化 db 模块，先隔离数据目录避免触碰仓库 ./data。
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-lock-selfcheck-'));
    process.env.DATA_DIR = dataDir;
    mod = await import('./lockSelfCheck.js');
  });

  beforeEach(() => {
    mod.resetLockSelfCheck();
  });

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('任一判据阳性即判 unreliable，并在明细里点出命中的判据', () => {
    const verdict = mod.classifyLockCriteria([
      { name: '会话状态跨事务存活', hit: false },
      { name: '两连接同后端进程', hit: true },
      { name: '同键双连接均抢锁成功', hit: null },
    ]);
    expect(verdict.result).toBe('unreliable');
    expect(verdict.detail).toContain('两连接同后端进程');
  });

  it('有结论且全为阴性时判 ok', () => {
    const verdict = mod.classifyLockCriteria([
      { name: '会话状态跨事务存活', hit: false },
      { name: '两连接同后端进程', hit: false },
      { name: '同键双连接均抢锁成功', hit: false },
    ]);
    expect(verdict.result).toBe('ok');
    expect(verdict.detail).toBe('');
  });

  it('部分判据无结论但其余阴性时仍判 ok（不因单条失败误报）', () => {
    const verdict = mod.classifyLockCriteria([
      { name: '会话状态跨事务存活', hit: null },
      { name: '两连接同后端进程', hit: false },
    ]);
    expect(verdict.result).toBe('ok');
  });

  it('全部判据无结论时判 unknown（放行，不阻断调度）', () => {
    const verdict = mod.classifyLockCriteria([
      { name: '会话状态跨事务存活', hit: null },
      { name: '两连接同后端进程', hit: null },
    ]);
    expect(verdict.result).toBe('unknown');
    expect(verdict.detail).not.toBe('');
  });

  it('空判据列表按 unknown 处理', () => {
    expect(mod.classifyLockCriteria([]).result).toBe('unknown');
  });

  it('sqlite 方言下不建任何连接，直接返回 unknown', async () => {
    // 测试环境 DATA_DIR 隔离后方言为 sqlite：自检必须短路，不能尝试连库。
    const result = await mod.runLockSelfCheckOnce({ force: true });
    expect(result).toBe('unknown');
  });

  it('已判定后重复调用返回缓存，force 可重新判定', async () => {
    mod.__setLockReliabilityForTests('unreliable', '两连接同后端进程');
    expect(await mod.runLockSelfCheckOnce()).toBe('unreliable');
    expect(mod.getLockReliabilityDetail()).toContain('两连接同后端进程');

    mod.resetLockSelfCheck();
    expect(mod.getLockReliability()).toBe('unknown');
    expect(mod.getLockReliabilityDetail()).toBe('');
  });
});
