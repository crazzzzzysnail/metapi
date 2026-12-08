import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __clearCertCacheForTests, resolveDbSsl, stripMysqlSslParams } from './sslOptions.js';

const certDir = mkdtempSync(join(tmpdir(), 'metapi-ssl-options-'));
const certPath = join(certDir, 'ca.pem');
writeFileSync(certPath, 'DUMMY-CA-CONTENT', 'utf8');

afterAll(() => {
  __clearCertCacheForTests();
  rmSync(certDir, { recursive: true, force: true });
});

describe('resolveDbSsl 优先级（URL > DB_SSL）', () => {
  it('PostgreSQL：URL 带 sslmode 时不传显式 ssl，交由驱动解析', () => {
    const r = resolveDbSsl('postgres', 'postgresql://u:p@h:5432/db?sslmode=require&channel_binding=require', true);
    expect(r.source).toBe('url');
    expect(r.ssl).toBeUndefined();
  });

  it('PostgreSQL：URL 带 sslmode=disable 时同样以 URL 为准（即使 DB_SSL=true）', () => {
    const r = resolveDbSsl('postgres', 'postgresql://u:p@h:5432/db?sslmode=disable', true);
    expect(r.source).toBe('url');
    expect(r.ssl).toBeUndefined();
  });

  it('PostgreSQL：URL 无 SSL 参数时回落到 DB_SSL', () => {
    expect(resolveDbSsl('postgres', 'postgresql://u:p@h:5432/db', true)).toEqual({
      ssl: { rejectUnauthorized: false },
      source: 'env',
    });
    expect(resolveDbSsl('postgres', 'postgresql://u:p@h:5432/db', false)).toEqual({
      ssl: undefined,
      source: 'none',
    });
  });

  it('MySQL：sslmode=require 翻译为只加密不校验', () => {
    const r = resolveDbSsl('mysql', 'mysql://u:p@h:3306/db?sslmode=require', false);
    expect(r.source).toBe('url');
    expect(r.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('MySQL：sslmode=verify-full 翻译为校验证书', () => {
    const r = resolveDbSsl('mysql', 'mysql://u:p@h:3306/db?sslmode=verify-full', false);
    expect(r.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('MySQL：sslmode=disable 关闭 TLS，且压过 DB_SSL=true', () => {
    const r = resolveDbSsl('mysql', 'mysql://u:p@h:3306/db?sslmode=disable', true);
    // mysql2 不接受 ssl=false，不传 ssl 即关闭 TLS。
    expect(r.source).toBe('url');
    expect(r.ssl).toBeUndefined();
  });

  it('MySQL：URL 带 sslmode 时 DB_SSL=false 也不会关掉 TLS', () => {
    const r = resolveDbSsl('mysql', 'mysql://u:p@h:3306/db?sslmode=require', false);
    expect(r.source).toBe('url');
    expect(r.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('MySQL：URL 无 SSL 参数时回落到 DB_SSL', () => {
    expect(resolveDbSsl('mysql', 'mysql://u:p@h:3306/db', true)).toEqual({
      ssl: { rejectUnauthorized: false },
      source: 'env',
    });
    expect(resolveDbSsl('mysql', 'mysql://u:p@h:3306/db', false)).toEqual({
      ssl: undefined,
      source: 'none',
    });
  });

  it('MySQL：ssl 查询参数支持 JSON 对象', () => {
    const r = resolveDbSsl('mysql', 'mysql://u:p@h:3306/db?ssl=%7B%22rejectUnauthorized%22%3Atrue%7D', false);
    expect(r.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('MySQL：只给 sslrootcert 时按 verify-ca 处理并读取证书', () => {
    const r = resolveDbSsl('mysql', `mysql://u:p@h:3306/db?sslrootcert=${encodeURIComponent(certPath)}`, false);
    expect(r.source).toBe('url');
    expect(r.ssl).toMatchObject({ rejectUnauthorized: true, ca: 'DUMMY-CA-CONTENT' });
  });

  it('连接串无法解析时回落到 DB_SSL', () => {
    expect(resolveDbSsl('mysql', 'not-a-url', true)).toEqual({
      ssl: { rejectUnauthorized: false },
      source: 'env',
    });
  });
});

describe('stripMysqlSslParams', () => {
  it('剔除已由本模块解释的参数，保留其它参数', () => {
    const out = stripMysqlSslParams('mysql://u:p@h:3306/db?sslmode=require&channel_binding=require&connectTimeout=5000');
    expect(out).not.toContain('sslmode');
    expect(out).not.toContain('channel_binding');
    expect(out).toContain('connectTimeout=5000');
  });

  it('无 SSL 参数时原样返回（不重建 URI，避免编码变化）', () => {
    const input = 'mysql://u:p@h:3306/db?connectTimeout=5000';
    expect(stripMysqlSslParams(input)).toBe(input);
  });

  it('非 URL 输入原样返回', () => {
    expect(stripMysqlSslParams('not-a-url')).toBe('not-a-url');
  });
});
