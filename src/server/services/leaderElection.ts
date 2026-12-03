import mysql from 'mysql2/promise';
import pg from 'pg';
import { config } from '../config.js';
import { runtimeDbDialect } from '../db/index.js';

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

let leaderTimer: ReturnType<typeof setInterval> | null = null;
let driver: SessionLockDriver | null = null;
let leaderHeld = false;
let electionStarted = false;
let transitioning = false;
let activeOptions: LeaderElectionOptions | null = null;

function buildMysqlDriver(): SessionLockDriver {
  let connection: mysql.Connection | null = null;
  return {
    kind: 'mysql',
    async tryAcquire() {
      if (!connection) {
        const conn = await mysql.createConnection({
          uri: config.dbUrl,
          ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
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
      await connection.query('SELECT 1');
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
  return {
    kind: 'postgres',
    async tryAcquire() {
      if (!client) {
        // 独立 Pool（max=1）仅为借出专属连接；该 client 在持锁期间不 release，
        // advisory lock 是会话级，连接被别的会话复用会串锁。释放时统一交还并 end 掉池。
        const pool = new pg.Pool({
          connectionString: config.dbUrl,
          max: 1,
          ssl: config.dbSsl ? { rejectUnauthorized: false } : undefined,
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
      await client.query('SELECT 1');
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
}

async function transitionToFollower(reason: string, logger: LeaderLogger): Promise<void> {
  leaderHeld = false;
  logger.warn(`leadership lost: ${reason}`);
  await activeOptions?.onLoss();
}

/** 单拍：未持有则尝试抢占；已持有则探活保连，失败视为失去锁。 */
async function tick(logger: LeaderLogger): Promise<void> {
  if (transitioning) return;
  transitioning = true;
  try {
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

  // 测试注入的驱动优先保留；生产路径 driver 恒为 null。
  if (!driver) {
    if (!isLeaderModeEnabled()) {
      leaderHeld = true;
      logger.log(`leaderless mode skipped (${runtimeDbDialect}, LEADER_LOCK_MODE=${config.leaderLockMode}): running schedulers locally`);
      await options.onGain();
      return false;
    }
    driver = buildDriver();
  }
  // 首拍立即抢锁；之后靠续拍循环。切勿只在开机抢一次后放弃——主宕后备站要能自动接管。
  await tick(logger);
  startRenewLoop(logger);
  return true;
}

export function isLeader(): boolean {
  return leaderHeld;
}

/** 停机：摘循环、放锁、还原状态；不触发 onLoss（调用方自行收敛后台任务）。 */
export async function stopLeaderElection(): Promise<void> {
  stopRenewLoop();
  leaderHeld = false;
  activeOptions = null;
  await releaseDriverQuietly();
}

/** 测试注入缝：替换锁驱动实现（如内存桩），并跳过方言开关判断。 */
export function __setLeaderElectionDriverForTests(next: SessionLockDriver | null): void {
  driver = next;
}

export function __resetLeaderElectionForTests(): void {
  stopRenewLoop();
  leaderHeld = false;
  electionStarted = false;
  transitioning = false;
  activeOptions = null;
  driver = null;
}

export const __leaderElectionInternalsForTests = {
  tick,
  isLeaderModeEnabled,
  buildDriver,
  LEADER_LOCK_NAME,
  LEADER_LOCK_KEY_PG,
  LEADER_RENEW_INTERVAL_MS,
};
