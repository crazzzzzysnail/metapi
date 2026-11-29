/**
 * 查询错误净化：查询失败时，日志只保留「哪条语句、多大体积」，不保留语句正文与绑定值。
 *
 * 动因：ORM 的查询错误对象会把内联后的完整语句写进 message，驱动层的原始错误还会带
 * sql 字段。管理端快照一类的语句会把整段业务数据（含凭据列原值）带进日志，既有体积
 * 问题也有外泄问题。
 *
 * 为什么是「摘要替代」而不是「掩码 + 截断」：SQL 的 VALUES 是按列序排列的位置参数，
 * 没有列元数据就无法判断第 N 个字符串字面量是不是凭据，掩码必然漏。整段丢弃则不存在
 * 漏的问题；排障所需的「哪张表、什么操作、多大」已由摘要给出。
 */

/** message 里 Failed query 前缀之后的语句正文一律替换。 */
const FAILED_QUERY_PREFIX = 'Failed query:';

/** 取语句动词与目标表：够定位是哪条 SQL，不含任何值。 */
const STATEMENT_SHAPE_PATTERN = /^\s*(select|insert|update|delete|replace|with)\s+(?:into\s+|from\s+|ignore\s+into\s+|update\s+)?["`\[]?([A-Za-z0-9_]+)/i;

/** 摘要之外的错误文本上限：驱动层原因串一般远短于此。 */
export const QUERY_ERROR_MESSAGE_MAX_CHARS = 400;

function summarizeStatement(sqlText: string): string {
  const match = STATEMENT_SHAPE_PATTERN.exec(sqlText);
  const shape = match ? `${match[1].toLowerCase()} ${match[2]}` : 'unparsed statement';
  return `[sql omitted: ${shape}, ${sqlText.length} chars]`;
}

function summarizeParams(params: unknown): string {
  const count = Array.isArray(params) ? params.length : 1;
  return `[params omitted: ${count}]`;
}

/** params 段的起始标记：ORM 会把绑定值整行拼在语句之后。 */
const PARAMS_SECTION_PREFIX = '\nparams:';

/** 去掉语句正文与绑定值行，保留动词/表名摘要与错误原因。日志站点可直接复用。 */
export function collapseStatementText(text: string): string {
  const markerIndex = text.indexOf(FAILED_QUERY_PREFIX);
  if (markerIndex < 0) {
    // 认不出的长文本一律整段丢弃：保留前缀会把正文开头（可能正是数据本身）留在日志里。
    // 驱动层的原因串（如 Data too long for column …）远短于上限，会原样通过。
    return text.length > QUERY_ERROR_MESSAGE_MAX_CHARS
      ? `[error text omitted: ${text.length} chars]`
      : text;
  }

  const head = text.slice(0, markerIndex + FAILED_QUERY_PREFIX.length);
  const rest = text.slice(markerIndex + FAILED_QUERY_PREFIX.length);

  // 语句与 params 段、以及后续换行的原因分开处理。
  const paramsIndex = rest.indexOf(PARAMS_SECTION_PREFIX);
  const statementPart = paramsIndex >= 0 ? rest.slice(0, paramsIndex) : rest;
  const tailPart = paramsIndex >= 0 ? rest.slice(paramsIndex + PARAMS_SECTION_PREFIX.length) : '';

  // 语句那一行内部若还有换行（原因跟在后面），保留换行之后的原因。
  const statementNewline = statementPart.indexOf('\n');
  const statementLine = statementNewline >= 0 ? statementPart.slice(0, statementNewline) : statementPart;
  const reasonTail = statementNewline >= 0 ? statementPart.slice(statementNewline) : '';

  if (paramsIndex < 0) {
    return `${head} ${summarizeStatement(statementLine)}${reasonTail}`;
  }

  // params 段之后可能还跟着原因行，一并保留。
  const paramsNewline = tailPart.indexOf('\n');
  const paramsSection = paramsNewline >= 0 ? tailPart.slice(0, paramsNewline) : tailPart;
  const afterParams = paramsNewline >= 0 ? tailPart.slice(paramsNewline) : '';

  return `${head} ${summarizeStatement(statementLine)}${reasonTail}${PARAMS_SECTION_PREFIX} ${summarizeParamsSection(paramsSection)}${afterParams}`;
}

/** params 段是绑定值的拼接文本，只保留体积量级。 */
function summarizeParamsSection(section: string): string {
  return `[params omitted: ${section.length} chars]`;
}

/**
 * 就地净化错误对象的 message、stack 与已知 SQL/参数字段。
 * errno/sqlState/code 等判据字段一律不动。重复调用是幂等的。
 */
function sanitizeErrorShape<T extends Error>(error: T, depth = 0): T {
  if (depth > 2) return error;

  const previousMessage = error.message;
  if (previousMessage) {
    const nextMessage = collapseStatementText(previousMessage);
    if (nextMessage !== previousMessage) {
      error.message = nextMessage;
      if (error.stack) {
        error.stack = error.stack.replace(previousMessage, nextMessage);
      }
    }
  }

  const record = error as unknown as Record<string, unknown>;
  // 只处理这几个已知字段名，不遍历对象，避免改动驱动层内部状态。
  if (typeof record.sql === 'string') record.sql = summarizeStatement(record.sql);
  if (typeof record.query === 'string') record.query = summarizeStatement(record.query);
  if (record.params != null) record.params = summarizeParams(record.params);

  const cause = (error as unknown as { cause?: unknown }).cause;
  if (cause instanceof Error) sanitizeErrorShape(cause, depth + 1);

  return error;
}

/**
 * 包装执行器抛出的错误：非 Error 原样返回，Error 就地净化后继续抛出。
 * 抛出的仍是同一对象，instanceof 与判据字段都不受影响。
 */
export function sanitizeQueryError(error: unknown): unknown {
  if (error instanceof Error) return sanitizeErrorShape(error);
  return error;
}
