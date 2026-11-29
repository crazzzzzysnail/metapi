import { describe, expect, it } from 'vitest';
import { redactSensitiveQuery, SENSITIVE_QUERY_MASK } from './sensitiveQueryRedaction.js';

describe('redactSensitiveQuery', () => {
  it('masks key while keeping other parameters untouched', () => {
    expect(redactSensitiveQuery('/v1/chat/completions?key=sk-test&alt=sse'))
      .toBe(`/v1/chat/completions?key=${SENSITIVE_QUERY_MASK}&alt=sse`);
  });

  it('masks api_key / apikey / access_token / auth_token / token / password / secret', () => {
    expect(redactSensitiveQuery('/x?api_key=a&apikey=b&access_token=c&auth_token=d&token=e&password=f&secret=g'))
      .toBe(`/x?api_key=${SENSITIVE_QUERY_MASK}&apikey=${SENSITIVE_QUERY_MASK}&access_token=${SENSITIVE_QUERY_MASK}&auth_token=${SENSITIVE_QUERY_MASK}&token=${SENSITIVE_QUERY_MASK}&password=${SENSITIVE_QUERY_MASK}&secret=${SENSITIVE_QUERY_MASK}`);
  });

  it('is case-insensitive for parameter names', () => {
    expect(redactSensitiveQuery('/x?KEY=abc')).toBe(`/x?KEY=${SENSITIVE_QUERY_MASK}`);
  });

  it('does not touch non-sensitive parameters', () => {
    expect(redactSensitiveQuery('/x?monkey=abc&keychain=def&alt=sse'))
      .toBe('/x?monkey=abc&keychain=def&alt=sse');
  });

  it('returns url unchanged when there is no query string', () => {
    expect(redactSensitiveQuery('/v1/chat/completions')).toBe('/v1/chat/completions');
  });

  it('keeps fragment after the masked value', () => {
    expect(redactSensitiveQuery('/x?key=abc#frag')).toBe(`/x?key=${SENSITIVE_QUERY_MASK}#frag`);
  });
});
