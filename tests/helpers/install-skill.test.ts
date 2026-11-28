import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repo = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../..');
let tmp = '';

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('scripts/install-skill.mjs', () => {
  it('installs the Claude skill pointing at this checkout', () => {
    tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-skill-'));
    execFileSync(process.execPath, [nodePath.join(repo, 'scripts/install-skill.mjs')], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: tmp },
    });
    const skill = fs.readFileSync(nodePath.join(tmp, 'skills/dit-ingest/SKILL.md'), 'utf8');
    expect(skill).toMatch(/^---\nname: dit-ingest\n/);
    expect(skill).not.toContain('<repo>');
    expect(skill).toContain(
      `node "${repo.split(nodePath.sep).join('/')}/packages/cli/dist/index.js"`,
    );
  });
});
