import fs from 'node:fs/promises';
import nodePath from 'node:path';
import type { ProjectFolderState, ProjectSettings } from '@dit/shared';
import {
  CATEGORY_FOLDER,
  foldKey,
  renderFolderPath,
  type FolderTemplate,
} from '../naming/index.js';
import { DIT_DIR } from '../registry/index.js';
import { scanSource } from '../scan/index.js';
import type { BasisDestination, DestinationInfo, PlannerDeps } from './types.js';
import { runWriteTest } from './write-test.js';

const PROJECT_META_DIRS = new Set([foldKey(DIT_DIR), 'ascmhl']);

async function readProjectId(dir: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(nodePath.join(dir, DIT_DIR, 'project.json'), 'utf8');
    const json: unknown = JSON.parse(raw);
    if (typeof json === 'object' && json !== null && 'projectId' in json) {
      const id = json.projectId;
      return typeof id === 'string' ? id : null;
    }
    return null;
  } catch {
    return null;
  }
}

async function topLevelDirs(root: string): Promise<string[]> {
  try {
    return (await fs.readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name.normalize('NFC'))
      .sort();
  } catch {
    return [];
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = nodePath.relative(
    foldKey(nodePath.resolve(parent)),
    foldKey(nodePath.resolve(child)),
  );
  return rel === '' || (!rel.startsWith('..') && !nodePath.isAbsolute(rel));
}

/** Destination root inside a source, or a source inside the destination's project folder (G1: blocked). */
export function overlapsSource(
  info: DestinationInfo,
  projectFolder: string,
  sourceRoots: readonly string[],
): boolean {
  if (info.isSourceVolume) return true;
  const projectAbs = nodePath.join(info.root, projectFolder);
  return sourceRoots.some((s) => isInside(info.root, s) || isInside(s, projectAbs));
}

/** Finds the project folder, indexes its files (read-only) and runs the write test. */
export async function analyzeDestination(
  info: DestinationInfo,
  ctx: {
    project: ProjectSettings;
    template: FolderTemplate;
    sourceRoots: readonly string[];
    writeTest: boolean;
    deps: PlannerDeps;
    platform: NodeJS.Platform;
  },
): Promise<BasisDestination> {
  const rendered =
    renderFolderPath(
      ctx.template,
      { settings: ctx.project, categoriesPresent: [] },
      { category: 'photo', dayDate: ctx.project.startDate },
    ).segments[0] ?? 'Project';
  const dirs = await topLevelDirs(info.root);
  let projectFolder = rendered;
  let state: ProjectFolderState = 'new';
  let renamedFrom: string | null = null;
  let collidedWith: string | null = null;
  let projectJsonFound = false;

  const ids = new Map<string, string | null>();
  for (const d of dirs) ids.set(d, await readProjectId(nodePath.join(info.root, d)));
  const own = dirs.find((d) => ids.get(d) === ctx.project.projectId);
  if (own !== undefined) {
    projectFolder = own;
    state = 'existing';
    projectJsonFound = true;
    if (foldKey(own) !== foldKey(rendered)) renamedFrom = rendered;
  } else {
    const same = dirs.find((d) => foldKey(d) === foldKey(rendered));
    if (same !== undefined && (ids.get(same) ?? null) === null) {
      projectFolder = same;
      state = 'adopted';
    } else if (same !== undefined) {
      // Another project's folder already has this name: never mix projects.
      collidedWith = same;
      const taken = new Set(dirs.map(foldKey));
      let n = 1;
      while (taken.has(foldKey(`${rendered}_${String(n)}`))) n++;
      projectFolder = `${rendered}_${String(n)}`;
    }
  }

  const existingFiles: { relPath: string; sizeBytes: number }[] = [];
  const existingCategories: string[] = [];
  if (state !== 'new') {
    const scan = await scanSource(nodePath.join(info.root, projectFolder));
    for (const e of scan.entries) {
      const top = foldKey(e.relPath.split('/')[0] ?? '');
      if (PROJECT_META_DIRS.has(top)) continue;
      existingFiles.push({ relPath: `${projectFolder}/${e.relPath}`, sizeBytes: e.sizeBytes });
    }
    for (const d of await topLevelDirs(nodePath.join(info.root, projectFolder))) {
      for (const [cat, word] of Object.entries(CATEGORY_FOLDER)) {
        if (foldKey(word) === foldKey(d)) existingCategories.push(cat);
      }
    }
  }
  const taken = new Set(existingFiles.map((f) => foldKey(f.relPath)));
  for (const k of ctx.deps.registryFor(info.destinationId)?.heldPathKeys(projectFolder) ?? [])
    taken.add(k);

  const blocked = info.readOnly || overlapsSource(info, projectFolder, ctx.sourceRoots);
  const writeTest =
    ctx.writeTest && !blocked
      ? await runWriteTest(info.root, ctx.deps.guard, ctx.deps.clock, ctx.platform)
      : null;

  return {
    info,
    projectFolder,
    projectFolderState: state,
    renamedFrom,
    collidedWith,
    projectJsonFound,
    takenKeys: [...taken].sort(),
    existingCategories,
    existingFiles,
    writeTest,
  };
}
