import { collapseStatementText } from "../db/queryErrorSanitizer.js";

export type SnapshotCacheStatus =
  | "disabled"
  | "miss"
  | "hit"
  | "stale"
  | "refresh";

export type SnapshotEnvelope<T> = {
  payload: T;
  generatedAt: string;
  cacheStatus: SnapshotCacheStatus;
};

export type PersistedSnapshotRecord<T> = {
  payload: T;
  generatedAt: string;
  expiresAt: string;
  staleUntil: string;
};

export type SnapshotPersistenceAdapter<T> = {
  read: () => Promise<PersistedSnapshotRecord<T> | null>;
  write: (record: PersistedSnapshotRecord<T>) => Promise<void>;
};

type SnapshotCacheEntry<T> = {
  payload?: T;
  generatedAtMs: number;
  expiresAtMs: number;
  staleUntilMs: number;
  inFlight?: Promise<SnapshotEnvelope<T>>;
};

type ReadSnapshotOptions<T> = {
  namespace: string;
  key: string;
  ttlMs: number;
  staleMs?: number;
  forceRefresh?: boolean;
  loader: () => Promise<T>;
  persistence?: SnapshotPersistenceAdapter<T>;
};

const SNAPSHOT_CACHE_MAX_ENTRIES = 64;
const snapshotCache = new Map<string, SnapshotCacheEntry<unknown>>();

function getSnapshotCacheEntry<T>(cacheKey: string) {
  const cached = snapshotCache.get(cacheKey) as SnapshotCacheEntry<T> | undefined;
  if (!cached) return undefined;
  snapshotCache.delete(cacheKey);
  snapshotCache.set(cacheKey, cached as SnapshotCacheEntry<unknown>);
  return cached;
}

function setSnapshotCacheEntry<T>(
  cacheKey: string,
  entry: SnapshotCacheEntry<T>,
) {
  snapshotCache.delete(cacheKey);
  snapshotCache.set(cacheKey, entry as SnapshotCacheEntry<unknown>);

  while (snapshotCache.size > SNAPSHOT_CACHE_MAX_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    if (!oldestKey) break;
    snapshotCache.delete(oldestKey);
  }
}

function shouldBypassSnapshotCache() {
  return !!process.env.VITEST;
}

/** 已告警过的 cacheKey → 失败环节；状态跃迁才再播，避免按周期刷屏。 */
const persistenceFailureStage = new Map<string, string>();

/**
 * 失败摘要：先摘掉语句正文与绑定值，再按首行归一。
 * 包装层错误由本处净化（执行器只收得到驱动层那一份）。
 */
function summarizePersistenceError(error: unknown): string {
  const raw = error instanceof Error
    ? collapseStatementText(`${error.name}: ${error.message}`)
    : String(error || "unknown error");
  return raw
    .split("\n", 1)[0]
    .replace(/\d+(?:\.\d+)? chars/g, "N chars")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[.\d]*Z?/g, "<ts>")
    .slice(0, 200);
}

function reportPersistenceFailure(cacheKey: string, stage: "read" | "write", error: unknown): void {
  const summary = summarizePersistenceError(error);
  const signature = `${stage}|${summary}`;
  const previous = persistenceFailureStage.get(cacheKey);
  const suffix = stage === "read" ? "；已回落 loader" : "";
  console.warn(
    `[snapshotCache] persistence ${stage} failed for ${cacheKey}: ${summary}${suffix}`
      + (previous === signature ? "（同类告警已出现，后续不再重复展开）" : ""),
  );
  persistenceFailureStage.set(cacheKey, signature);
}

function reportPersistenceRecovery(cacheKey: string): void {
  const previous = persistenceFailureStage.get(cacheKey);
  if (!previous) return;
  persistenceFailureStage.delete(cacheKey);
  console.warn(`[snapshotCache] persistence recovered for ${cacheKey}`);
}

/** 测试用：清空失败状态。 */
export function __resetPersistenceFailureStateForTests(): void {
  persistenceFailureStage.clear();
}

/** 管理端 HTTP 读时刻表：只由路由层登记，预热调度器据此决定是否工作。 */
const namespaceLastHttpReadAt = new Map<string, number>();

/** 登记一次真实 HTTP 读取。只允许在返回快照的路由 handler 内调用，预热路径不得调用。 */
export function markSnapshotHttpRead(namespace: string): void {
  namespaceLastHttpReadAt.set(namespace, Date.now());
  while (namespaceLastHttpReadAt.size > SNAPSHOT_CACHE_MAX_ENTRIES) {
    const oldestKey = namespaceLastHttpReadAt.keys().next().value;
    if (!oldestKey) break;
    namespaceLastHttpReadAt.delete(oldestKey);
  }
}

/** 窗口内是否有过 HTTP 读取。 */
export function hasRecentSnapshotHttpRead(
  namespace: string,
  nowMs: number,
  windowMs: number,
): boolean {
  const last = namespaceLastHttpReadAt.get(namespace);
  return last != null && nowMs - last <= windowMs;
}

function buildCacheKey(namespace: string, key: string) {
  return `${namespace}:${key}`;
}

async function loadAndStoreSnapshot<T>(
  cacheKey: string,
  loader: () => Promise<T>,
  ttlMs: number,
  staleMs: number,
  persistence?: SnapshotPersistenceAdapter<T>,
) {
  const payload = await loader();
  const nowMs = Date.now();
  const persistedRecord: PersistedSnapshotRecord<T> = {
    payload,
    generatedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + Math.max(1, ttlMs)).toISOString(),
    staleUntil: new Date(
      nowMs + Math.max(Math.max(1, ttlMs), staleMs),
    ).toISOString(),
  };
  const envelope: SnapshotEnvelope<T> = {
    payload,
    generatedAt: persistedRecord.generatedAt,
    cacheStatus: "miss",
  };
  setSnapshotCacheEntry(cacheKey, {
    payload,
    generatedAtMs: nowMs,
    expiresAtMs: nowMs + Math.max(1, ttlMs),
    staleUntilMs: nowMs + Math.max(Math.max(1, ttlMs), staleMs),
  });
  if (persistence) {
    try {
      await persistence.write(persistedRecord);
      reportPersistenceRecovery(cacheKey);
    } catch (error) {
      reportPersistenceFailure(cacheKey, "write", error);
    }
  }
  return envelope;
}

function parseSnapshotTimestamp(raw: string): number {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildCacheEntryFromPersistedSnapshot<T>(
  record: PersistedSnapshotRecord<T>,
): SnapshotCacheEntry<T> {
  return {
    payload: record.payload,
    generatedAtMs: parseSnapshotTimestamp(record.generatedAt),
    expiresAtMs: parseSnapshotTimestamp(record.expiresAt),
    staleUntilMs: parseSnapshotTimestamp(record.staleUntil),
  };
}

export async function readSnapshotCache<T>(
  options: ReadSnapshotOptions<T>,
): Promise<SnapshotEnvelope<T>> {
  const staleMs = Math.max(options.ttlMs, options.staleMs ?? options.ttlMs * 6);
  if (shouldBypassSnapshotCache()) {
    const payload = await options.loader();
    return {
      payload,
      generatedAt: new Date().toISOString(),
      cacheStatus: "disabled",
    };
  }

  const cacheKey = buildCacheKey(options.namespace, options.key);
  const nowMs = Date.now();
  let cached = getSnapshotCacheEntry<T>(cacheKey);

  if (!cached && !options.forceRefresh && options.persistence) {
    try {
      const persisted = await options.persistence.read();
      const shared = getSnapshotCacheEntry<T>(cacheKey);
      if (shared) {
        cached = shared;
      } else if (persisted) {
        cached = buildCacheEntryFromPersistedSnapshot(persisted);
        setSnapshotCacheEntry(cacheKey, cached);
      }
    } catch (error) {
      reportPersistenceFailure(cacheKey, "read", error);
    }
  }

  cached = getSnapshotCacheEntry<T>(cacheKey) ?? cached;

  if (
    !options.forceRefresh &&
    cached?.payload !== undefined &&
    cached.expiresAtMs > nowMs
  ) {
    return {
      payload: cached.payload,
      generatedAt: new Date(cached.generatedAtMs).toISOString(),
      cacheStatus: "hit",
    };
  }

  if (
    !options.forceRefresh &&
    cached?.payload !== undefined &&
    cached.staleUntilMs > nowMs
  ) {
    if (!cached.inFlight) {
      cached.inFlight = loadAndStoreSnapshot(
        cacheKey,
        options.loader,
        options.ttlMs,
        staleMs,
        options.persistence,
      ).finally(() => {
          const next = snapshotCache.get(cacheKey) as SnapshotCacheEntry<T> | undefined;
          if (next) delete next.inFlight;
        });
      void cached.inFlight.catch((error) => {
        console.error(
          `[snapshotCache] background refresh failed for ${cacheKey}:`,
          collapseStatementText(
            error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          ).split("\n", 1)[0],
        );
      });
      setSnapshotCacheEntry(cacheKey, cached);
    }

    return {
      payload: cached.payload,
      generatedAt: new Date(cached.generatedAtMs).toISOString(),
      cacheStatus: "stale",
    };
  }

  const shared = getSnapshotCacheEntry<T>(cacheKey);
  if (shared?.inFlight) {
    const result = await shared.inFlight;
    return {
      ...result,
      cacheStatus:
        options.forceRefresh || shared.payload !== undefined
          ? "refresh"
          : result.cacheStatus,
    };
  }

  if (cached?.inFlight) {
    const result = await cached.inFlight;
    return {
      ...result,
      cacheStatus:
        options.forceRefresh || cached.payload !== undefined
          ? "refresh"
          : result.cacheStatus,
    };
  }

  const inFlight = loadAndStoreSnapshot(
    cacheKey,
    options.loader,
    options.ttlMs,
    staleMs,
    options.persistence,
  ).finally(() => {
    const next = snapshotCache.get(cacheKey) as
      | SnapshotCacheEntry<T>
      | undefined;
    if (next) delete next.inFlight;
  });

  setSnapshotCacheEntry(cacheKey, {
    payload: cached ? cached.payload : undefined,
    generatedAtMs: cached?.generatedAtMs ?? 0,
    expiresAtMs: cached?.expiresAtMs ?? 0,
    staleUntilMs: cached?.staleUntilMs ?? 0,
    inFlight,
  });

  const result = await inFlight;
  return {
    ...result,
    cacheStatus: options.forceRefresh
      ? "refresh"
      : cached?.payload !== undefined
        ? "refresh"
        : "miss",
  };
}

export function clearSnapshotCache(namespace?: string) {
  if (!namespace) {
    snapshotCache.clear();
    persistenceFailureStage.clear();
    return;
  }
  for (const key of snapshotCache.keys()) {
    if (key.startsWith(`${namespace}:`)) snapshotCache.delete(key);
  }
  for (const key of persistenceFailureStage.keys()) {
    if (key.startsWith(`${namespace}:`)) persistenceFailureStage.delete(key);
  }
}
