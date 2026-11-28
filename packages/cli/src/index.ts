#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ApiClient, CliError } from './client.js';
import { runCommand } from './commands.js';
import { pretty } from './pretty.js';

export const HELP = `dit — DIT Ingest command line (JSON output; --pretty for humans)

  dit status                                   engine, sources, destinations, jobs
  dit scan [--folder <path>]… [--source <key>]…  scan cards / add a read-only folder source
  dit dest add <path> [--name <name>]          register a folder or drive as destination
  dit dest                                     list destinations
  dit project create --name <n> --start YYYY-MM-DD --zone <IANA>
        [--template trip|event|project] [--end YYYY-MM-DD] [--camera-offset <cameraKey>=+02:00]…
        [--month-label <label>] [--no-rename]
  dit project [show <id|name>]                 list / show projects
  dit plan --project <id|name> [--source <card>]… [--dest <drive>]…   dry-run plan (nothing is written)
  dit plan show <plan-id>
  dit plan edit <plan-id> --camera-offset <cameraKey>=+03:00   correct a camera clock (new hash)
  dit approve <plan-id> --hash <plan-hash>     freeze the plan (only after the user said yes)
  dit run <plan-id> [--wait]                   start the copy job
  dit job <job-id> [--wait|--pause|--resume|--cancel]
  dit verify <drive|project> [--cold] [--wait] re-hash against registry + MHL
  dit rename <project> --map <file.json>       propose renaming ingested files; then: dit rename approve <id> --hash <h>
  dit sync <project> [--approve <proposal-id> --hash <hash> --actions <id,…> [--wait]]
  dit report <session> [--narrative-file <file>] | dit report list [--project <id>]
  dit history [query…]                         search past sessions
  dit registry [cards|drives]
  dit eject <card> [--allow-unverified]
  dit server start|stop|status
  dit open                                     open the web UI in the browser

Exit codes: 0 ok · 1 API error ({"error":{code,message,details}}) · 2 usage · 3 engine unreachable.
`;

function readVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return (JSON.parse(raw) as { version: string }).version;
}

export async function main(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        pretty: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        wait: { type: 'boolean' },
        cold: { type: 'boolean' },
        pause: { type: 'boolean' },
        resume: { type: 'boolean' },
        cancel: { type: 'boolean' },
        'allow-unverified': { type: 'boolean' },
        'no-rename': { type: 'boolean' },
        folder: { type: 'string', multiple: true },
        source: { type: 'string', multiple: true },
        dest: { type: 'string', multiple: true },
        'camera-offset': { type: 'string', multiple: true },
        project: { type: 'string' },
        map: { type: 'string' },
        drive: { type: 'string' },
        hash: { type: 'string' },
        approve: { type: 'string' },
        actions: { type: 'string' },
        name: { type: 'string' },
        start: { type: 'string' },
        end: { type: 'string' },
        zone: { type: 'string' },
        template: { type: 'string' },
        'month-label': { type: 'string' },
        'narrative-file': { type: 'string' },
      },
    });
  } catch (e) {
    err(`${JSON.stringify({ error: { code: 'INVALID_INPUT', message: (e as Error).message } })}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.version === true) {
    out(`${readVersion()}\n`);
    return 0;
  }
  const [cmd, ...rest] = positionals;
  if (values.help === true || cmd === undefined || cmd === 'help') {
    out(HELP);
    return cmd === undefined && values.help !== true ? 2 : 0;
  }
  const isPretty = values.pretty === true;
  try {
    const result = await runCommand(new ApiClient(), cmd, { positionals: rest, values });
    out(isPretty ? pretty(cmd, result) : `${JSON.stringify(result, null, 2)}\n`);
    const state = (result as { state?: unknown } | null)?.state;
    return state === 'failed' ? 1 : 0;
  } catch (e) {
    const ce =
      e instanceof CliError
        ? e
        : new CliError('INTERNAL', e instanceof Error ? e.message : String(e), {}, 1);
    const payload = { error: { code: ce.code, message: ce.message, details: ce.details } };
    err(
      isPretty
        ? `Error ${ce.code}: ${ce.message}\n${Object.keys(ce.details).length > 0 ? `${JSON.stringify(ce.details, null, 2)}\n` : ''}`
        : `${JSON.stringify(payload, null, 2)}\n`,
    );
    return ce.exitCode;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(
    process.argv.slice(2),
    (s) => process.stdout.write(s),
    (s) => process.stderr.write(s),
  ).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`${String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
