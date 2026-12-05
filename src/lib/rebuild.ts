/**
 * The rebuild pipeline: parse every stored MIB, merge them into one tree,
 * work out the per-file bookkeeping, and persist the tree.
 *
 * Lives here rather than in the hook so it can run either in a Web Worker or,
 * if workers are unavailable, on the main thread. It deliberately takes and
 * returns plain data: everything crossing the worker boundary is structured
 * cloned, so file contents are only sent for files the parse cache does not
 * already hold.
 */

import type {
  MibNode,
  MibConflict,
  ParsedModule,
  TextualConvention,
} from '../types/mib';
import { parseMibModule } from './mib-parser';
import { MibTreeBuilder } from './mib-tree-builder';
import { saveMergedTree, clearMergedTree } from './indexeddb';

/** One stored MIB, with its content omitted when the cache already holds it */
export interface RebuildInputMib {
  id: string;
  fileName: string;
  mibName?: string;
  content?: string;
}

export interface RebuildInput {
  mibs: RebuildInputMib[];
}

/** What the rebuild worked out about one file */
export interface RebuildFileResult {
  id: string;
  nodeCount: number;
  conflicts?: MibConflict[];
  error?: string;
  missingDependencies?: string[];
}

export interface RebuildResult {
  /** false when no tree could be built at all; the stored tree is cleared */
  ok: boolean;
  tree: MibNode[];
  textualConventions?: TextualConvention[];
  files: RebuildFileResult[];
  /** File names excluded from the build because a dependency was missing */
  errorFiles: string[];
  /** File names that contributed some definitions but not all of them */
  unplacedFiles?: string[];
  /** Ids whose parse is now cached, so the caller can skip sending them next time */
  cachedIds: string[];
  /**
   * Ids that arrived without content and were not in the cache. When this is
   * set the result is meaningless and the caller must resend with content.
   */
  missingContentIds?: string[];
  /** Estimated byte size of the persisted mergedTree record in IndexedDB */
  treeByteSize?: number;
}

export interface RunRebuildOptions {
  /** Custom persistence hook (used by the worker to persist an already-packed tree) */
  persistTree?: (tree: MibNode[], textualConventions: TextualConvention[]) => Promise<number | void>;
}

/**
 * Compact 128-bit + length content fingerprint.
 *
 * Lets `parseCache` detect content changes without pinning tens of megabytes
 * of raw MIB source text in the worker heap for the entire session.
 */
function fingerprintContent(content: string): string {
  const len = content.length;
  let h1 = 0x811c9dc5 ^ len;
  let h2 = 0x01000193 ^ len;
  let h3 = 0x9e3779b9 ^ len;
  let h4 = 0x85ebca6b ^ len;

  for (let i = 0; i < len; i++) {
    const c = content.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (c ^ (i >>> 8)), 0xc2b2ae35);
    h4 = Math.imul((h4 + c) ^ (h1 >>> 16), 0x27d4eb2d);
  }

  return `${len}:${h1 >>> 0}:${h2 >>> 0}:${h3 >>> 0}:${h4 >>> 0}`;
}

// Parsed modules from earlier rebuilds, keyed by MIB id. Only the file that
// changed can have a different body, so the rest are reused. Held in memory on
// purpose: a page reload does not rebuild - it renders the stored tree - so
// persisting this would buy nothing and cost a serialization round trip.
// In the worker it lives only as long as the worker does, which rebuild-client
// shuts down after WORKER_IDLE_MS idle; the main-thread fallback clears it
// after every rebuild.
// Only a compact fingerprint (not the raw MIB text) is kept alongside each
// parsed module.
const parseCache = new Map<string, { fingerprint: string; module: ParsedModule }>();

/**
 * Seed the cache with a parse that has already been done elsewhere.
 * Not used by the upload path, which only validates files
 * (validateMibContent) and leaves the full parse to the rebuild.
 */
export function primeParseCache(id: string, content: string, module: ParsedModule): void {
  parseCache.set(id, { fingerprint: fingerprintContent(content), module });
}

/** Drop all cached parses (e.g. when the user clears all stored MIBs) */
export function clearParseCache(): void {
  parseCache.clear();
}

function getCachedIds(): string[] {
  return Array.from(parseCache.keys());
}

/**
 * Run a full rebuild.
 *
 * `onResult` is called with the finished result *before* the tree is written,
 * so a caller can show it without waiting on the slowest step.
 */
export async function runRebuild(
  input: RebuildInput,
  onResult?: (result: RebuildResult) => void,
  options?: RunRebuildOptions
): Promise<RebuildResult> {
  const { mibs } = input;

  // Drop cache entries for MIBs that no longer exist
  const liveIds = new Set(mibs.map(mib => mib.id));
  for (const id of parseCache.keys()) {
    if (!liveIds.has(id)) parseCache.delete(id);
  }

  // Resolve every file to a parsed module, reusing unchanged parses
  const missingContentIds: string[] = [];
  const allModules: ParsedModule[] = [];

  for (const mib of mibs) {
    const cached = parseCache.get(mib.id);

    if (mib.content === undefined) {
      if (!cached) {
        missingContentIds.push(mib.id);
        continue;
      }
      allModules.push(cached.module);
      continue;
    }

    const fingerprint = fingerprintContent(mib.content);
    if (cached && cached.fingerprint === fingerprint) {
      allModules.push(cached.module);
      continue;
    }

    try {
      const module = parseMibModule(mib.content, mib.fileName);
      parseCache.set(mib.id, { fingerprint, module });
      allModules.push(module);
    } catch (error) {
      // The file name is passed as its own argument, not interpolated into
      // the first one: console.* treats that as a format string, and the name
      // comes from a file the user chose.
      console.error('Failed to parse MIB file:', mib.fileName, error);
    }
  }

  if (missingContentIds.length > 0) {
    // Reported through onResult as well: the caller decides what to do with a
    // result carrying missingContentIds (it resends with content rather than
    // publishing it), and without this it would only ever see the empty
    // fallback result and treat the empty tree as the answer.
    const incomplete: RebuildResult = {
      ok: false,
      tree: [],
      files: [],
      errorFiles: [],
      cachedIds: getCachedIds(),
      missingContentIds,
    };
    onResult?.(incomplete);
    return incomplete;
  }

  const mibsById = new Map(mibs.map(mib => [mib.id, mib]));
  const mibsByFileName = new Map(mibs.map(mib => [mib.fileName, mib]));
  const fileResults = new Map<string, RebuildFileResult>();

  // Build the tree, dropping modules whose dependencies are missing and retrying
  let tree: MibNode[] | undefined;
  let modules = [...allModules];
  const errorFiles = new Set<string>();
  let lastMissingMibs: string[] = [];

  const maxRetries = 10;
  let retryCount = 0;

  // Definitions that found no parent: they are in no tree, so the file they
  // came from has to say so rather than just showing a lower node count
  let unresolved: ReturnType<MibTreeBuilder['getUnresolvedOrphans']> = [];

  while (retryCount < maxRetries) {
    const builder = new MibTreeBuilder();
    try {
      tree = builder.buildTree(modules);
      unresolved = builder.getUnresolvedOrphans();
      break;
    } catch (buildError) {
      const errorMessage = buildError instanceof Error ? buildError.message : 'Unknown error';
      const match = errorMessage.match(/Missing MIB dependencies: ([^.]+)/);

      if (match) {
        const missingMibs = match[1].split(',').map(s => s.trim());

        // Exit if looping on the same missing MIBs
        if (JSON.stringify(missingMibs.sort()) === JSON.stringify(lastMissingMibs.sort())) {
          break;
        }
        lastMissingMibs = missingMibs;

        const modulesToRemove: string[] = [];
        for (const module of modules) {
          const dependsOnMissing = missingMibs.filter(missingMib =>
            Array.from(module.imports.values()).includes(missingMib)
          );

          if (dependsOnMissing.length > 0) {
            modulesToRemove.push(module.fileName);
            errorFiles.add(module.fileName);

            const mib = mibsByFileName.get(module.fileName);
            if (mib) {
              fileResults.set(mib.id, {
                id: mib.id,
                nodeCount: 0,
                error: `Missing MIB dependencies: ${dependsOnMissing.join(', ')}`,
                missingDependencies: dependsOnMissing,
              });
            }
          }
        }

        if (modulesToRemove.length > 0) {
          modules = modules.filter(m => !modulesToRemove.includes(m.fileName));
          retryCount++;
          continue;
        }
      }

      break;
    }
  }

  // Nothing could be built - report the dependency errors and clear the tree
  if (!tree || modules.length === 0) {
    const failed: RebuildResult = {
      ok: false,
      tree: [],
      files: Array.from(fileResults.values()),
      errorFiles: Array.from(errorFiles),
      cachedIds: getCachedIds(),
      treeByteSize: 0,
    };
    onResult?.(failed);
    await clearMergedTree();
    return failed;
  }

  // Collect the TEXTUAL-CONVENTIONs seen while parsing, including from files
  // excluded from the build, so a type defined in a file with a missing
  // dependency still resolves in the details panel
  const textualConventions: TextualConvention[] = [];
  const seenTcNames = new Set<string>();
  for (const module of allModules) {
    for (const tc of module.textualConventions ?? []) {
      if (!seenTcNames.has(tc.name)) {
        seenTcNames.add(tc.name);
        textualConventions.push(tc);
      }
    }
  }

  const validMibs = mibs.filter(mib => !errorFiles.has(mib.fileName));
  const builtModuleByFileName = new Map(modules.map(m => [m.fileName, m]));

  // Group files by module name so duplicate definitions can be compared
  const mibsByModuleName = new Map<string, RebuildInputMib[]>();
  const duplicateModuleNames = new Set<string>();
  for (const mib of validMibs) {
    const key = mib.mibName ?? '';
    let group = mibsByModuleName.get(key);
    if (!group) {
      group = [];
      mibsByModuleName.set(key, group);
    }
    group.push(mib);
    if (group.length === 2) {
      duplicateModuleNames.add(key);
    }
  }

  // Single pass over the built tree:
  // 1. Count nodes contributed by each file
  // 2. Collect OIDs shared by multiple nodes (for cross-module OID collision reporting)
  // 3. Index "module::name" -> node ONLY for modules declared by >1 file (needed by conflict reporting)
  const nodeCountByFile = new Map<string, number>();
  const firstNodeByOid = new Map<string, MibNode>();
  const sharedOids = new Map<string, MibNode[]>();
  const nodeByModuleAndName = duplicateModuleNames.size > 0 ? new Map<string, MibNode>() : null;

  const stack: MibNode[] = [];
  for (let i = tree.length - 1; i >= 0; i--) stack.push(tree[i]);

  while (stack.length > 0) {
    const node = stack.pop()!;

    if (node.fileName) {
      nodeCountByFile.set(node.fileName, (nodeCountByFile.get(node.fileName) || 0) + 1);

      const first = firstNodeByOid.get(node.oid);
      if (!first) {
        firstNodeByOid.set(node.oid, node);
      } else {
        const group = sharedOids.get(node.oid);
        if (group) {
          group.push(node);
        } else {
          sharedOids.set(node.oid, [first, node]);
        }
      }
    }

    if (nodeByModuleAndName && node.mibName && duplicateModuleNames.has(node.mibName)) {
      const key = `${node.mibName}::${node.name}`;
      if (!nodeByModuleAndName.has(key)) {
        nodeByModuleAndName.set(key, node);
      }
    }

    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }

  // File name -> the collisions its nodes are part of
  const oidCollisionsByFile = new Map<string, MibConflict[]>();
  for (const [oid, sharing] of sharedOids) {
    for (const node of sharing) {
      for (const other of sharing) {
        if (other === node || other.fileName === node.fileName) continue;
        if (other.name === node.name) continue; // The same definition, not a collision

        const conflict: MibConflict = {
          kind: 'oid',
          oid,
          name: node.name,
          existingFile: other.fileName!,
          newFile: node.fileName!,
          differences: [{ field: 'name', existingValue: other.name, newValue: node.name }],
        };

        const existing = oidCollisionsByFile.get(node.fileName!);
        if (existing) {
          existing.push(conflict);
        } else {
          oidCollisionsByFile.set(node.fileName!, [conflict]);
        }
      }
    }
  }

  // Unplaced definitions, by the file they came from
  const unplacedByFile = new Map<string, typeof unresolved>();
  for (const orphan of unresolved) {
    const fileName = orphan.fileName;
    if (!fileName) continue;
    if (!unplacedByFile.has(fileName)) unplacedByFile.set(fileName, []);
    unplacedByFile.get(fileName)!.push(orphan);
  }

  const describeUnplaced = (orphans: typeof unresolved): string => {
    const anchors = Array.from(new Set(orphans.map(orphan => orphan.missingAnchor).filter(Boolean)));
    const shown = anchors.slice(0, 3).join(', ');
    const rest = anchors.length > 3 ? `, and ${anchors.length - 3} more` : '';
    const count = orphans.length === 1 ? '1 definition' : `${orphans.length} definitions`;
    return `${count} could not be placed: no node named ${shown}${rest} was found`;
  };

  // Pre-index objects by name for modules that appear in multiple files
  const objectsByFile = new Map<string, Map<string, ParsedModule['objects'][number]>>();
  const getObjectsMap = (fileName: string, mod: ParsedModule) => {
    let map = objectsByFile.get(fileName);
    if (!map) {
      map = new Map(mod.objects.map(o => [o.name, o]));
      objectsByFile.set(fileName, map);
    }
    return map;
  };

  for (const mib of validMibs) {
    const conflicts: MibConflict[] = [];
    const moduleName = mib.mibName ?? '';
    const sameModuleMibs = mibsByModuleName.get(moduleName);

    if (sameModuleMibs && sameModuleMibs.length > 1) {
      const thisModule = builtModuleByFileName.get(mib.fileName);

      if (thisModule) {
        const thisObjects = getObjectsMap(mib.fileName, thisModule);

        for (const otherMib of sameModuleMibs) {
          if (otherMib.id === mib.id) continue;

          const otherModule = builtModuleByFileName.get(otherMib.fileName);
          if (!otherModule) continue;

          const otherObjects = getObjectsMap(otherMib.fileName, otherModule);

          for (const [name, thisObj] of thisObjects) {
            const otherObj = otherObjects.get(name);
            if (!otherObj) continue;

            const differences: { field: string; existingValue: string; newValue: string }[] = [];
            const fieldsToCheck: (keyof typeof thisObj)[] = ['type', 'syntax', 'access', 'status', 'description', 'variables'];

            for (const field of fieldsToCheck) {
              const thisValue = String(thisObj[field] || '');
              const otherValue = String(otherObj[field] || '');

              if (thisValue && otherValue && thisValue !== otherValue) {
                differences.push({
                  field,
                  existingValue: otherValue.length > 200 ? otherValue.substring(0, 200) + '...' : otherValue,
                  newValue: thisValue.length > 200 ? thisValue.substring(0, 200) + '...' : thisValue,
                });
              }
            }

            if (differences.length > 0) {
              const treeNode = nodeByModuleAndName?.get(`${moduleName}::${name}`);
              conflicts.push({
                kind: 'module',
                oid: treeNode?.oid || 'unknown',
                name,
                existingFile: otherMib.fileName,
                newFile: mib.fileName,
                differences,
              });
            }
          }
        }
      }
    }

    const unplaced = unplacedByFile.get(mib.fileName);
    conflicts.push(...(oidCollisionsByFile.get(mib.fileName) ?? []));

    fileResults.set(mib.id, {
      id: mib.id,
      nodeCount: nodeCountByFile.get(mib.fileName) || 0,
      conflicts: conflicts.length > 0 ? conflicts : undefined,
      error: unplaced ? describeUnplaced(unplaced) : undefined,
      missingDependencies: undefined,
    });
  }

  // Files that were excluded keep the error recorded during the retry loop
  for (const fileName of errorFiles) {
    const mib = mibsByFileName.get(fileName);
    if (mib && !fileResults.has(mib.id)) {
      fileResults.set(mib.id, { id: mib.id, nodeCount: 0 });
    }
  }

  const unplacedFiles = Array.from(unplacedByFile.keys()).filter(
    fileName => !errorFiles.has(fileName)
  );

  const files = Array.from(fileResults.values()).filter(f => mibsById.has(f.id));
  const errorFileList = Array.from(errorFiles);

  // Release temporary bookkeeping maps before packing and persisting the tree
  firstNodeByOid.clear();
  sharedOids.clear();
  nodeByModuleAndName?.clear();
  objectsByFile.clear();
  builtModuleByFileName.clear();
  mibsByModuleName.clear();
  nodeCountByFile.clear();
  oidCollisionsByFile.clear();
  unplacedByFile.clear();
  fileResults.clear();

  const result: RebuildResult = {
    ok: true,
    tree,
    textualConventions,
    files,
    errorFiles: errorFileList,
    unplacedFiles: unplacedFiles.length > 0 ? unplacedFiles : undefined,
    cachedIds: getCachedIds(),
  };

  // Hand the result over before persisting: writing the tree is the slowest
  // step and nothing on screen depends on it having finished
  onResult?.(result);

  const persist = options?.persistTree ?? saveMergedTree;
  const savedBytes = await persist(tree, textualConventions);
  if (typeof savedBytes === 'number') {
    result.treeByteSize = savedBytes;
  }

  return result;
}
