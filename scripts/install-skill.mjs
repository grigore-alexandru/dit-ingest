// Installs the Claude skill for this checkout: copies skill/dit-ingest into ~/.claude/skills, with the
// location of this folder filled in. Run it again after moving the folder or updating.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const target = path.join(claudeDir, 'skills', 'dit-ingest');

const skill = fs.readFileSync(path.join(repo, 'skill', 'dit-ingest', 'SKILL.md'), 'utf8');
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(
  path.join(target, 'SKILL.md'),
  skill.replaceAll('\r\n', '\n').replaceAll('<repo>', repo.split(path.sep).join('/')),
);
process.stdout.write(
  `Claude skill installed in ${target}\nStart a new Claude Code session to use it.\n`,
);
