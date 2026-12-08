/**
 * `${NAME}` references in `.env` values are filled in for `capy run`'s child, only inside values that came from the
 * `.env` itself. See src/core/envReferences.ts for the rules.
 */
import { describe, test, expect } from 'bun:test';
import { expandEnvReferences, MAX_EXPANDED_LENGTH } from '../../src/core/envReferences';

describe('expandEnvReferences', () => {
  test('fills a reference in from another value', () => {
    const env = { APP_NAME: 'Acme', MAIL_FROM_NAME: '${APP_NAME}' };
    expect(expandEnvReferences(env, { rewritableNames: ['APP_NAME', 'MAIL_FROM_NAME'] })).toEqual({ APP_NAME: 'Acme', MAIL_FROM_NAME: 'Acme' });
  });

  test('fills several references inside surrounding text', () => {
    const env = { HOST: 'db', PORT: '5432', URL: 'postgres://${HOST}:${PORT}/app?host=${HOST}' };
    expect(expandEnvReferences(env, { rewritableNames: ['HOST', 'PORT', 'URL'] }).URL).toBe('postgres://db:5432/app?host=db');
  });

  test('follows references through other values, whatever their order', () => {
    const env = { C: '${B}!', B: '${A}-b', A: 'a' };
    expect(expandEnvReferences(env, { rewritableNames: ['A', 'B', 'C'] })).toEqual({ A: 'a', B: 'a-b', C: 'a-b!' });
  });

  test('a reference to a name with no value stays as written', () => {
    const env = { GREETING: 'hello ${NOBODY}' };
    expect(expandEnvReferences(env, { rewritableNames: ['GREETING'] }).GREETING).toBe('hello ${NOBODY}');
  });

  test('a bare $NAME, an empty ${} and an invalid name are not references', () => {
    const env = { APP_NAME: 'Acme', PASSWORD: 'pa$APP_NAME$$w0rd', EMPTY: 'a${}b', ODD: '${1ST} ${APP-NAME} ${APP_NAME' };
    const out = expandEnvReferences(env, { rewritableNames: Object.keys(env) });
    expect(out.PASSWORD).toBe('pa$APP_NAME$$w0rd');
    expect(out.EMPTY).toBe('a${}b');
    expect(out.ODD).toBe('${1ST} ${APP-NAME} ${APP_NAME');
  });

  test('a value that refers to itself keeps that reference as written', () => {
    const env = { PATH_LIKE: '/opt/bin:${PATH_LIKE}' };
    expect(expandEnvReferences(env, { rewritableNames: ['PATH_LIKE'] }).PATH_LIKE).toBe('/opt/bin:${PATH_LIKE}');
  });

  test('values that refer to each other in a loop keep those references, and a value outside the loop still uses them', () => {
    const env = { A: 'a${B}', B: 'b${A}', C: '<${A}>', D: 'd${D}${PLAIN}', PLAIN: 'p' };
    expect(expandEnvReferences(env, { rewritableNames: Object.keys(env) })).toEqual({
      A: 'a${B}', B: 'b${A}', C: '<a${B}>', D: 'd${D}p', PLAIN: 'p',
    });
  });

  test('a reference to a protected name stays as written, in a rewritable value too', () => {
    const env = { _PROJECT_KEY: 'k', PUBLIC_X: '${_PROJECT_KEY}', VIA: '${PUBLIC_X}' };
    const out = expandEnvReferences(env, { rewritableNames: ['PUBLIC_X', 'VIA', '_PROJECT_KEY'], protectedNames: ['_PROJECT_KEY'] });
    expect(out).toEqual({ _PROJECT_KEY: 'k', PUBLIC_X: '${_PROJECT_KEY}', VIA: '${_PROJECT_KEY}' });
  });

  test('a value that would grow past the limit is passed on as written', () => {
    const big = 'x'.repeat(MAX_EXPANDED_LENGTH - 10);
    const env = { BIG: big, FITS: '${BIG}', TOO_BIG: '${BIG}${BIG}', AFTER: '[${TOO_BIG}]' };
    const out = expandEnvReferences(env, { rewritableNames: Object.keys(env) });
    expect(out.FITS).toBe(big);
    expect(out.TOO_BIG).toBe('${BIG}${BIG}');
    expect(out.AFTER).toBe('[${BIG}${BIG}]');
  });

  test('deep doubling chains finish quickly: every value is worked out once', () => {
    const names = Array.from({ length: 60 }, (_, i) => 'V' + i);
    const env = Object.fromEntries(names.map((name, i) => [name, i === 59 ? 'seed' : '${V' + (i + 1) + '}${V' + (i + 1) + '}'] as const));
    const started = Date.now();
    const out = expandEnvReferences(env, { rewritableNames: names });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out.V59).toBe('seed');
    expect(out.V58).toBe('seedseed');
    expect((out.V0 as string).length).toBeLessThanOrEqual(MAX_EXPANDED_LENGTH);
  });

  test('a value that is not rewritable is passed on untouched', () => {
    const env = { APP_NAME: 'Acme', FROM_SHELL: '${APP_NAME}' };
    expect(expandEnvReferences(env, { rewritableNames: ['APP_NAME'] }).FROM_SHELL).toBe('${APP_NAME}');
  });

  test('a rewritable value that refers to a non-rewritable one gets it untouched', () => {
    const env = { APP_NAME: 'Acme', FROM_SHELL: 'literal ${APP_NAME}', USES_SHELL: '<${FROM_SHELL}>' };
    expect(expandEnvReferences(env, { rewritableNames: ['APP_NAME', 'USES_SHELL'] }).USES_SHELL).toBe('<literal ${APP_NAME}>');
  });

  test('a filled-in value that contains $ sequences is inserted as it is', () => {
    const env = { SECRET: "a$&b$1c$$d$'e", COPY: '${SECRET}' };
    expect(expandEnvReferences(env, { rewritableNames: ['SECRET', 'COPY'] }).COPY).toBe("a$&b$1c$$d$'e");
  });

  test('names outside the map in the rewritable list are ignored, and undefined values stay undefined', () => {
    const env: Record<string, string | undefined> = { A: 'x', GONE: undefined };
    expect(expandEnvReferences(env, { rewritableNames: ['A', 'GONE', 'NOT_THERE'] })).toEqual({ A: 'x', GONE: undefined });
  });

  test('the given map is not changed', () => {
    const env = Object.freeze({ APP_NAME: 'Acme', MAIL_FROM_NAME: '${APP_NAME}' });
    expandEnvReferences(env, { rewritableNames: ['APP_NAME', 'MAIL_FROM_NAME'] });
    expect(env.MAIL_FROM_NAME).toBe('${APP_NAME}');
  });
});
