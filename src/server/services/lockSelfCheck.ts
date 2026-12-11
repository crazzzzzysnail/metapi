import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { config } from '../config.js';
import { db, runtimeDbDialect, schema } from '../db/index.js';
import { resolveDbSsl, stripMysqlSslParams } from '../db/sslOptions.js';
import { formatUtcSqlDateTime } from './localTimeService.js';

/**
 * 启动互斥自检：判定当前数据库端点上的会话锁是否真能互斥。
 *
 * 背景：事务级连接池（如 PgBouncer transaction mode）会把多条客户端连接复用到同一后端进程，
 * 而 session advisory lock 在同一后端上是引用计数可重入的——两个节点抢同一键都会成功，
 * 形成静默双主。direct 端点无此问题。
 *
 * 判据三条，任一阳性即判不可靠；探针自身异常/超时一律判 unknown（放行，避免冷启动抖动误停调度）。
 */

export type LockReliability = 'ok' | 'unreliable' | 'unknown';

const SELF_CHECK_TIMEOUT_MS = 6_000;
/** 三条判据串行的总预算：超时即 unknown，避免拖慢启动。 */
const SELF_CHECK_TOTAL_BUDGET_MS = 20_000;
/** 临时键取远离真实键（leader/健康态）的号段，测后立即释放。 */
const SCRATCH_KEY_BASE = 7_300_000_000;

let lastResult: LockReliability = 'unknown';
let lastDetail = '';
let checked = false;
let eventReported = false;

export function getLockReliability(): LockReliability {
  return lastResult;
}

export function getLockReliabilityDetail(): string {
  return lastDetail;
}

function makeScratchKey(): string {
  return BigInt(`0x${randomBytes(8).toString('hex')}`).toString();
}

async function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`self-check timeout after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * PG 三判据共用一对连接：减少建连次数（Neon 冷唤醒时每次建连可达数秒），
 * 同时保证判据二/三观察的是同一对会话。任一环节失败按 null（无结论）处理。
 */
async function collectPostgresCriteria(): Promise<LockCriterion[]> {
  const make = () => new pg.Client({
    connectionString: config.dbUrl,
    ssl: resolveDbSsl('postgres', config.dbUrl, config.dbSsl).ssl,
    connectionTimeoutMillis: SELF_CHECK_TIMEOUT_MS,
    query_timeout: SELF_CHECK_TIMEOUT_MS,
  });
  const a = make();
  const b = make();
  const criteria: LockCriterion[] = [
    { name: '会话状态跨事务存活', hit: null },
    { name: '两连接同后端进程', hit: null },
    { name: '同键双连接均抢锁成功', hit: null },
  ];
  try {
    await a.connect();
    await b.connect();

    // 判据一：会话级设置写入后，下一条独立事务（同一连接）能否读回。
    try {
      await a.query(`SELECT set_config('metapi.selfcheck_probe', '1', false)`);
      const read = await a.query(`SELECT current_setting('metapi.selfcheck_probe', true) AS v`);
      criteria[0].hit = read.rows?.[0]?.v !== '1';
    } catch {
      criteria[0].hit = null;
    }

    // 判据二：两条连接是否落在同一后端进程。
    try {
      const pa = (await a.query('SELECT pg_backend_pid() AS p')).rows?.[0]?.p;
      const pb = (await b.query('SELECT pg_backend_pid() AS p')).rows?.[0]?.p;
      criteria[1].hit = pa != null && pb != null ? Number(pa) === Number(pb) : null;
    } catch {
      criteria[1].hit = null;
    }

    // 判据三：两条连接对同一临时键能否同时抢到（同 backend 时引用计数会让二者都成功）。
    const key = makeScratchKey();
    try {
      const ra = (await a.query('SELECT pg_try_advisory_lock($1::bigint) AS r', [key])).rows?.[0]?.r;
      const rb = (await b.query('SELECT pg_try_advisory_lock($1::bigint) AS r', [key])).rows?.[0]?.r;
      criteria[2].hit = ra != null && rb != null ? ra === true && rb === true : null;
    } catch {
      criteria[2].hit = null;
    } finally {
      await a.query('SELECT pg_advisory_unlock($1::bigint)', [key]).catch(() => undefined);
      await b.query('SELECT pg_advisory_unlock($1::bigint)', [key]).catch(() => undefined);
    }
  } catch {
    // 建连失败：三条判据均保持 null。
  } finally {
    await a.end().catch(() => undefined);
    await b.end().catch(() => undefined);
  }
  return criteria;
}

/** 判据（MySQL）：两条连接对同一临时锁名能否同时 GET_LOCK 成功。 */
async function collectMysqlCriteria(): Promise<LockCriterion[]> {
  const name = `metapi:selfcheck:${Math.random().toString(36).slice(2, 10)}`;
  const make = () => mysql.createConnection({
    uri: stripMysqlSslParams(config.dbUrl),
    ssl: resolveDbSsl('mysql', config.dbUrl, config.dbSsl).ssl,
    connectTimeout: SELF_CHECK_TIMEOUT_MS,
  });
  let a: mysql.Connection | null = null;
  let b: mysql.Connection | null = null;
  let hit: boolean | null = null;
  try {
    a = await make();
    b = await make();
    const [ra] = await a.query('SELECT GET_LOCK(?, 0) AS r', [name]);
    const [rb] = await b.query('SELECT GET_LOCK(?, 0) AS r', [name]);
    const va = Number((Array.isArray(ra) ? (ra[0] as { r?: unknown }) : undefined)?.r);
    const vb = Number((Array.isArray(rb) ? (rb[0] as { r?: unknown }) : undefined)?.r);
    hit = Number.isFinite(va) && Number.isFinite(vb) ? va === 1 && vb === 1 : null;
  } catch {
    hit = null;
  } finally {
    await a?.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => undefined);
    await b?.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => undefined);
    await a?.end().catch(() => undefined);
    await b?.end().catch(() => undefined);
  }
  return [{ name: '同名锁双连接均抢锁成功', hit }];
}

async function collectCriteria(): Promise<LockCriterion[]> {
  if (runtimeDbDialect === 'postgres') return collectPostgresCriteria();
  return collectMysqlCriteria();
}

async function reportUnreliable(detail: string): Promise<void> {
  if (eventReported) return;
  eventReported = true;
  try {
    await db.insert(schema.events).values({
      type: 'status',
      title: '会话锁不自证互斥',
      message: `当前数据库端点无法保证调度器唯一：${detail}。多节点会同时运行调度器，请改用 direct 端点。`,
      level: 'error',
      relatedType: 'settings',
      createdAt: formatUtcSqlDateTime(new Date()),
    }).run();
  } catch {
    // 事件写入失败不影响判定结果，日志侧仍会告警。
  }
}

export type LockCriterion = { name: string; hit: boolean | null };

/** 判据归类：任一阳性即可靠性不成立；全部无结论则 unknown；否则 ok。 */
export function classifyLockCriteria(criteria: LockCriterion[]): { result: LockReliability; detail: string } {
  const positive = criteria.filter((c) => c.hit === true);
  const conclusive = criteria.filter((c) => c.hit !== null);
  if (positive.length > 0) return { result: 'unreliable', detail: positive.map((c) => c.name).join('、') };
  if (conclusive.length > 0) return { result: 'ok', detail: '' };
  return { result: 'unknown', detail: '全部判据执行失败（端点不可达或超时）' };
}

/**
 * 执行一次自检并缓存结果。非 mysql/postgres 方言直接返回 unknown（不建任何连接）。
 * 已检过则直接返回缓存（rebind 时通过 reset 重新触发）。
 */
export async function runLockSelfCheckOnce(options: { force?: boolean } = {}): Promise<LockReliability> {
  if (checked && !options.force) return lastResult;
  if (runtimeDbDialect !== 'mysql' && runtimeDbDialect !== 'postgres') {
    lastResult = 'unknown';
    return lastResult;
  }

  let criteria: Array<{ name: string; hit: boolean | null }>;
  try {
    criteria = await withTimeout(collectCriteria(), SELF_CHECK_TOTAL_BUDGET_MS);
  } catch {
    lastResult = 'unknown';
    lastDetail = '自检总预算超时';
    checked = true;
    return lastResult;
  }

  const verdict = classifyLockCriteria(criteria);
  lastResult = verdict.result;
  lastDetail = verdict.detail;
  if (verdict.result === 'unreliable') {
    await reportUnreliable(verdict.detail);
  }
  checked = true;
  return lastResult;
}

export function resetLockSelfCheck(): void {
  lastResult = 'unknown';
  lastDetail = '';
  checked = false;
  eventReported = false;
}

/** 测试注入缝：跳过真实连接，直接给定判定结果。 */
export function __setLockReliabilityForTests(result: LockReliability, detail = ''): void {
  lastResult = result;
  lastDetail = detail;
  checked = true;
}
