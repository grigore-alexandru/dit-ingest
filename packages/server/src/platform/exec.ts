import { execFile, spawn } from 'node:child_process';
import { DitError } from '../errors/index.js';

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  input?: string;
  timeoutMs?: number;
}

/** Runs an OS tool and resolves with its output. Never uses a shell. */
export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  opts?: RunOptions,
) => Promise<RunResult>;

/** Failure of an OS tool, with its exit code and output kept for parsing (e.g. eject dissenters). */
export class CommandError extends Error {
  constructor(
    message: string,
    readonly cmd: string,
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'CommandError';
  }
}

export const runCommand: CommandRunner = (cmd, args, opts = {}) =>
  new Promise<RunResult>((resolve, reject) => {
    const child = execFile(
      cmd,
      [...args],
      {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        timeout: opts.timeoutMs ?? 30_000,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ stdout, stderr });
          return;
        }
        const errno = (err as NodeJS.ErrnoException).code;
        if (errno === 'ENOENT') {
          reject(
            new DitError(
              'DEPENDENCY_MISSING',
              `OS tool not found: ${cmd}`,
              { cmd },
              { cause: err },
            ),
          );
          return;
        }
        const exitCode = typeof err.code === 'number' ? err.code : null;
        reject(
          new CommandError(
            `${cmd} failed: ${stderr.trim() || err.message}`,
            cmd,
            exitCode,
            stdout,
            stderr,
            { cause: err },
          ),
        );
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });

/** A long-lived helper process (caffeinate, PowerShell holder/agent). */
export interface HelperProcess {
  readonly pid: number | undefined;
  /** Writes a line to the helper's stdin (no-op if stdin is closed). */
  writeLine(line: string): void;
  onLine(listener: (line: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

export type HelperSpawner = (
  cmd: string,
  args: readonly string[],
  opts?: { stdin?: boolean },
) => HelperProcess;

export const spawnHelper: HelperSpawner = (cmd, args, opts = {}) => {
  const child = spawn(cmd, [...args], {
    stdio: [opts.stdin === true ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const lineListeners: ((line: string) => void)[] = [];
  const exitListeners: ((code: number | null) => void)[] = [];
  let buffered = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffered += chunk;
    let nl = buffered.indexOf('\n');
    while (nl >= 0) {
      const line = buffered.slice(0, nl).replace(/\r$/, '');
      buffered = buffered.slice(nl + 1);
      for (const l of lineListeners) l(line);
      nl = buffered.indexOf('\n');
    }
  });
  child.stdin?.on('error', () => undefined); // helper died; reported via exit
  child.on('error', () => undefined); // spawn failure surfaces as exit
  child.on('exit', (code) => {
    for (const l of exitListeners) l(code);
  });
  return {
    pid: child.pid,
    writeLine(line) {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable)
        child.stdin.write(`${line}\n`);
    },
    onLine(listener) {
      lineListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
  };
};
