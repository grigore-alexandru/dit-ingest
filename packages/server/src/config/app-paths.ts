import nodePath from 'node:path';
import os from 'node:os';

export interface AppPaths {
  dataDir: string;
  catalogDb: string;
  logsDir: string;
  journalsDir: string;
  localRegistriesDir: string;
  configFile: string;
  tokenFile: string;
  lockFile: string;
}

const APP_DIR_NAME = 'DIT Ingest';

/**
 * Resolves the per-user application data locations.
 * macOS: ~/Library/Application Support/DIT Ingest, Windows: %APPDATA%\DIT Ingest.
 * `DIT_DATA_DIR` overrides the data directory (tests always set it to a temp dir).
 */
export function resolveAppPaths(
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; homedir?: string } = {},
): AppPaths {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.homedir ?? os.homedir();
  const p = platform === 'win32' ? nodePath.win32 : nodePath.posix;

  const override = env.DIT_DATA_DIR;
  let dataDir: string;
  if (override !== undefined && override !== '') {
    dataDir = override;
  } else if (platform === 'win32') {
    const appData = env.APPDATA;
    const base =
      appData !== undefined && appData !== '' ? appData : p.join(home, 'AppData', 'Roaming');
    dataDir = p.join(base, APP_DIR_NAME);
  } else if (platform === 'darwin') {
    dataDir = p.join(home, 'Library', 'Application Support', APP_DIR_NAME);
  } else {
    dataDir = p.join(home, '.local', 'share', APP_DIR_NAME);
  }

  return {
    dataDir,
    catalogDb: p.join(dataDir, 'catalog.sqlite'),
    logsDir: p.join(dataDir, 'logs'),
    journalsDir: p.join(dataDir, 'journals'),
    localRegistriesDir: p.join(dataDir, 'local-registries'),
    configFile: p.join(dataDir, 'config.json'),
    tokenFile: p.join(dataDir, 'api-token'),
    lockFile: p.join(dataDir, '.lock'),
  };
}
