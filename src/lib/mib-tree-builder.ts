/**
 * MIB Tree Builder - 3-pass approach implementation
 * Based on design.md specifications
 */

import type { MibNode, ParsedModule, TreeBuildNode } from '../types/mib';

// Shared immutable empty array for leaf nodes (~95%+ of a MIB tree)
const EMPTY_CHILDREN: MibNode[] = Object.freeze([]) as unknown as MibNode[];

// Reusable 2-slot tuple for building flat OID strings (`parentOid.subid`).
// Template literals (`${parentOid}.${subid}`) build deep V8 ConsString chains
// along the tree depth (~25–35 MB overhead on 62k nodes); `Array.join('.')`
// allocates a single flat one-byte string directly.
const OID_PAIR: [string, number | string] = ['', 0];

export class MibTreeBuilder {
  // Internal maps accumulate across a build, so a builder may build only once.
  private used = false;

  // Nested Symbol Map: ModuleName -> (ObjectName -> TreeBuildNode)
  // Avoids concatenating `"ModuleName::ObjectName"` strings on every register and lookup.
  private moduleSymbols: Map<string, Map<string, TreeBuildNode>>;

  // Cross-module unique name lookup: maps an ObjectName to its single TreeBuildNode,
  // or `null` once a second node shares that name (only unique names are used as fallback).
  private uniqueNameMap: Map<string, TreeBuildNode | null>;

  // IMPORTS information: Map<"TargetModule", Map<"Symbol", "SourceModule">>
  private importsMap: Map<string, Map<string, string>>;

  // Orphan Nodes (nodes whose parent was not found in Pass 2)
  private orphanNodes: TreeBuildNode[];

  // Root nodes (iso, org, dod, internet, etc.)
  private seedNodes: TreeBuildNode[];

  // Seed node lookup by name (avoids a linear scan per parent resolution)
  private seedMap: Map<string, TreeBuildNode>;

  // Seed node lookup by OID (for numeric root arc assignments like `{ 1 3 6 ... }`)
  private seedByOid: Map<string, TreeBuildNode>;

  // Nodes that were merged into an equivalent node, and what they became.
  // A module that re-declares an anchor another module already declared gets
  // its duplicate merged away; anything still resolving to the duplicate has
  // to follow it to the survivor, or it would be linked under a node that is
  // no longer part of the tree and disappear.
  private mergedInto: Map<TreeBuildNode, TreeBuildNode>;

  // Per-parent index of "name|subid" -> child node (created lazily once a parent
  // reaches CHILD_INDEX_THRESHOLD children so small internal nodes don't allocate Maps,
  // while wide parents like `enterprises` still stay O(1)).
  private childIndex: Map<TreeBuildNode, Map<string, TreeBuildNode>>;

  private static readonly CHILD_INDEX_THRESHOLD = 8;

  constructor() {
    this.moduleSymbols = new Map();
    this.uniqueNameMap = new Map();
    this.importsMap = new Map();
    this.orphanNodes = [];
    this.seedNodes = [];
    this.seedMap = new Map();
    this.seedByOid = new Map();
    this.childIndex = new Map();
    this.mergedInto = new Map();
    this.registerSeedNodes();
  }

  private getOrCreateModuleMap(moduleName: string): Map<string, TreeBuildNode> {
    let map = this.moduleSymbols.get(moduleName);
    if (!map) {
      map = new Map();
      this.moduleSymbols.set(moduleName, map);
    }
    return map;
  }

  private registerUniqueName(name: string, node: TreeBuildNode): void {
    const existing = this.uniqueNameMap.get(name);
    if (existing === undefined) {
      this.uniqueNameMap.set(name, node);
    } else if (existing !== null) {
      this.uniqueNameMap.set(name, null);
    }
  }

  /**
   * Main processing: build tree from multiple parsed modules
   * @param modules ParsedModule array
   * @returns Root node array (MibNode[])
   * @throws Error if orphan nodes remain (missing MIB dependencies)
   */
  public buildTree(modules: ParsedModule[]): MibNode[] {
    if (this.used) {
      throw new Error('MibTreeBuilder is single-use: construct a new builder for each build.');
    }
    this.used = true;

    // Pass 1: Symbol Registration
    this.pass1_registerSymbols(modules);

    // Pass 2: Parent Linking
    this.pass2_linkParents();

    // Pass 2.5: Orphan Rescue (multiple retries)
    this.pass2_5_rescueOrphans();

    // Check for orphan nodes and throw error if missing dependencies
    if (this.orphanNodes.length > 0) {
      const missingMibs = this.detectMissingMibs();
      if (missingMibs.size > 0) {
        const missingList = Array.from(missingMibs).join(', ');
        throw new Error(`Missing MIB dependencies: ${missingList}. Please upload these MIB files first.`);
      }
    }

    // Pass 3: OID Computation
    this.pass3_computeOids();

    // Release large resolution maps before converting to MibNode[] to lower
    // peak heap (`orphanNodes` and the 25 seed references stay intact).
    this.moduleSymbols.clear();
    this.uniqueNameMap.clear();
    this.importsMap.clear();
    this.childIndex.clear();
    this.mergedInto.clear();

    // Return tree from seeds
    return this.buildTreeFromSeeds();
  }

  /**
   * Detect missing MIB files based on orphan nodes and IMPORTS information
   */
  private detectMissingMibs(): Set<string> {
    const missingMibs = new Set<string>();

    for (let i = 0; i < this.orphanNodes.length; i++) {
      const node = this.orphanNodes[i];
      const parentName = node.parentName;
      if (!parentName) continue;

      // Check IMPORTS information for this module
      const imports = this.importsMap.get(node.moduleName);
      const sourceModule = imports?.get(parentName);
      // A source module that is loaded is not missing: it just does not
      // define this symbol (e.g. LibreNMS ships ALCATEL-IND1-BASE for both
      // AOS6 and AOS7, and each defines anchors the other lacks). Reporting
      // it as missing would drop every module that imports it, not only the
      // ones that need the absent symbol. Leave the node to be reported as
      // unplaced instead.
      if (sourceModule && !this.moduleSymbols.has(sourceModule)) {
        missingMibs.add(sourceModule);
      }
    }

    return missingMibs;
  }

  // === Pass 1: Symbol Registration ===
  private pass1_registerSymbols(modules: ParsedModule[]): void {
    for (let m = 0; m < modules.length; m++) {
      const mod = modules[m];
      // Save IMPORTS information
      this.importsMap.set(mod.moduleName, mod.imports);
      const modMap = this.getOrCreateModuleMap(mod.moduleName);
      const objects = mod.objects;

      for (let i = 0; i < objects.length; i++) {
        const obj = objects[i];

        // Check if a seed node with the same name and parent exists
        const existingSeedNode = this.seedMap.get(obj.name);
        if (
          existingSeedNode &&
          existingSeedNode.parentName === obj.parentName &&
          this.subidsEqual(existingSeedNode.subid, obj.subid)
        ) {
          // Update seed node with additional information from MIB file if missing
          if (obj.description && !existingSeedNode.description) {
            existingSeedNode.description = obj.description;
          }
          if (obj.type && existingSeedNode.type === 'OBJECT IDENTIFIER') {
            existingSeedNode.type = obj.type; // Update if MIB has more specific type
          }

          // Also register under the MIB's module name for resolution
          modMap.set(obj.name, existingSeedNode);
          continue; // Skip creating new node
        }

        const node: TreeBuildNode = {
          name: obj.name,
          oid: '', // Not computed yet
          parent: null,
          parentName: obj.parentName,
          subid: obj.subid,
          children: [],
          type: obj.type,
          syntax: obj.syntax || '',
          access: obj.access || '',
          status: obj.status || '',
          description: obj.description || '',
          variables: obj.variables,
          moduleName: mod.moduleName,
          mibName: mod.moduleName,
          fileName: obj.fileName || mod.fileName,
        };

        // Register in per-module Symbol Map (last definition wins within a module)
        modMap.set(obj.name, node);

        // Register in unique cross-module Name Map
        this.registerUniqueName(obj.name, node);
      }
    }
  }

  // === Pass 2: Parent Linking ===
  private pass2_linkParents(): void {
    for (const modMap of this.moduleSymbols.values()) {
      for (const node of modMap.values()) {
        if (!node.parentName) {
          // No parent (root node)
          continue;
        }

        // Seed nodes are already linked by buildSeedHierarchy()
        if (this.seedMap.get(node.name) === node) {
          continue;
        }

        const parentNode = this.resolveParent(node);

        if (parentNode) {
          // Link (or merge into an existing duplicate child)
          this.attachChild(parentNode, node);
        } else {
          // Parent not found - add to Orphan List
          this.orphanNodes.push(node);
        }
      }
    }
  }

  /**
   * Key identifying a child within its parent ("name|subid")
   */
  private childKey(node: TreeBuildNode): string {
    const subid = node.subid;
    const subidKey = subid === undefined
      ? ''
      : Array.isArray(subid) ? `a${subid.join('.')}` : `n${subid}`;
    return `${node.name}|${subidKey}`;
  }

  /**
   * Get (creating if needed) the "name|subid" -> child index for a parent
   */
  private getChildIndex(parent: TreeBuildNode): Map<string, TreeBuildNode> {
    let index = this.childIndex.get(parent);
    if (!index) {
      index = new Map();
      const children = parent.children as TreeBuildNode[];
      for (let i = 0; i < children.length; i++) {
        index.set(this.childKey(children[i]), children[i]);
      }
      this.childIndex.set(parent, index);
    }
    return index;
  }

  /**
   * Follow a node that was merged away to the node it was merged into
   */
  private resolveMerged(node: TreeBuildNode): TreeBuildNode {
    if (this.mergedInto.size === 0) return node;

    let current = node;
    // Merges form a chain, never a cycle: a node is only ever merged into one
    // that is already in the tree. The bound is belt and braces.
    for (let hops = 0; hops < 100; hops++) {
      const next = this.mergedInto.get(current);
      if (!next) break;
      current = next;
    }
    return current;
  }

  /**
   * Link a node under a parent, merging into an existing duplicate if the
   * parent already has a child with the same name and subid.
   */
  private attachChild(parent: TreeBuildNode, node: TreeBuildNode): void {
    parent = this.resolveMerged(parent);
    node = this.resolveMerged(node);

    if (parent === node) return;

    const children = parent.children as TreeBuildNode[];
    let index = this.childIndex.get(parent);

    // Small parents (most internal nodes) scan a few items linearly without
    // allocating a per-parent Map; wide parents switch to the O(1) childIndex.
    if (!index && children.length < MibTreeBuilder.CHILD_INDEX_THRESHOLD) {
      for (let i = 0; i < children.length; i++) {
        const existing = children[i];
        if (existing.name === node.name && this.subidsEqual(existing.subid, node.subid)) {
          if (existing === node) return;
          this.mergeDuplicate(node, existing);
          return;
        }
      }
      children.push(node);
      return;
    }

    if (!index) {
      index = this.getChildIndex(parent);
    }

    const key = this.childKey(node);
    const existing = index.get(key);

    if (!existing) {
      // Establish parent-child relationship (parent OID will be set in Pass3)
      children.push(node);
      index.set(key, node);
      return;
    }

    if (existing === node) {
      // Already linked
      return;
    }

    this.mergeDuplicate(node, existing);
  }

  private mergeDuplicate(node: TreeBuildNode, existing: TreeBuildNode): void {
    // Merge this node into the existing duplicate, and remember the
    // redirection so later lookups of the duplicate find the survivor
    this.mergedInto.set(node, existing);

    const grandChildren = node.children as TreeBuildNode[];
    node.children = [];
    this.childIndex.delete(node);

    // Re-attach through attachChild so a grandchild that also duplicates
    // one of the survivor's children merges rather than being dropped
    for (let i = 0; i < grandChildren.length; i++) {
      this.attachChild(existing, grandChildren[i]);
    }
  }

  /**
   * Compare two subid values (handles both number and array)
   */
  private subidsEqual(a: number | number[] | undefined, b: number | number[] | undefined): boolean {
    if (a === b) return true;
    if (a === undefined || b === undefined) return false;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }
    return false;
  }

  /**
   * Resolve parent node (utilizing IMPORTS information)
   */
  private resolveParent(node: TreeBuildNode): TreeBuildNode | null {
    const parentName = node.parentName!;

    // 1. Search within the same module
    let parent = this.moduleSymbols.get(node.moduleName)?.get(parentName);
    if (parent) {
      return parent;
    }

    // 2. Search using IMPORTS information
    const imports = this.importsMap.get(node.moduleName);
    const declaredSource = imports?.get(parentName);
    if (declaredSource) {
      parent = this.moduleSymbols.get(declaredSource)?.get(parentName);
      if (parent) {
        return parent;
      }
    }

    // 3. Search seed nodes
    parent = this.seedMap.get(parentName);
    if (parent) {
      return parent;
    }

    // 3b. An assignment written numerically - `::= { 1 3 6 1 4 1 99999 }` -
    // names a root arc rather than a node. It is legal SMI, and resolving it
    // to the seed with that OID is the difference between the module landing
    // in the tree and disappearing from it without a word.
    const firstCode = parentName.charCodeAt(0);
    if (firstCode >= 48 && firstCode <= 57 && /^\d+$/.test(parentName)) {
      const rootArc = this.seedByOid.get(parentName);
      if (rootArc) {
        return rootArc;
      }
    }

    // 4. Fallback search in Name Map (cross-module).
    // Only for an anchor the module did not say where to find: when IMPORTS
    // names a source module, a same-named node from some other vendor's module
    // is not that anchor, and attaching to it would invent an OID and hide the
    // missing dependency the module actually has.
    if (declaredSource) {
      return null;
    }

    return this.uniqueNameMap.get(parentName) ?? null;
  }

  /**
   * Every definition that is not in the tree, after all the rescue passes.
   *
   * A node that never found a parent takes its whole subtree with it: the
   * module anchor of IEEE8021-SECY-MIB failing to resolve leaves all 185 of
   * its definitions out of the tree, not one. So the orphans are walked, and
   * each stranded node is returned with the anchor that stranded it - which
   * may be an anchor named by a different file, since a module can hang off
   * another module's orphan.
   *
   * Reporting them is the caller's job: an anchor that no loaded module
   * defines is either a missing dependency - which `buildTree` raises on its
   * own - or a module that refers to something nothing provides, which would
   * otherwise vanish silently.
   */
  public getUnresolvedOrphans(): Array<{
    name: string;
    /** The name that could not be resolved, for this node or for the orphan above it */
    missingAnchor: string;
    moduleName: string;
    fileName?: string;
  }> {
    const stranded: Array<{
      name: string;
      missingAnchor: string;
      moduleName: string;
      fileName?: string;
    }> = [];

    for (const orphan of this.orphanNodes) {
      const missingAnchor = orphan.parentName ?? '';
      const stack: TreeBuildNode[] = [orphan];

      while (stack.length > 0) {
        const node = stack.pop()!;
        stranded.push({
          name: node.name,
          missingAnchor,
          moduleName: node.moduleName,
          fileName: node.fileName,
        });

        for (const child of node.children) {
          stack.push(child as TreeBuildNode);
        }
      }
    }

    return stranded;
  }

  // === Pass 2.5: Orphan Rescue ===
  private pass2_5_rescueOrphans(): void {
    const maxRetries = 3;
    let retry = 0;

    while (this.orphanNodes.length > 0 && retry < maxRetries) {
      const currentOrphans = this.orphanNodes;
      this.orphanNodes = [];

      for (let i = 0; i < currentOrphans.length; i++) {
        const node = currentOrphans[i];
        const parent = this.resolveParent(node);
        if (parent) {
          this.attachChild(parent, node);
        } else {
          this.orphanNodes.push(node); // Still orphan
        }
      }

      retry++;
    }
  }

  // === Pass 3: OID Computation ===
  private pass3_computeOids(): void {
    // Compute OIDs recursively from the root seed nodes only.
    // Most seeds (org, dod, internet, ...) are descendants of `iso`, so
    // starting from every seed walked the same subtrees once per level of the
    // seed hierarchy.
    const visited = new Set<TreeBuildNode>();
    try {
      for (let i = 0; i < this.seedNodes.length; i++) {
        const seed = this.seedNodes[i];
        if (seed.parentName) continue; // Reached through its own parent seed
        this.computeOidRecursive(seed, visited);
      }
    } finally {
      OID_PAIR[0] = '';
      OID_PAIR[1] = 0;
    }
  }

  private computeOidRecursive(node: TreeBuildNode, visited: Set<TreeBuildNode>): void {
    // Cycle detection using node identity (unique per module::name).
    // `visited` holds the nodes on the current root-to-node path only: entries
    // are removed on the way back up, so a single Set is reused without
    // allocating a string key or copying the Set per child.
    if (visited.has(node)) {
      // Kept out of the format-string argument: it comes from the MIB text
      console.error('[Cycle Detected]', `${node.moduleName}::${node.name}`);
      return;
    }

    visited.add(node);

    // OID is already set for seed nodes
    // For other nodes, compute from parent's OID + subid
    // (parent-child relationships are already established in Pass2 via children array)
    const parentOid = node.oid;
    const children = node.children as TreeBuildNode[];

    for (let i = 0; i < children.length; i++) {
      const childNode = children[i];

      // Compute child OID from parent OID + child subid as a flat string
      if (parentOid && childNode.subid !== undefined) {
        OID_PAIR[0] = parentOid;
        OID_PAIR[1] = Array.isArray(childNode.subid)
          ? childNode.subid.join('.')
          : childNode.subid;
        childNode.oid = OID_PAIR.join('.');

        // Set parent reference to parent's OID
        childNode.parent = parentOid;
      }

      this.computeOidRecursive(childNode, visited);
    }

    visited.delete(node);
  }

  // === Helper: Seed node registration ===
  private registerSeedNodes(): void {
    const seeds: Array<{ name: string; oid: string; subid: number }> = [
      // The other two root arcs. Nothing in SNMP hangs off them, but the SMI
      // itself puts `zeroDotZero` - the null identifier - at 0.0, and modules
      // point at it; without a node for the arc those definitions resolve to
      // nothing. Roots with no children are not rendered, so an ordinary MIB
      // set never sees them.
      { name: 'ccitt', oid: '0', subid: 0 },
      { name: 'joint-iso-ccitt', oid: '2', subid: 2 },
      { name: 'iso', oid: '1', subid: 1 },
      { name: 'org', oid: '1.3', subid: 3 },
      { name: 'dod', oid: '1.3.6', subid: 6 },
      { name: 'internet', oid: '1.3.6.1', subid: 1 },
      { name: 'directory', oid: '1.3.6.1.1', subid: 1 },
      { name: 'mgmt', oid: '1.3.6.1.2', subid: 2 },
      { name: 'experimental', oid: '1.3.6.1.3', subid: 3 },
      { name: 'private', oid: '1.3.6.1.4', subid: 4 },
      { name: 'enterprises', oid: '1.3.6.1.4.1', subid: 1 },
      { name: 'security', oid: '1.3.6.1.5', subid: 5 },
      { name: 'snmpV2', oid: '1.3.6.1.6', subid: 6 },
      { name: 'mail', oid: '1.3.6.1.7', subid: 7 },
      { name: 'mib-2', oid: '1.3.6.1.2.1', subid: 1 },
      { name: 'system', oid: '1.3.6.1.2.1.1', subid: 1 },
      { name: 'interfaces', oid: '1.3.6.1.2.1.2', subid: 2 },
      { name: 'at', oid: '1.3.6.1.2.1.3', subid: 3 },
      { name: 'ip', oid: '1.3.6.1.2.1.4', subid: 4 },
      { name: 'icmp', oid: '1.3.6.1.2.1.5', subid: 5 },
      { name: 'tcp', oid: '1.3.6.1.2.1.6', subid: 6 },
      { name: 'udp', oid: '1.3.6.1.2.1.7', subid: 7 },
      { name: 'egp', oid: '1.3.6.1.2.1.8', subid: 8 },
      { name: 'transmission', oid: '1.3.6.1.2.1.10', subid: 10 },
      { name: 'snmp', oid: '1.3.6.1.2.1.11', subid: 11 },
    ];

    const smiMap = this.getOrCreateModuleMap('SNMPv2-SMI');

    for (let i = 0; i < seeds.length; i++) {
      const s = seeds[i];
      const node: TreeBuildNode = {
        name: s.name,
        oid: s.oid,
        parent: null,
        parentName: null,
        subid: s.subid,
        children: [],
        type: 'OBJECT IDENTIFIER',
        syntax: '',
        access: '',
        status: 'current',
        description: 'Seed node',
        moduleName: 'SNMPv2-SMI',
        mibName: 'SNMPv2-SMI',
      };
      this.seedNodes.push(node);
      this.seedMap.set(s.name, node);
      this.seedByOid.set(s.oid, node);
      smiMap.set(s.name, node);
      this.registerUniqueName(s.name, node);
    }

    // Build seed node parent-child relationships
    // iso -> org -> dod -> internet -> ...
    this.buildSeedHierarchy();
  }

  private buildSeedHierarchy(): void {
    const hierarchy = [
      { child: 'org', parent: 'iso' },
      { child: 'dod', parent: 'org' },
      { child: 'internet', parent: 'dod' },
      { child: 'directory', parent: 'internet' },
      { child: 'mgmt', parent: 'internet' },
      { child: 'experimental', parent: 'internet' },
      { child: 'private', parent: 'internet' },
      { child: 'security', parent: 'internet' },
      { child: 'snmpV2', parent: 'internet' },
      { child: 'mail', parent: 'internet' },
      { child: 'enterprises', parent: 'private' },
      { child: 'mib-2', parent: 'mgmt' },
      { child: 'system', parent: 'mib-2' },
      { child: 'interfaces', parent: 'mib-2' },
      { child: 'at', parent: 'mib-2' },
      { child: 'ip', parent: 'mib-2' },
      { child: 'icmp', parent: 'mib-2' },
      { child: 'tcp', parent: 'mib-2' },
      { child: 'udp', parent: 'mib-2' },
      { child: 'egp', parent: 'mib-2' },
      { child: 'transmission', parent: 'mib-2' },
      { child: 'snmp', parent: 'mib-2' },
    ];

    for (let i = 0; i < hierarchy.length; i++) {
      const { child, parent } = hierarchy[i];
      const childNode = this.seedMap.get(child);
      const parentNode = this.seedMap.get(parent);

      if (childNode && parentNode) {
        childNode.parent = parentNode.oid;
        childNode.parentName = parent; // Set parent name for duplicate detection
        parentNode.children.push(childNode);
      }
    }
  }

  private buildTreeFromSeeds(): MibNode[] {
    // The root arcs, in OID order. `iso` is always rendered - it is the tree
    // everyone came for, and an empty one still says "nothing loaded" - while
    // ccitt and joint-iso-ccitt appear only once something is under them.
    const roots = this.seedNodes.filter(seed => !seed.parentName);

    if (roots.length > 0) {
      return roots
        .filter(root => root.name === 'iso' || root.children.length > 0)
        .map(root => this.convertToMibNode(root));
    }

    // Fallback: return all seed nodes
    return this.seedNodes.map(n => this.convertToMibNode(n));
  }

  private convertToMibNode(node: TreeBuildNode): MibNode {
    const srcChildren = node.children;
    let children: MibNode[];
    if (srcChildren.length === 0) {
      children = EMPTY_CHILDREN;
    } else {
      children = new Array<MibNode>(srcChildren.length);
      for (let i = 0; i < srcChildren.length; i++) {
        children[i] = this.convertToMibNode(srcChildren[i] as TreeBuildNode);
      }
    }

    const out: MibNode = {
      oid: node.oid,
      name: node.name,
      parent: node.parent,
      type: node.type || '',
      syntax: node.syntax || '',
      access: node.access || '',
      status: node.status || '',
      description: node.description || '',
      children,
      mibName: node.moduleName, // Use moduleName from TreeBuildNode
      fileName: node.fileName, // Include fileName
    };
    if (node.variables !== undefined) {
      out.variables = node.variables; // Varbinds of a notification, if any
    }
    return out;
  }
}
