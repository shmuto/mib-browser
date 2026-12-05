/**
 * The rebuild pipeline: what it works out about each file.
 *
 * IndexedDB does not exist here, so the two writes the pipeline performs are
 * stubbed out. Everything else - parsing, building, per-file bookkeeping - is
 * the real thing.
 */

import { describe, test, expect, mock, beforeAll } from 'bun:test';
import { join } from 'path';

const savedTrees: unknown[] = [];

beforeAll(() => {
  mock.module(join(import.meta.dir, '..', 'src', 'lib', 'indexeddb.ts'), () => ({
    saveMergedTree: async (tree: unknown) => { savedTrees.push(tree); },
    clearMergedTree: async () => {},
  }));
});

const { runRebuild } = await import('../src/lib/rebuild');

const BASE = `RB-BASE-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE, enterprises FROM SNMPv2-SMI;
rbBase   OBJECT IDENTIFIER ::= { enterprises 7777 }
rbAnchor OBJECT IDENTIFIER ::= { rbBase 1 }
rbLeaf OBJECT-TYPE
    SYNTAX      INTEGER
    MAX-ACCESS  read-only
    STATUS      current
    DESCRIPTION "a leaf"
    ::= { rbAnchor 1 }
END`;

// One definition lands, one has an anchor nothing defines
const PARTIAL = `RB-PARTIAL-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE FROM SNMPv2-SMI
        rbAnchor FROM RB-BASE-MIB;
rbPlaced OBJECT-TYPE
    SYNTAX      INTEGER
    MAX-ACCESS  read-only
    STATUS      current
    DESCRIPTION "lands under the imported anchor"
    ::= { rbAnchor 2 }
rbUnplaced OBJECT-TYPE
    SYNTAX      INTEGER
    MAX-ACCESS  read-only
    STATUS      current
    DESCRIPTION "nothing defines rbNowhere, and nothing imports it either"
    ::= { rbNowhere 1 }
END`;

describe('runRebuild', () => {
  test('builds a tree and counts what each file contributed', async () => {
    const result = await runRebuild({
      mibs: [{ id: 'base', fileName: 'rb-base.txt', mibName: 'RB-BASE-MIB', content: BASE }],
    });

    expect(result.ok).toBe(true);
    expect(result.files.find(f => f.id === 'base')?.nodeCount).toBe(3);
    expect(result.errorFiles).toEqual([]);
    expect(result.unplacedFiles).toBeUndefined();
  });

  test('names the file whose definitions could not be placed', async () => {
    const result = await runRebuild({
      mibs: [
        { id: 'base2', fileName: 'rb-base2.txt', mibName: 'RB-BASE-MIB', content: BASE },
        { id: 'partial', fileName: 'rb-partial.txt', mibName: 'RB-PARTIAL-MIB', content: PARTIAL },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.unplacedFiles).toEqual(['rb-partial.txt']);

    const partial = result.files.find(f => f.id === 'partial');
    // The definition that did resolve is still counted
    expect(partial?.nodeCount).toBe(1);
    expect(partial?.error).toContain('rbNowhere');
    expect(partial?.error).toContain('1 definition');

    // The file that resolved cleanly is left unmarked
    expect(result.files.find(f => f.id === 'base2')?.error).toBeUndefined();
  });

  test('reports two files that land different names on one OID', async () => {
    const renamedOld = `RB-OLD-MIB DEFINITIONS ::= BEGIN
IMPORTS enterprises FROM SNMPv2-SMI;
rbOldName OBJECT IDENTIFIER ::= { enterprises 7778 }
END`;
    const renamedNew = `RB-NEW-MIB DEFINITIONS ::= BEGIN
IMPORTS enterprises FROM SNMPv2-SMI;
rbNewName OBJECT IDENTIFIER ::= { enterprises 7778 }
END`;

    const result = await runRebuild({
      mibs: [
        { id: 'old', fileName: 'rb-old.txt', mibName: 'RB-OLD-MIB', content: renamedOld },
        { id: 'new', fileName: 'rb-new.txt', mibName: 'RB-NEW-MIB', content: renamedNew },
      ],
    });

    // Both files are told about it, which is what pairs them in the panel
    for (const [id, own, other] of [
      ['old', 'rbOldName', 'rbNewName'],
      ['new', 'rbNewName', 'rbOldName'],
    ] as const) {
      const conflicts = result.files.find(f => f.id === id)?.conflicts;
      expect(conflicts).toHaveLength(1);
      expect(conflicts![0].oid).toBe('1.3.6.1.4.1.7778');
      expect(conflicts![0].name).toBe(own);
      expect(conflicts![0].differences).toEqual([
        { field: 'name', existingValue: other, newValue: own },
      ]);
      // The kind is what stops the panel offering to delete one of two
      // perfectly good modules
      expect(conflicts![0].kind).toBe('oid');
    }
  });

  test('does not call a node that only one file defines a conflict', async () => {
    const result = await runRebuild({
      mibs: [{ id: 'base4', fileName: 'rb-base4.txt', mibName: 'RB-BASE-MIB', content: BASE }],
    });

    expect(result.files.every(f => f.conflicts === undefined)).toBe(true);
  });

  test('excludes a file whose imported module is missing and says which', async () => {
    const needsMissing = `RB-NEEDS-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE FROM SNMPv2-SMI
        absentAnchor FROM RB-ABSENT-MIB;
rbNeeds OBJECT-TYPE
    SYNTAX      INTEGER
    MAX-ACCESS  read-only
    STATUS      current
    DESCRIPTION "its anchor lives in a file that is not loaded"
    ::= { absentAnchor 1 }
END`;

    const result = await runRebuild({
      mibs: [
        { id: 'base3', fileName: 'rb-base3.txt', mibName: 'RB-BASE-MIB', content: BASE },
        { id: 'needs', fileName: 'rb-needs.txt', mibName: 'RB-NEEDS-MIB', content: needsMissing },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.errorFiles).toEqual(['rb-needs.txt']);

    const needs = result.files.find(f => f.id === 'needs');
    expect(needs?.missingDependencies).toEqual(['RB-ABSENT-MIB']);
    expect(needs?.nodeCount).toBe(0);
  });

  test('does not exclude importers when the imported module is loaded but lacks one anchor', async () => {
    // Same shape as LibreNMS's ALCATEL-IND1-BASE: an AOS6 and an AOS7 copy
    // of one module, where the loaded copy lacks an anchor that a module
    // written for the other copy hangs off. That one importer has
    // unplaceable definitions; the others that import the module are fine.
    const otherVersionNeeds = `RB-OLDVER-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE FROM SNMPv2-SMI
        rbOnlyInOtherVersion FROM RB-BASE-MIB;
rbOldVer OBJECT-TYPE
    SYNTAX      INTEGER
    MAX-ACCESS  read-only
    STATUS      current
    DESCRIPTION "its anchor is defined only in the other copy of RB-BASE-MIB"
    ::= { rbOnlyInOtherVersion 1 }
END`;
    const fine = `RB-FINE-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE FROM SNMPv2-SMI
        rbAnchor FROM RB-BASE-MIB;
rbFine OBJECT-TYPE
    SYNTAX      INTEGER
    MAX-ACCESS  read-only
    STATUS      current
    DESCRIPTION "its anchor is in the loaded copy"
    ::= { rbAnchor 3 }
END`;

    const result = await runRebuild({
      mibs: [
        { id: 'base5', fileName: 'rb-base5.txt', mibName: 'RB-BASE-MIB', content: BASE },
        { id: 'oldver', fileName: 'rb-oldver.txt', mibName: 'RB-OLDVER-MIB', content: otherVersionNeeds },
        { id: 'fine', fileName: 'rb-fine.txt', mibName: 'RB-FINE-MIB', content: fine },
      ],
    });

    expect(result.ok).toBe(true);
    // RB-BASE-MIB is loaded, so nothing is excluded as a missing dependency
    expect(result.errorFiles).toEqual([]);
    expect(result.files.every(f => f.missingDependencies === undefined)).toBe(true);

    expect(result.files.find(f => f.id === 'fine')?.nodeCount).toBe(1);
    expect(result.files.find(f => f.id === 'fine')?.error).toBeUndefined();

    // The importer that needs the absent anchor says which one
    expect(result.unplacedFiles).toEqual(['rb-oldver.txt']);
    expect(result.files.find(f => f.id === 'oldver')?.error).toContain('rbOnlyInOtherVersion');
  });

  test('reports differing definitions in two files of the same module, with the OID', async () => {
    const version = (description: string) => `RB-DUP-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE, enterprises FROM SNMPv2-SMI;
rbDup OBJECT IDENTIFIER ::= { enterprises 7779 }
rbDupLeaf OBJECT-TYPE
    SYNTAX      INTEGER
    MAX-ACCESS  read-only
    STATUS      current
    DESCRIPTION "${description}"
    ::= { rbDup 1 }
END`;

    const result = await runRebuild({
      mibs: [
        { id: 'dup-a', fileName: 'rb-dup-a.txt', mibName: 'RB-DUP-MIB', content: version('first') },
        { id: 'dup-b', fileName: 'rb-dup-b.txt', mibName: 'RB-DUP-MIB', content: version('second') },
      ],
    });

    for (const [id, own, other] of [
      ['dup-a', 'first', 'second'],
      ['dup-b', 'second', 'first'],
    ] as const) {
      const conflicts = result.files.find(f => f.id === id)?.conflicts;
      expect(conflicts).toHaveLength(1);
      expect(conflicts![0].kind).toBe('module');
      expect(conflicts![0].name).toBe('rbDupLeaf');
      expect(conflicts![0].oid).toBe('1.3.6.1.4.1.7779.1');
      expect(conflicts![0].differences).toEqual([
        { field: 'description', existingValue: other, newValue: own },
      ]);
    }
  });

  test('re-parses when content changes for the same id and drops cache on clearParseCache', async () => {
    const { clearParseCache } = await import('../src/lib/rebuild');
    const v1 = `RB-FP-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE, enterprises FROM SNMPv2-SMI;
rbFpRoot OBJECT IDENTIFIER ::= { enterprises 7780 }
rbFpOne OBJECT-TYPE
    SYNTAX INTEGER
    MAX-ACCESS read-only
    STATUS current
    DESCRIPTION "version one"
    ::= { rbFpRoot 1 }
END`;
    const v2 = `RB-FP-MIB DEFINITIONS ::= BEGIN
IMPORTS OBJECT-TYPE, enterprises FROM SNMPv2-SMI;
rbFpRoot OBJECT IDENTIFIER ::= { enterprises 7780 }
rbFpOne OBJECT-TYPE
    SYNTAX INTEGER
    MAX-ACCESS read-only
    STATUS current
    DESCRIPTION "version two"
    ::= { rbFpRoot 1 }
rbFpTwo OBJECT-TYPE
    SYNTAX INTEGER
    MAX-ACCESS read-only
    STATUS current
    DESCRIPTION "added leaf"
    ::= { rbFpRoot 2 }
END`;

    const r1 = await runRebuild({
      mibs: [{ id: 'fp-1', fileName: 'rb-fp.txt', mibName: 'RB-FP-MIB', content: v1 }],
    });
    expect(r1.files.find(f => f.id === 'fp-1')?.nodeCount).toBe(2);

    const r2 = await runRebuild({
      mibs: [{ id: 'fp-1', fileName: 'rb-fp.txt', mibName: 'RB-FP-MIB', content: v2 }],
    });
    expect(r2.files.find(f => f.id === 'fp-1')?.nodeCount).toBe(3);

    clearParseCache();
    const r3 = await runRebuild({
      mibs: [{ id: 'fp-1', fileName: 'rb-fp.txt', mibName: 'RB-FP-MIB' }],
    });
    expect(r3.missingContentIds).toEqual(['fp-1']);
  });

  test('invokes custom persistTree hook when provided', async () => {
    let customPersisted = false;
    await runRebuild(
      { mibs: [{ id: 'persist-1', fileName: 'rb-base.txt', mibName: 'RB-BASE-MIB', content: BASE }] },
      undefined,
      {
        persistTree: async () => {
          customPersisted = true;
        },
      }
    );
    expect(customPersisted).toBe(true);
  });
});
