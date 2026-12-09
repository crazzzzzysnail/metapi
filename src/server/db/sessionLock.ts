import { eq } from 'drizzle-orm';
import {
  db,
  runtimeDbDialect,
  schema,
  withDatabaseSettingsSessionLock,
  type LockedSettingsStore,
} from './index.js';
import { upsertSetting } from './upsertSetting.js';
type GlobalWithSqliteLock = typeof globalThis & { __metapiSettingSessionLockChain?: Promise<void> };
const sqliteLockGlobal = globalThis as GlobalWithSqliteLock;

export type LockedSettingStore = LockedSettingsStore;

async function runWithSqliteLock<T>(operation: (store: LockedSettingStore) => Promise<T>): Promise<T> {
  let releaseLock!: () => void;
  const previous = sqliteLockGlobal.__metapiSettingSessionLockChain ?? Promise.resolve();
  sqliteLockGlobal.__metapiSettingSessionLockChain = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  await previous;
  try {
    return await operation({
      async get(key) {
        const row = await db.select({ value: schema.settings.value })
          .from(schema.settings)
          .where(eq(schema.settings.key, key))
          .get();
        return row?.value ?? null;
      },
      set: (key, value) => upsertSetting(key, value),
    });
  } finally {
    releaseLock();
  }
}

export async function withSettingSessionLock<T>(
  lockName: string,
  pgLockKey: number,
  operation: (store: LockedSettingStore) => Promise<T>,
): Promise<T | null> {
  if (runtimeDbDialect === 'sqlite') {
    return runWithSqliteLock(operation);
  }
  return withDatabaseSettingsSessionLock(lockName, pgLockKey, operation);
}
