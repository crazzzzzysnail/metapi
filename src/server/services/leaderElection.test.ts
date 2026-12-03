import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type StubDriver = {
  kind: 'mysql' | 'postgres';
  acquireResult: boolean;
  probeThrows: boolean;
  releaseCalls: number;
  acquireCalls: number;
  probeCalls: number;
};

function createStubDriver(overrides: Partial<{ acquireResult: boolean; probeThrows: boolean }> = {}): StubDriver {
  return {
    kind: 'mysql',
    acquireResult: overrides.acquireResult ?? true,
    probeThrows: overrides.probeThrows ?? false,
    releaseCalls: 0,
    acquireCalls: 0,
    probeCalls: 0,
  };
}

function asDriver(stub: StubDriver) {
  return {
    kind: stub.kind,
    async tryAcquire() {
      stub.acquireCalls += 1;
      return stub.acquireResult;
    },
    async probe() {
      stub.probeCalls += 1;
      if (stub.probeThrows) throw new Error('stub probe failure');
    },
    async release() {
      stub.releaseCalls += 1;
    },
  };
}

describe('leaderElection state machine', () => {
  let leaderElection: typeof import('./leaderElection.js');
  let dataDir = '';

  beforeAll(async () => {
    // 传递依赖会初始化 db 模块，先把数据目录隔离到临时路径，避免触碰仓库 ./data。
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-leader-election-'));
    process.env.DATA_DIR = dataDir;
    leaderElection = await import('./leaderElection.js');
  });

  beforeEach(() => {
    leaderElection.__resetLeaderElectionForTests();
  });

  afterEach(() => {
    leaderElection.__resetLeaderElectionForTests();
  });

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const silentLogger = { log: () => undefined, warn: () => undefined };

  it('抢到锁时升主并回调 onGain', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const onGain = vi.fn(async () => undefined);
    const onLoss = vi.fn(async () => undefined);

    const started = await leaderElection.startLeaderElection({ onGain, onLoss, logger: silentLogger });

    expect(started).toBe(true);
    expect(stub.acquireCalls).toBe(1);
    expect(onGain).toHaveBeenCalledTimes(1);
    expect(onLoss).not.toHaveBeenCalled();
    expect(leaderElection.isLeader()).toBe(true);
    expect(leaderElection.isSchedulerRoleAllowed()).toBe(true);
  });

  it('抢不到锁时保持待命，不回调 onGain', async () => {
    const stub = createStubDriver({ acquireResult: false });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const onGain = vi.fn(async () => undefined);

    await leaderElection.startLeaderElection({ onGain, onLoss: async () => undefined, logger: silentLogger });

    expect(onGain).not.toHaveBeenCalled();
    expect(leaderElection.isLeader()).toBe(false);
    // 待命节点未选主前允许装载调度器（选举未生效时不设限）——首拍后进入选举态即受限。
    expect(leaderElection.isSchedulerRoleAllowed()).toBe(false);
  });

  it('持锁探活失败时降主、释放并回调 onLoss', async () => {
    const stub = createStubDriver({ acquireResult: true, probeThrows: false });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const onGain = vi.fn(async () => undefined);
    const onLoss = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain, onLoss, logger: silentLogger });
    expect(leaderElection.isLeader()).toBe(true);

    // 下一拍连接故障：probe 抛错模拟 DB 断连。
    stub.probeThrows = true;
    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);

    expect(onLoss).toHaveBeenCalledTimes(1);
    expect(stub.releaseCalls).toBe(1);
    expect(leaderElection.isLeader()).toBe(false);
  });

  it('降主后下一拍可重新抢锁升主', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const onGain = vi.fn(async () => undefined);
    const onLoss = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain, onLoss, logger: silentLogger });

    stub.probeThrows = true;
    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);
    expect(leaderElection.isLeader()).toBe(false);

    stub.probeThrows = false;
    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);
    expect(leaderElection.isLeader()).toBe(true);
    expect(onGain).toHaveBeenCalledTimes(2);
    // 重抢成功后必须仍持锁（release 只发生在降主拍）。
    expect(stub.releaseCalls).toBe(1);
  });

  it('停机释放锁并清除领导状态', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    await leaderElection.startLeaderElection({
      onGain: async () => undefined,
      onLoss: async () => undefined,
      logger: silentLogger,
    });

    await leaderElection.stopLeaderElection();

    expect(stub.releaseCalls).toBe(1);
    expect(leaderElection.isLeader()).toBe(false);
  });
});
