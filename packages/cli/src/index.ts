#!/usr/bin/env node
import { readFileSync } from 'node:fs';

interface PackageJson {
  version: string;
}

function readVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return (JSON.parse(raw) as PackageJson).version;
}

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${readVersion()}\n`);
} else {
  process.stderr.write('Usage: dit --version\n');
  process.exitCode = 1;
}
