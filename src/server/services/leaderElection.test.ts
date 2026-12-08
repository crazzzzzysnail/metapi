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

  it('运行期换库后下一拍自动重绑并重新选主', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const configModule = await import('../config.js');
    const originalUrl = configModule.config.dbUrl;
    const onGain = vi.fn(async () => undefined);
    const onLoss = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain, onLoss, logger: silentLogger });
    expect(leaderElection.isLeader()).toBe(true);
    const acquireBefore = stub.acquireCalls;
    const releaseBefore = stub.releaseCalls;

    configModule.config.dbUrl = 'mysql://changed-at-runtime';
    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);

    expect(onLoss).toHaveBeenCalledTimes(1);
    expect(stub.releaseCalls).toBe(releaseBefore + 1);
    expect(stub.acquireCalls).toBe(acquireBefore + 1);
    expect(onGain).toHaveBeenCalledTimes(2);
    expect(leaderElection.isLeader()).toBe(true);
    configModule.config.dbUrl = originalUrl;
  });

  it('换库后抢不到锁时保持待命，且不重复回调 onLoss', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const configModule = await import('../config.js');
    const originalUrl = configModule.config.dbUrl;
    const onGain = vi.fn(async () => undefined);
    const onLoss = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain, onLoss, logger: silentLogger });
    expect(leaderElection.isLeader()).toBe(true);

    // 新库上已有他节点持锁：换库后必须降为待命。
    stub.acquireResult = false;
    configModule.config.dbUrl = 'mysql://other-node-holds-lock';
    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);

    expect(leaderElection.isLeader()).toBe(false);
    expect(leaderElection.isSchedulerRoleAllowed()).toBe(false);
    expect(onLoss).toHaveBeenCalledTimes(1);
    expect(onGain).toHaveBeenCalledTimes(1);
    configModule.config.dbUrl = originalUrl;
  });
  it('库未变化时续拍不触发重绑', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    await leaderElection.startLeaderElection({
      onGain: async () => undefined,
      onLoss: async () => undefined,
      logger: silentLogger,
    });
    const releaseBefore = stub.releaseCalls;
    const acquireBefore = stub.acquireCalls;
    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);
    expect(stub.releaseCalls).toBe(releaseBefore);
    expect(stub.acquireCalls).toBe(acquireBefore);
  });

  it('恒主模式下续拍也保持运行（sqlite 换库前无驱动不误重绑）', async () => {
    // 未注入驱动：本机恒为主；续拍自检在库未变化时保持空操作。
    leaderElection.__setLeaderElectionDriverForTests(null);
    const onGain = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain, onLoss: async () => undefined, logger: silentLogger });
    expect(leaderElection.isLeader()).toBe(true);
    expect(onGain).toHaveBeenCalledTimes(1);
    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);
    expect(onGain).toHaveBeenCalledTimes(1);
  });
  it('自检判 unreliable 时 auto 模式保持 leader（只告警）', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const configModule = await import('../config.js');
    const lockSelfCheck = await import('./lockSelfCheck.js');
    const originalMode = configModule.config.leaderLockMode;
    configModule.config.leaderLockMode = 'auto';
    // 先以 ok 升主（升主后会自动异步自检一次），再注入不可靠结果手动触发，避免时序竞态。
    lockSelfCheck.__setLockReliabilityForTests('ok');
    const onLoss = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain: async () => undefined, onLoss, logger: silentLogger });

    lockSelfCheck.__setLockReliabilityForTests('unreliable', '两连接同后端进程');
    await leaderElection.__leaderElectionInternalsForTests.verifyLockReliability(silentLogger);

    expect(leaderElection.isLeader()).toBe(true);
    expect(onLoss).not.toHaveBeenCalled();
    configModule.config.leaderLockMode = originalMode;
  });

  it('自检判 unreliable 时 strict 模式让出 leader 并回调 onLoss', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const configModule = await import('../config.js');
    const lockSelfCheck = await import('./lockSelfCheck.js');
    const originalMode = configModule.config.leaderLockMode;
    configModule.config.leaderLockMode = 'strict';
    lockSelfCheck.__setLockReliabilityForTests('ok');
    const onLoss = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain: async () => undefined, onLoss, logger: silentLogger });
    expect(leaderElection.isLeader()).toBe(true);

    lockSelfCheck.__setLockReliabilityForTests('unreliable', '两连接同后端进程');
    await leaderElection.__leaderElectionInternalsForTests.verifyLockReliability(silentLogger);

    expect(leaderElection.isLeader()).toBe(false);
    expect(onLoss).toHaveBeenCalledTimes(1);
    expect(leaderElection.isSchedulerRoleAllowed()).toBe(false);
    configModule.config.leaderLockMode = originalMode;
  });

  it('自检判 unknown 时放行（探针异常不得停掉调度）', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const configModule = await import('../config.js');
    const lockSelfCheck = await import('./lockSelfCheck.js');
    const originalMode = configModule.config.leaderLockMode;
    configModule.config.leaderLockMode = 'strict';
    lockSelfCheck.__setLockReliabilityForTests('ok');
    const onLoss = vi.fn(async () => undefined);
    await leaderElection.startLeaderElection({ onGain: async () => undefined, onLoss, logger: silentLogger });

    lockSelfCheck.__setLockReliabilityForTests('unknown', '端点不可达');
    await leaderElection.__leaderElectionInternalsForTests.verifyLockReliability(silentLogger);

    expect(leaderElection.isLeader()).toBe(true);
    expect(onLoss).not.toHaveBeenCalled();
    configModule.config.leaderLockMode = originalMode;
  });

  it('strict 让位后进入封禁窗口，期内续拍不再抢锁', async () => {
    const stub = createStubDriver({ acquireResult: true });
    leaderElection.__setLeaderElectionDriverForTests(asDriver(stub) as never);
    const configModule = await import('../config.js');
    const lockSelfCheck = await import('./lockSelfCheck.js');
    const originalMode = configModule.config.leaderLockMode;
    configModule.config.leaderLockMode = 'strict';
    lockSelfCheck.__setLockReliabilityForTests('ok');
    await leaderElection.startLeaderElection({ onGain: async () => undefined, onLoss: async () => undefined, logger: silentLogger });
    lockSelfCheck.__setLockReliabilityForTests('unreliable', '两连接同后端进程');
    await leaderElection.__leaderElectionInternalsForTests.verifyLockReliability(silentLogger);
    const acquireBefore = stub.acquireCalls;

    await leaderElection.__leaderElectionInternalsForTests.tick(silentLogger);

    expect(stub.acquireCalls).toBe(acquireBefore);
    expect(leaderElection.isLeader()).toBe(false);
    configModule.config.leaderLockMode = originalMode;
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
