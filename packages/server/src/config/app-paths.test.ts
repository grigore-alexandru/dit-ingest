import { describe, expect, it } from 'vitest';
import { resolveAppPaths } from './app-paths.js';

describe('resolveAppPaths', () => {
  it('darwin: Application Support under the home directory', () => {
    const p = resolveAppPaths({ platform: 'darwin', env: {}, homedir: '/Users/ana' });
    const base = '/Users/ana/Library/Application Support/DIT Ingest';
    expect(p.dataDir).toBe(base);
    expect(p.catalogDb).toBe(`${base}/catalog.sqlite`);
    expect(p.logsDir).toBe(`${base}/logs`);
    expect(p.journalsDir).toBe(`${base}/journals`);
    expect(p.localRegistriesDir).toBe(`${base}/local-registries`);
    expect(p.configFile).toBe(`${base}/config.json`);
    expect(p.tokenFile).toBe(`${base}/api-token`);
    expect(p.lockFile).toBe(`${base}/.lock`);
  });

  it('win32: %APPDATA%\\DIT Ingest with backslash separators', () => {
    const p = resolveAppPaths({
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\Ana\\AppData\\Roaming' },
      homedir: 'C:\\Users\\Ana',
    });
    expect(p.dataDir).toBe('C:\\Users\\Ana\\AppData\\Roaming\\DIT Ingest');
    expect(p.configFile).toBe('C:\\Users\\Ana\\AppData\\Roaming\\DIT Ingest\\config.json');
    expect(p.logsDir).toBe('C:\\Users\\Ana\\AppData\\Roaming\\DIT Ingest\\logs');
  });

  it('win32 without APPDATA falls back to the home AppData\\Roaming', () => {
    const p = resolveAppPaths({ platform: 'win32', env: {}, homedir: 'C:\\Users\\Ana' });
    expect(p.dataDir).toBe('C:\\Users\\Ana\\AppData\\Roaming\\DIT Ingest');
  });

  it('DIT_DATA_DIR overrides the platform default', () => {
    const p = resolveAppPaths({
      platform: 'darwin',
      env: { DIT_DATA_DIR: '/tmp/dit-test' },
      homedir: '/Users/ana',
    });
    expect(p.dataDir).toBe('/tmp/dit-test');
    expect(p.lockFile).toBe('/tmp/dit-test/.lock');
    expect(p.catalogDb).toBe('/tmp/dit-test/catalog.sqlite');
  });

  it('an empty DIT_DATA_DIR is ignored', () => {
    const p = resolveAppPaths({ platform: 'darwin', env: { DIT_DATA_DIR: '' }, homedir: '/h' });
    expect(p.dataDir).toBe('/h/Library/Application Support/DIT Ingest');
  });
});
