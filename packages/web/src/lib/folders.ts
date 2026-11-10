import type { FolderProgress } from '@dit/shared';

export interface FolderNode {
  name: string;
  path: string;
  /** Files placed directly in this folder. */
  own: { done: number; total: number };
  /** Totals of the whole subtree (own + descendants). */
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  children: FolderNode[];
}

function node(name: string, path: string): FolderNode {
  return {
    name,
    path,
    own: { done: 0, total: 0 },
    done: 0,
    total: 0,
    bytesDone: 0,
    bytesTotal: 0,
    children: [],
  };
}

/**
 * Builds the destination folder tree from the server's per-folder counters. Intermediate folders
 * that hold no files themselves are created and show the sum of their subtree.
 */
export function buildFolderTree(folders: readonly FolderProgress[], rootName = ''): FolderNode {
  const root = node(rootName, '');
  const index = new Map<string, FolderNode>([['', root]]);
  for (const f of folders) {
    const parts = f.path.split('/').filter((p) => p.length > 0);
    let parent = root;
    let acc = '';
    const chain: FolderNode[] = [root];
    for (const part of parts) {
      acc = acc === '' ? part : `${acc}/${part}`;
      let child = index.get(acc);
      if (!child) {
        child = node(part, acc);
        index.set(acc, child);
        parent.children.push(child);
      }
      chain.push(child);
      parent = child;
    }
    parent.own.done += f.done;
    parent.own.total += f.total;
    // The leaf and all its ancestors accumulate the subtree sums.
    for (const n of chain) {
      n.done += f.done;
      n.total += f.total;
      n.bytesDone += f.bytesDone;
      n.bytesTotal += f.bytesTotal;
    }
  }
  sortTree(root);
  return root;
}

function sortTree(n: FolderNode): void {
  n.children.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  n.children.forEach(sortTree);
}

/** Depth-first flattening with depth, for list rendering. */
export function flattenTree(root: FolderNode): { node: FolderNode; depth: number }[] {
  const out: { node: FolderNode; depth: number }[] = [];
  const walk = (n: FolderNode, depth: number) => {
    out.push({ node: n, depth });
    n.children.forEach((c) => {
      walk(c, depth + 1);
    });
  };
  root.children.forEach((c) => {
    walk(c, 0);
  });
  return out;
}
