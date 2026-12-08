import mysql from 'mysql2/promise';
import pg from 'pg';
import { config } from '../config.js';
import { runtimeDbDialect } from '../db/index.js';
import { resolveDbSsl, stripMysqlSslParams } from '../db/sslOptions.js';
import { getLockReliability, resetLockSelfCheck, runLockSelfCheckOnce } from './lockSelfCheck.js';

/**
 * 主备选主：基于数据库会话锁的调度器门控。
 * - mysql：GET_LOCK(name,0) / RELEASE_LOCK(name)，字符串锁名。
 * - postgres：pg_try_advisory_lock(key) / pg_advisory_unlock(key)，bigint 锁键。
 * - sqlite 或 LEADER_LOCK_MODE=off：本机恒为主。
 * 会话锁绑定专用连接：进程存活期间持有，连接断开即自动释放，因此不做主动抢占。
 */

const LEADER_LOCK_NAME = 'metapi:scheduler:leader';
/** PG advisory lock 的固定 bigint 键：所有节点同版本部署时天然一致，不可改动。 */
const LEADER_LOCK_KEY_PG = 72_450_049_113;
const LEADER_RENEW_INTERVAL_MS = 15_000;

type LeaderLogger = {
  log: (message: string) => void;
  warn: (message: string) => void;
};

const defaultLogger: LeaderLogger = {
  log: (message) => console.log(`[Leader] ${message}`),
  warn: (message) => console.warn(`[Leader] ${message}`),
};

interface SessionLockDriver {
  readonly kind: 'mysql' | 'postgres';
  tryAcquire(): Promise<boolean>;
  probe(): Promise<void>;
  release(): Promise<void>;
}

export interface LeaderElectionOptions {
  onGain: () => Promise<void> | void;
  onLoss: () => Promise<void> | void;
  logger?: LeaderLogger;
}

type LeaderBinding = {
  url: string;
  dialect: string;
  mode: string;
};

let leaderTimer: ReturnType<typeof setInterval> | null = null;
let driver: SessionLockDriver | null = null;
/** strict 模式下自检失败后的重试间隔。 */
const LOCK_SELF_CHECK_RETRY_MS = 5 * 60_000;

/** 当前选主所绑定的库与模式快照；与现值不符即说明运行期换过库。 */
let binding: LeaderBinding | null = null;
/** strict 模式下自检判不可靠后的静默期：期内不抢锁，到期重试，避免 15s 级反复启停调度器。 */
let selfCheckBlockedUntil = 0;
/** 驱动工厂：生产用选主判定 + 方言构造，测试可注入桩驱动。 */
let driverFactory: () => SessionLockDriver | null = () => (isLeaderModeEnabled() ? buildDriver() : null);
let leaderHeld = false;
let electionStarted = false;
let transitioning = false;
let activeOptions: LeaderElectionOptions | null = null;

function buildMysqlDriver(): SessionLockDriver {
  let connection: mysql.Connection | null = null;
  // 快照连接串：运行期换库后本驱动若重连，仍须落在建锁当时的库上，
  // 否则会出现「自认为持旧库锁、实际连到新库」的错配。
  const boundUrl = config.dbUrl;
  return {
    kind: 'mysql',
    async tryAcquire() {
      if (!connection) {
        const conn = await mysql.createConnection({
          uri: stripMysqlSslParams(boundUrl),
          ssl: resolveDbSsl('mysql', boundUrl, config.dbSsl).ssl,
        });
        conn.on('error', () => {
          // 连接已坏：丢弃引用，下一拍 tryAcquire 重连；不在此处 end（坏连接上必失败）。
          if (connection === conn) connection = null;
          conn.destroy();
        });
        connection = conn;
      }
      const [rows] = await connection.query('SELECT GET_LOCK(?, 0) AS acquired', [LEADER_LOCK_NAME]);
      const first = Array.isArray(rows) ? (rows[0] as { acquired?: unknown } | undefined) : undefined;
      return Number(first?.acquired) === 1;
    },
    async probe() {
      if (!connection) throw new Error('mysql leader connection lost');
      // 自证：确认锁仍由本会话持有，而非仅连接可达（池化或中间层可能在连接存活时回收会话锁）。
      const [rows] = await connection.query('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS held', [LEADER_LOCK_NAME]);
      const first = Array.isArray(rows) ? (rows[0] as { held?: unknown } | undefined) : undefined;
      if (Number(first?.held) !== 1) throw new Error('mysql leader lock not held by this session');
    },
    async release() {
      if (!connection) return;
      try {
        await connection.query('SELECT RELEASE_LOCK(?)', [LEADER_LOCK_NAME]);
      } finally {
        const conn = connection;
        connection = null;
        await conn.end().catch(() => undefined);
      }
    },
  };
}

function buildPostgresDriver(): SessionLockDriver {
  let client: pg.PoolClient | null = null;
  let owningPool: pg.Pool | null = null;
  // 同 mysql 驱动：连接串取快照值。
  const boundUrl = config.dbUrl;
  return {
    kind: 'postgres',
    async tryAcquire() {
      if (!client) {
        // 独立 Pool（max=1）仅为借出专属连接；该 client 在持锁期间不 release，
        // advisory lock 是会话级，连接被别的会话复用会串锁。释放时统一交还并 end 掉池。
        const pool = new pg.Pool({
          connectionString: boundUrl,
          max: 1,
          ssl: resolveDbSsl('postgres', boundUrl, config.dbSsl).ssl,
        });
        const acquired = await pool.connect();
        acquired.on('error', () => {
          // client 已不可用：交还引用并终止其池；下一拍重建。pg 在 error 后自行移出池。
          if (client === acquired) client = null;
          void pool.end().catch(() => undefined);
        });
        client = acquired;
        owningPool = pool;
      }
      const result = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [String(LEADER_LOCK_KEY_PG)]);
      return result.rows?.[0]?.acquired === true;
    },
    async probe() {
      if (!client) throw new Error('postgres leader client lost');
      // 自证：advisory 锁须仍挂在本会话后端进程上。事务级 pooler 会在连接存活时回收会话锁，
      // 故查 pg_locks 而非 SELECT 1；键按 (classid<<32)|objid 重组回 64 位整键比对。
      const result = await client.query(
        `SELECT (SELECT count(*) FROM pg_locks
                 WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()
                   AND (classid::bigint << 32) | objid::bigint = $1::bigint) > 0 AS held`,
        [String(LEADER_LOCK_KEY_PG)],
      );
      if (result.rows?.[0]?.held !== true) throw new Error('postgres leader lock not held by this session');
    },
    async release() {
      if (!owningPool || !client) return;
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [String(LEADER_LOCK_KEY_PG)]);
      } finally {
        const conn = client;
        const pool = owningPool;
        client = null;
        owningPool = null;
        conn.release();
        await pool.end().catch(() => undefined);
      }
    },
  };
}

function buildDriver(): SessionLockDriver | null {
  if (runtimeDbDialect === 'mysql') return buildMysqlDriver();
  if (runtimeDbDialect === 'postgres') return buildPostgresDriver();
  return null;
}

function isLeaderModeEnabled(): boolean {
  if (config.leaderLockMode === 'off') return false;
  return runtimeDbDialect === 'mysql' || runtimeDbDialect === 'postgres';
}

function stopRenewLoop() {
  if (leaderTimer) {
    clearInterval(leaderTimer);
    leaderTimer = null;
  }
}

function startRenewLoop(logger: LeaderLogger) {
  stopRenewLoop();
  leaderTimer = setInterval(() => {
    void tick(logger);
  }, LEADER_RENEW_INTERVAL_MS);
  (leaderTimer as unknown as { unref?: () => void }).unref?.();
}

async function transitionToLeader(logger: LeaderLogger): Promise<void> {
  leaderHeld = true;
  logger.log(`acquired leadership via ${runtimeDbDialect} session lock`);
  await activeOptions?.onGain();
  // 不阻塞启动：升主后才探测端点是否真互斥（follower 无从判断也无需探测）。
  void verifyLockReliability(logger).catch(() => undefined);
}

/**
 * 启动互斥自检的处置：auto 只告警；strict 下判定不可靠即让出 leader，避免双主双跑调度。
 * unknown（探针异常/超时）一律放行——冷启动抖动不应停掉单机调度。
 */
async function verifyLockReliability(logger: LeaderLogger): Promise<void> {
  let result;
  try {
    result = await runLockSelfCheckOnce();
  } catch {
    return;
  }
  if (result !== 'unreliable') return;
  if (config.leaderLockMode !== 'strict') {
    logger.warn('lock self-check: 当前端点无法保证会话锁互斥，多节点会双主；建议改用 direct 端点（LEADER_LOCK_MODE=auto 仅告警）');
    return;
  }
  if (!leaderHeld) return;
  leaderHeld = false;
  // 保留驱动并进入封禁窗口：到期后由续拍重试，端点修好后能自动恢复。
  selfCheckBlockedUntil = Date.now() + LOCK_SELF_CHECK_RETRY_MS;
  logger.warn(`lock self-check failed (strict): 端点会话锁不互斥，让出 leader 并停止调度器（${Math.round(LOCK_SELF_CHECK_RETRY_MS / 60000)} 分钟后重试）`);
  try {
    await activeOptions?.onLoss();
  } catch {
    // 停调度失败不阻断让位。
  }
}

async function transitionToFollower(reason: string, logger: LeaderLogger): Promise<void> {
  leaderHeld = false;
  logger.warn(`leadership lost: ${reason}`);
  await activeOptions?.onLoss();
}

/**
 * 运行期换库自检：会话锁绑的是建驱动当时那条专用连接，换库后旧锁属于旧库，
 * 继续持有会让本节点在新库上无锁自称 leader，与新库上的其它节点构成双主。
 * 绑定快照与当前库/模式不符时：放旧锁、停调度，再按新库重新选主。
 */
async function rebindIfRuntimeDbChanged(logger: LeaderLogger): Promise<void> {
  const nextBinding: LeaderBinding = { url: config.dbUrl, dialect: runtimeDbDialect, mode: config.leaderLockMode };
  if (binding && binding.url === nextBinding.url && binding.dialect === nextBinding.dialect && binding.mode === nextBinding.mode) return;
  const wasHeld = leaderHeld;
  if (wasHeld) {
    // 先摘状态再放锁：onLoss 若抛错，此刻已是 follower，不会因异常中断而残留 leader。
    leaderHeld = false;
    logger.warn('leadership released: runtime database switched');
    try {
      await activeOptions?.onLoss();
    } catch {
      // 停调度失败不阻断重绑：换库后按新库重新装载。
    }
  }
  await releaseDriverQuietly();
  binding = nextBinding;
  resetLockSelfCheck();
  selfCheckBlockedUntil = 0;
  const next = driverFactory();
  if (!next) {
    // 新库或 off 模式不需要选主：本机直接恒为主。
    if (!leaderHeld) {
      leaderHeld = true;
      logger.log(`leaderless mode after runtime db switch (${runtimeDbDialect}, LEADER_LOCK_MODE=${config.leaderLockMode}): running schedulers locally`);
      await activeOptions?.onGain();
    }
    return;
  }
  driver = next;
  if (await next.tryAcquire()) {
    await transitionToLeader(logger);
    return;
  }
  // 抢不到锁即待命：若此前在跑调度，上面的 onLoss 已停过，不重复回调。
  leaderHeld = false;
  logger.log(`leadership not regained after runtime db switch (${runtimeDbDialect}): standing by`);
}
/** 单拍：先做换库自检；未持有则尝试抢占；已持有则探活自证，失败视为失去锁。 */
async function tick(logger: LeaderLogger): Promise<void> {
  if (transitioning) return;
  transitioning = true;
  try {
    await rebindIfRuntimeDbChanged(logger);
    if (selfCheckBlockedUntil > 0) {
      if (Date.now() < selfCheckBlockedUntil) return;
      // 封禁到期先复核：仍不可靠则继续封禁，避免「抢到锁又立刻让位」造成调度器反复启停。
      if (await runLockSelfCheckOnce({ force: true }) === 'unreliable') {
        selfCheckBlockedUntil = Date.now() + LOCK_SELF_CHECK_RETRY_MS;
        return;
      }
      selfCheckBlockedUntil = 0;
    }
    const activeDriver = driver;
    if (!activeDriver) return;
    if (!leaderHeld) {
      const acquired = await activeDriver.tryAcquire();
      if (acquired) {
        await transitionToLeader(logger);
      }
      return;
    }
    await activeDriver.probe();
  } catch (error) {
    const message = (error as Error)?.message || 'unknown error';
    // 连接或锁异常：按失去领导处理。driver 闭包保留（内部连接引用已由 error 事件清空），
    // 下一拍 tryAcquire 会自动重连再抢；若此处置空 driver，本节点将永远无法重新升主。
    if (leaderHeld) {
      await transitionToFollower(message, logger).catch(() => undefined);
      try {
        await driver?.release();
      } catch {
        // 释放失败说明会话已断，锁随会话消失。
      }
    }
    logger.warn(`tick failed: ${message}`);
  } finally {
    transitioning = false;
  }
}

async function releaseDriverQuietly(): Promise<void> {
  const activeDriver = driver;
  driver = null;
  if (!activeDriver) return;
  try {
    await activeDriver.release();
  } catch {
    // 释放失败说明连接已断，锁随会话消失，无需重试。
  }
}

/**
 * 本机是否应当运行后台调度器：选主未启用（sqlite/off/未初始化）时恒为真，
 * 启用后仅 leader 为真。设置热更类入口用它拒绝在非 leader 上重建 cron。
 */
export function isSchedulerRoleAllowed(): boolean {
  return !electionStarted || leaderHeld;
}

/**
 * 启动选主循环。非 mysql/postgres 方言或 off 模式：本机直接恒为主，立即 onGain。
 * 返回是否启用了真正的选主。
 */
export async function startLeaderElection(options: LeaderElectionOptions): Promise<boolean> {
  const logger = options.logger ?? defaultLogger;
  activeOptions = options;
  electionStarted = true;

  binding = { url: config.dbUrl, dialect: runtimeDbDialect, mode: config.leaderLockMode };
  if (!driver) driver = driverFactory();
  if (!driver) {
    // 本机恒为主：仍需续拍，运行期切到 mysql/postgres 后由自检进入选主。
    if (!leaderHeld) {
      leaderHeld = true;
      logger.log(`leaderless mode skipped (${runtimeDbDialect}, LEADER_LOCK_MODE=${config.leaderLockMode}): running schedulers locally`);
      await options.onGain();
    }
    startRenewLoop(logger);
    return false;
  }
  // 首拍立即抢锁；之后靠续拍循环。切勿只在开机抢一次后放弃——主宕后备站要能自动接管。
  await tick(logger);
  startRenewLoop(logger);
  return true;
}

export function isLeader(): boolean {
  return leaderHeld;
}

/** 当前端点会话锁互斥性判定：ok / unreliable / unknown（未探测或探针异常）。 */
export function getSessionLockReliability() {
  return getLockReliability();
}

/** 停机：摘循环、放锁、还原状态；不触发 onLoss（调用方自行收敛后台任务）。 */
export async function stopLeaderElection(): Promise<void> {
  stopRenewLoop();
  leaderHeld = false;
  activeOptions = null;
  binding = null;
  selfCheckBlockedUntil = 0;
  await releaseDriverQuietly();
}

/** 测试注入缝：替换锁驱动实现（如内存桩），并跳过方言开关判断。 */
export function __setLeaderElectionDriverForTests(next: SessionLockDriver | null): void {
  driver = next;
  // 注入即视为已绑定当前库，避免自检在下一拍把桩驱动换掉。
  binding = { url: config.dbUrl, dialect: runtimeDbDialect, mode: config.leaderLockMode };
  driverFactory = () => next;
}

export function __resetLeaderElectionForTests(): void {
  stopRenewLoop();
  resetLockSelfCheck();
  selfCheckBlockedUntil = 0;
  leaderHeld = false;
  electionStarted = false;
  transitioning = false;
  activeOptions = null;
  driver = null;
  binding = null;
  driverFactory = () => (isLeaderModeEnabled() ? buildDriver() : null);
}

export const __leaderElectionInternalsForTests = {
  tick,
  verifyLockReliability,
  isLeaderModeEnabled,
  buildDriver,
  rebindIfRuntimeDbChanged,
  LEADER_LOCK_NAME,
  LEADER_LOCK_KEY_PG,
  LEADER_RENEW_INTERVAL_MS,
};
