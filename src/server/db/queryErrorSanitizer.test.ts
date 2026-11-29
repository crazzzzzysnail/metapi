import { describe, expect, it } from "vitest";
import { sanitizeQueryError } from "./queryErrorSanitizer.js";

/** 明显假值，仅用于撑大体积；不含任何凭据形态。 */
const DUMMY = "dummyfiller-";

/** 构造一条含内联语句与绑定值的查询错误，形态对齐 ORM 实际产出。 */
function buildQueryError(payloadText: string) {
  const statement = "insert into `admin_snapshots` (`namespace`, `payload`) "
    + `values ('accounts-snapshot', '${payloadText}')`;
  const message = [
    `Failed query: ${statement}`,
    `params: accounts-snapshot,"all",${payloadText},2026-11-27T04:12:48.137Z`,
    "Data too long for column 'payload' at row 1",
  ].join("\n");

  const error = new Error(message);
  const detail = error as Error & {
    sql?: string;
    params?: unknown;
    errno?: number;
    sqlState?: string;
    cause?: Error & { sql?: string };
  };
  detail.sql = statement;
  detail.params = ["accounts-snapshot", payloadText];
  detail.errno = 1406;
  detail.sqlState = "22001";
  detail.cause = Object.assign(new Error(`driver error: ${payloadText}`), { sql: statement });
  return error;
}

describe("sanitizeQueryError", () => {
  it("把超长语句与绑定值收敛成摘要，保留判据字段", () => {
    const payload = DUMMY.repeat(4400); // 约 48000 字符
    const error = buildQueryError(payload);
    const detail = error as ReturnType<typeof buildQueryError> & {
      sql: string; params: unknown; errno: number; sqlState: string; cause: Error & { sql: string };
    };

    // 净化前确实含长正文
    expect(error.message.length).toBeGreaterThan(payload.length);

    sanitizeQueryError(error);

    // 语句正文与绑定值一律不落盘
    expect(error.message).not.toContain(DUMMY);
    expect(error.message).toContain("[sql omitted: insert admin_snapshots");
    expect(error.message).toContain("[params omitted:");
    expect(detail.sql).not.toContain(DUMMY);
    expect(detail.sql).toContain("[sql omitted:");
    expect(detail.params).toBe("[params omitted: 2]");
    expect(detail.cause.message).not.toContain(DUMMY);
    expect(detail.cause.sql).toContain("[sql omitted:");

    // 体积塌下来
    expect(error.message.length).toBeLessThan(1000);

    // 排障判据不动
    expect(detail.errno).toBe(1406);
    expect(detail.sqlState).toBe("22001");
    expect(error).toBeInstanceOf(Error);
    // 原因行保留
    expect(error.message).toContain("Data too long for column 'payload'");
  });

  it("短消息与非查询错误原样保留", () => {
    const plain = new Error("connection refused");
    expect(sanitizeQueryError(plain)).toBe(plain);
    expect(plain.message).toBe("connection refused");

    expect(sanitizeQueryError("not an error")).toBe("not an error");
    expect(sanitizeQueryError(null)).toBeNull();
  });
});
