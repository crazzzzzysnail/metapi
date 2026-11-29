/**
 * 访问日志脱敏：把查询串中敏感参数的值原位替换为固定掩码。
 *
 * 只改敏感值本身，其余字符原样保留 —— 不用 URLSearchParams 重编码，
 * 避免把非敏感参数（如 alt=sse）改写后影响日志比对。
 */
const SENSITIVE_QUERY_VALUE_PATTERN = /([?&](?:key|api[_-]?key|access[_-]?token|auth[_-]?token|token|password|secret)=)[^&#]*/gi;

export const SENSITIVE_QUERY_MASK = '[已隐藏]';

export function redactSensitiveQuery(url: string): string {
  if (typeof url !== 'string' || url.length === 0) return url;
  return url.replace(SENSITIVE_QUERY_VALUE_PATTERN, `$1${SENSITIVE_QUERY_MASK}`);
}
