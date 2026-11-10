import { z } from 'zod';
import type { Category, ProjectSettings, TemplateKind } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { dayNumber, formatDayNumber, formatEuDate, projectMonthLabel } from './dates.js';
import { sanitizeSegment } from './sanitize.js';
import { foldKey, nfc } from './text.js';

/**
 * Editable folder template as a JSON tree. Each node is one folder level whose `segment` mixes
 * literal text and tokens; files are placed in the deepest node. v1 trees are chains
 * (at most one child per node).
 */
export interface TemplateNode {
  segment: string;
  children: TemplateNode[];
}
export interface FolderTemplate {
  schema: 1;
  kind: TemplateKind;
  root: TemplateNode;
}

export const TEMPLATE_TOKENS = [
  '{Location}',
  '{Name}',
  '{Month YYYY}',
  '{Category}',
  '{NN}',
  '{DD.MM.YYYY}',
] as const;
export type TemplateToken = (typeof TEMPLATE_TOKENS)[number];

/** Category folder words. `other` is not in the spec's list; it gets `Other` so nothing is unplaceable. */
export const CATEGORY_FOLDER: Record<Category, string> = {
  photo: 'Photos',
  video: 'Videos',
  audio: 'Audio',
  other: 'Other',
};

function chain(...segments: string[]): TemplateNode {
  const [first, ...rest] = segments;
  return { segment: first ?? '', children: rest.length === 0 ? [] : [chain(...rest)] };
}

export const BUILTIN_TEMPLATES: Readonly<Record<TemplateKind, FolderTemplate>> = {
  trip: {
    schema: 1,
    kind: 'trip',
    root: chain('Trip - {Location} - {Month YYYY}', '{Category}', 'Day {NN} - {DD.MM.YYYY}'),
  },
  event: {
    schema: 1,
    kind: 'event',
    root: chain('Event - {Name} - {Month YYYY}', '{Category}', 'Day {NN} - {DD.MM.YYYY}'),
  },
  project: {
    schema: 1,
    kind: 'project',
    root: chain('Project - {Name} - {Month YYYY}', '{Category}', 'Day {NN} - {DD.MM.YYYY}'),
  },
};

const MAX_DEPTH = 8;
const TOKEN_RE = /\{[^{}]*\}/gu;

const NodeSchema: z.ZodType<TemplateNode> = z.lazy(() =>
  z
    .object({
      segment: z.string().min(1),
      children: z.array(NodeSchema).max(1, 'v1 templates allow one child folder per level'),
    })
    .strict(),
);
const TemplateSchema = z
  .object({
    schema: z.literal(1),
    kind: z.enum(['trip', 'event', 'project']),
    root: NodeSchema,
  })
  .strict();

function levels(root: TemplateNode): TemplateNode[] {
  const out: TemplateNode[] = [];
  let node: TemplateNode | undefined = root;
  while (node !== undefined) {
    out.push(node);
    node = node.children[0];
  }
  return out;
}

/** Validates an (edited) template tree; INVALID_INPUT with the list of problems otherwise. */
export function parseTemplate(json: unknown): FolderTemplate {
  const parsed = TemplateSchema.safeParse(json);
  if (!parsed.success) {
    throw new DitError('INVALID_INPUT', 'Invalid folder template', { issues: parsed.error.issues });
  }
  const template = parsed.data;
  const problems: string[] = [];
  const nodes = levels(template.root);
  if (nodes.length > MAX_DEPTH) problems.push(`more than ${String(MAX_DEPTH)} levels`);
  let categoryLevels = 0;
  for (const node of nodes) {
    for (const token of node.segment.match(TOKEN_RE) ?? []) {
      if (!(TEMPLATE_TOKENS as readonly string[]).includes(token))
        problems.push(`unknown token ${token}`);
    }
    if (/[{}]/u.test(node.segment.replace(TOKEN_RE, '')))
      problems.push(`unbalanced brace in "${node.segment}"`);
    if (/[\\/]/u.test(node.segment)) problems.push(`"${node.segment}" contains a path separator`);
    if (node.segment.includes('{Category}')) {
      categoryLevels++;
      if (node.segment !== '{Category}') problems.push('{Category} must be a whole folder level');
    }
  }
  if (categoryLevels > 1) problems.push('{Category} may appear only once');
  if (problems.length > 0) {
    throw new DitError('INVALID_INPUT', `Invalid folder template: ${problems.join('; ')}`, {
      problems,
    });
  }
  return template;
}

/**
 * Category-level skip rule: when the project holds a single media type and its name already ends
 * with that type's folder word ("Wedding Photos" + only photos), the `{Category}` level is omitted.
 * `categoriesPresent` must describe the whole project (existing + planned files).
 */
export function shouldSkipCategoryLevel(
  projectName: string,
  categoriesPresent: Iterable<Category>,
): boolean {
  const present = new Set(categoriesPresent);
  if (present.size !== 1) return false;
  const [only] = [...present];
  if (only === undefined) return false;
  const word = foldKey(CATEGORY_FOLDER[only]);
  const name = foldKey(projectName.trim());
  if (!name.endsWith(word)) return false;
  const before = name.slice(0, name.length - word.length);
  return before === '' || !/[\p{L}\p{N}]$/u.test(before);
}

export interface FolderContext {
  settings: Pick<ProjectSettings, 'name' | 'monthLabel' | 'startDate'>;
  /** Every category the project holds (existing + planned). */
  categoriesPresent: Iterable<Category>;
}
export interface FolderTarget {
  category: Category;
  /** Local day of the file in the project zone, already shifted by the day cutoff (YYYY-MM-DD). */
  dayDate: string;
}
export interface RenderedFolder {
  segments: string[];
  /** Segments joined with '/', NFC. */
  relPath: string;
  /** Visible sanitization notes for the preview. */
  notes: string[];
  categoryLevelSkipped: boolean;
}

/** Resolves the folder of one file: e.g. `Trip - San Francisco - November 2026/Photos/Day 01 - 02.11.2026`. */
export function renderFolderPath(
  template: FolderTemplate,
  ctx: FolderContext,
  target: FolderTarget,
): RenderedFolder {
  const skip = shouldSkipCategoryLevel(ctx.settings.name, ctx.categoriesPresent);
  const values: Record<TemplateToken, () => string> = {
    '{Location}': () => nfc(ctx.settings.name.trim()),
    '{Name}': () => nfc(ctx.settings.name.trim()),
    '{Month YYYY}': () => projectMonthLabel(ctx.settings),
    '{Category}': () => CATEGORY_FOLDER[target.category],
    '{NN}': () => formatDayNumber(dayNumber(ctx.settings.startDate, target.dayDate)),
    '{DD.MM.YYYY}': () => formatEuDate(target.dayDate),
  };
  const segments: string[] = [];
  const notes: string[] = [];
  for (const node of levels(template.root)) {
    if (skip && node.segment === '{Category}') continue;
    const raw = node.segment.replace(TOKEN_RE, (token) => {
      const resolve = values[token as TemplateToken] as (() => string) | undefined;
      if (resolve === undefined)
        throw new DitError('INVALID_INPUT', `Unknown template token ${token}`, { token });
      return resolve();
    });
    const clean = sanitizeSegment(raw);
    if (clean.note !== null) notes.push(clean.note);
    segments.push(clean.value);
  }
  return { segments, relPath: segments.join('/'), notes, categoryLevelSkipped: skip };
}
