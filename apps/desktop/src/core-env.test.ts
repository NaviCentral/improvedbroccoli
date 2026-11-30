import { describe, expect, it } from 'vitest';
import { CORE_ENV_DROPPED, coreEnvironment, coreForkOptions } from './core-env';

const NAMES = [
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'SSLKEYLOGFILE',
  'NODE_USE_ENV_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_OPTIONS',
  'NODE_USE_SYSTEM_CA',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OPENSSL_CONF',
];

describe('coreEnvironment', () => {
  it('lists exactly these variables', () => {
    expect([...CORE_ENV_DROPPED].sort()).toEqual([...NAMES].sort());
  });

  for (const name of NAMES) {
    it(`empties ${name} in upper case, lower case and mixed case, under each spelling`, () => {
      const mixed = name[0]! + name.slice(1).toLowerCase();
      const out = coreEnvironment({ [name]: 'x', [name.toLowerCase()]: 'y', [mixed]: 'z', KEEP: 'k' });
      expect(out).toEqual({ [name]: '', [name.toLowerCase()]: '', [mixed]: '', KEEP: 'k' });
    });

    it(`leaves ${name} absent when the input has none, or an undefined one`, () => {
      expect(coreEnvironment({ KEEP: 'k' })).toEqual({ KEEP: 'k' });
      expect(Object.keys(coreEnvironment({ [name]: undefined, KEEP: 'k' }))).toEqual(['KEEP']);
    });
  }

  it('keeps every other variable, with its value and its spelling', () => {
    const env = { PATH: 'C:\\bin', Temp: 'C:\\tmp', IMPROVEDBROCCOLI_SYNTHETIC: '1', EMPTY: '', NODE_ENV: 'production' };
    expect(coreEnvironment(env)).toEqual(env);
  });

  it('keeps a variable that only contains a dropped name', () => {
    const env = { MY_HTTP_PROXY: 'a', HTTP_PROXY_NOTES: 'b', NO_PROXY_X: 'c' };
    expect(coreEnvironment(env)).toEqual(env);
  });

  it('leaves out undefined values', () => {
    expect(coreEnvironment({ A: 'a', B: undefined })).toEqual({ A: 'a' });
    expect(Object.keys(coreEnvironment({ B: undefined }))).toEqual([]);
  });

  it('returns a new object and never changes the one it is given', () => {
    const env: Record<string, string | undefined> = { HTTPS_PROXY: 'http://p', https_proxy: 'http://q', KEEP: 'k', GONE: undefined };
    const before = JSON.stringify(env);
    const out = coreEnvironment(env);
    expect(out).not.toBe(env);
    expect(JSON.stringify(env)).toBe(before);
    expect(Object.keys(env)).toEqual(['HTTPS_PROXY', 'https_proxy', 'KEEP', 'GONE']);
    expect(env.HTTPS_PROXY).toBe('http://p');
  });
});

describe('coreForkOptions', () => {
  it('gives a packaged core the cleaned environment', () => {
    const o = coreForkOptions(true, { HTTPS_PROXY: 'http://p', KEEP: 'k' });
    expect(o).toEqual({ serviceName: 'improvedbroccoli core', env: { HTTPS_PROXY: '', KEEP: 'k' } });
  });

  it('leaves env out in a development run, so the core keeps the parent environment', () => {
    const o = coreForkOptions(false, { HTTPS_PROXY: 'http://p', KEEP: 'k' });
    expect(o).toEqual({ serviceName: 'improvedbroccoli core' });
    expect('env' in o).toBe(false);
  });
});
