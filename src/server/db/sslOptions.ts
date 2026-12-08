import { readFileSync } from 'node:fs';

/**
 * 数据库连接的 SSL 选项解析。
 *
 * 优先级：DB_URL 的查询参数 > DB_SSL 环境变量。
 * - PostgreSQL：URL 含 sslmode/sslcert/sslkey/sslrootcert/sslpassword/ssl 时不再传显式 ssl，
 *   交由 pg-connection-string 解析（它支持 verify-full/verify-ca/require/no-verify/disable 等）。
 * - MySQL：mysql2 不识别 sslmode/channel_binding（会告警并忽略），故由本模块翻译为 ssl 对象，
 *   并把已翻译的参数从 URI 中剔除，避免驱动告警与未来版本的报错。
 */

export type SqlDialect = 'mysql' | 'postgres';

export type DbSslSource = 'url' | 'env' | 'none';

export type ResolvedDbSsl = {
  /** 传给驱动的 ssl 字段；undefined 表示不设置（由驱动或 URL 自行决定，含关闭 TLS 的情形）。 */
  ssl?: Record<string, unknown>;
  source: DbSslSource;
};

/** MySQL URI 中由本模块解释、需从 URI 剔除的参数。 */
const MYSQL_SSL_PARAM_KEYS = ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey', 'channel_binding'] as const;
const PG_SSL_PARAM_KEYS = ['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslpassword', 'ssl'] as const;

const certCache = new Map<string, string>();

function readCertFile(path: string): string {
  const cached = certCache.get(path);
  if (cached !== undefined) return cached;
  const content = readFileSync(path, 'utf8');
  certCache.set(path, content);
  return content;
}

function parseUrl(connectionString: string): URL | null {
  try {
    return new URL(connectionString);
  } catch {
    return null;
  }
}

/** mysql2 的 sslmode 语义对齐 libpq：require/prefer 只加密不校验证书，verify-* 才校验证书。 */
function mysqlSslFromMode(mode: string, params: URLSearchParams): Record<string, unknown> | null {
  const ssl: Record<string, unknown> = {};
  switch (mode) {
    case 'disable':
      // mysql2 不接受 ssl=false：不传 ssl 即为关闭 TLS。
      return {};
    case 'require':
    case 'prefer':
    case 'no-verify':
      ssl.rejectUnauthorized = false;
      break;
    case 'verify-ca':
    case 'verify-full':
      ssl.rejectUnauthorized = true;
      break;
    default:
      return null;
  }
  const rootCert = params.get('sslrootcert');
  if (rootCert) ssl.ca = readCertFile(rootCert);
  const cert = params.get('sslcert');
  if (cert) ssl.cert = readCertFile(cert);
  const key = params.get('sslkey');
  if (key) ssl.key = readCertFile(key);
  return ssl;
}

/**
 * 解析某个连接串应使用的 SSL 选项。
 * 传入的 sslEnabled 即 DB_SSL 的布尔值，仅在 URL 未携带 SSL 参数时生效。
 */
export function resolveDbSsl(
  dialect: SqlDialect,
  connectionString: string,
  sslEnabled: boolean,
): ResolvedDbSsl {
  const envFallback: ResolvedDbSsl = sslEnabled
    ? { ssl: { rejectUnauthorized: false }, source: 'env' }
    : { ssl: undefined, source: 'none' };

  const url = parseUrl(connectionString);
  if (!url) return envFallback;
  const params = url.searchParams;

  if (dialect === 'postgres') {
    // pg-connection-string 自行解析 URL 参数，且其解析结果会覆盖显式 ssl；此处不传即可。
    const hasUrlSsl = PG_SSL_PARAM_KEYS.some((key) => params.has(key));
    if (hasUrlSsl) return { ssl: undefined, source: 'url' };
    return envFallback;
  }

  const rawSsl = params.get('ssl');
  if (rawSsl !== null) {
    let parsed: unknown = rawSsl;
    try {
      parsed = JSON.parse(rawSsl);
    } catch {
      // 非 JSON 时保留原始字符串（mysql2 支持 ssl profile 名）。
    }
    if (parsed === true) return { ssl: { rejectUnauthorized: false }, source: 'url' };
    if (parsed === false) return { ssl: undefined, source: 'url' };
    if (typeof parsed === 'object' && parsed !== null) {
      return { ssl: parsed as Record<string, unknown>, source: 'url' };
    }
    if (typeof parsed === 'string') return { ssl: { rejectUnauthorized: false }, source: 'url' };
  }

  const mode = (params.get('sslmode') || '').trim().toLowerCase();
  if (mode) {
    const translated = mysqlSslFromMode(mode, params);
    if (translated !== null) {
      // 空对象表示 disable：不传 ssl，由 mysql2 默认不启用 TLS。
      const isEmpty = Object.keys(translated).length === 0;
      return { ssl: isEmpty ? undefined : translated, source: 'url' };
    }
  }

  // 只给证书路径、不给 sslmode：按 libpq 语义视为 verify-ca。
  if (params.has('sslrootcert') || params.has('sslcert') || params.has('sslkey')) {
    const translated = mysqlSslFromMode('verify-ca', params);
    if (translated !== null) return { ssl: translated, source: 'url' };
  }

  return envFallback;
}

/**
 * 从 MySQL 连接串中剔除由本模块解释的 SSL 参数，避免 mysql2 告警“invalid configuration option”。
 * 仅在确实包含这些参数时重建 URI，其余情况原样返回。
 */
export function stripMysqlSslParams(connectionString: string): string {
  const url = parseUrl(connectionString);
  if (!url) return connectionString;
  let changed = false;
  for (const key of MYSQL_SSL_PARAM_KEYS) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  return changed ? url.toString() : connectionString;
}

/** 测试用：清空证书文件缓存。 */
export function __clearCertCacheForTests(): void {
  certCache.clear();
}
