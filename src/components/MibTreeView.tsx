import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MibNode } from '../types/mib';
import TreeNode, { ROW_HEIGHT } from './TreeNode';
import { FileQuestionMark } from 'lucide-react';

// Extra rows rendered above and below the viewport to avoid blank space while scrolling
const OVERSCAN = 8;

interface MibTreeViewProps {
  tree: MibNode[];
  onSelectNode: (node: MibNode) => void;
  selectedOid: string | null;
  searchQuery?: string;
  expandedOids?: Set<string>;
  onToggleExpand?: (oid: string, expanded: boolean) => void;
  compactMode?: boolean;
  /** Heading shown when there is nothing to render */
  emptyTitle?: string;
  /** Second line shown when there is nothing to render */
  emptyHint?: string;
}

// One visible row of the tree
interface TreeRow {
  /** Node the row acts on (last node of the chain in compact mode) */
  node: MibNode;
  displayName: string;
  level: number;
  hasChildren: boolean;
  isExpanded: boolean;
  /** OIDs of every node folded into this row (null when row is a single node) */
  chainOids: string[] | null;
  /** Names of every node folded into this row (null when row is a single node) */
  chainNames: string[] | null;
}

/**
 * Flatten the tree into the rows that are currently visible.
 *
 * Only expanded branches are walked, so the cost is proportional to the number
 * of visible rows rather than to the size of the whole tree. Single-node rows
 * (most rows, including all leaves) avoid allocating chain arrays, and search
 * highlight matching is deferred to the small slice of rows inside the viewport.
 */
function flattenVisibleRows(
  tree: MibNode[],
  expandedOids: Set<string> | undefined,
  compactMode: boolean
): TreeRow[] {
  const rows: TreeRow[] = [];

  function visit(node: MibNode, level: number) {
    let last = node;
    let chainOids: string[] | null = null;
    let chainNames: string[] | null = null;
    let displayName = node.name;

    // In compact mode, fold a chain of single-child nodes into one row
    if (compactMode && last.children.length === 1) {
      chainOids = [node.oid];
      chainNames = [node.name];
      while (last.children.length === 1) {
        last = last.children[0];
        chainOids.push(last.oid);
        chainNames.push(last.name);
      }
      displayName = chainNames.join(' / ');
    }

    const hasChildren = last.children.length > 0;
    const isExpanded = hasChildren && expandedOids ? expandedOids.has(last.oid) : false;

    rows.push({
      node: last,
      displayName,
      level,
      hasChildren,
      isExpanded,
      chainOids,
      chainNames,
    });

    if (isExpanded) {
      const children = last.children;
      for (let i = 0; i < children.length; i++) {
        visit(children[i], level + 1);
      }
    }
  }

  for (let i = 0; i < tree.length; i++) {
    visit(tree[i], 0);
  }

  return rows;
}

function rowMatchesQuery(row: TreeRow, query: string, lowerQuery: string): boolean {
  if (!lowerQuery) return false;
  if (row.chainOids && row.chainNames) {
    for (let i = 0; i < row.chainOids.length; i++) {
      if (row.chainNames[i].toLowerCase().includes(lowerQuery) || row.chainOids[i].includes(query)) {
        return true;
      }
    }
    return false;
  }
  return row.node.name.toLowerCase().includes(lowerQuery) || row.node.oid.includes(query);
}

function MibTreeView({
  tree,
  onSelectNode,
  selectedOid,
  searchQuery,
  expandedOids,
  onToggleExpand,
  compactMode = false,
  emptyTitle = 'No MIB files loaded',
  emptyHint = 'Upload a new file to get started'
}: MibTreeViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // Quantized to ROW_HEIGHT so scrolling within a single row does not trigger
  // redundant React re-renders.
  const [scrollRow, setScrollRow] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);

  // Fallback expansion state, used only when the parent does not control it
  const [internalExpandedOids, setInternalExpandedOids] = useState<Set<string>>(new Set());
  const effectiveExpandedOids = expandedOids ?? internalExpandedOids;

  const rows = useMemo(
    () => flattenVisibleRows(tree, effectiveExpandedOids, compactMode),
    [tree, effectiveExpandedOids, compactMode]
  );

  const isEmpty = tree.length === 0;

  // Track the viewport height so the visible window can be computed
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;

    setViewportHeight(element.clientHeight);

    const observer = new ResizeObserver(() => {
      setViewportHeight(element.clientHeight);
    });
    observer.observe(element);

    return () => observer.disconnect();
  }, [isEmpty]);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const nextRow = Math.floor(e.currentTarget.scrollTop / ROW_HEIGHT);
    setScrollRow(nextRow);
  }, []);

  const handleToggleExpand = useCallback((oid: string, expanded: boolean) => {
    if (onToggleExpand) {
      onToggleExpand(oid, expanded);
      return;
    }

    setInternalExpandedOids(prev => {
      const next = new Set(prev);
      if (expanded) {
        next.add(oid);
      } else {
        // Collapse descendants too, in a single update
        const descendantPrefix = `${oid}.`;
        for (const expandedOid of prev) {
          if (expandedOid === oid || expandedOid.startsWith(descendantPrefix)) {
            next.delete(expandedOid);
          }
        }
      }
      return next;
    });
  }, [onToggleExpand]);

  // Keep the scroll position valid when the row count shrinks (e.g. collapse all)
  const maxScrollTop = Math.max(0, rows.length * ROW_HEIGHT - viewportHeight);
  const maxScrollRow = Math.floor(maxScrollTop / ROW_HEIGHT);
  const effectiveScrollRow = Math.min(scrollRow, maxScrollRow);

  const startIndex = Math.max(0, effectiveScrollRow - OVERSCAN);
  const visibleCount = Math.ceil((viewportHeight || 600) / ROW_HEIGHT) + OVERSCAN * 2;
  const endIndex = Math.min(rows.length, startIndex + visibleCount);
  const visibleRows = rows.slice(startIndex, endIndex);

  const query = searchQuery || '';
  const lowerQuery = query ? query.toLowerCase() : '';

  if (isEmpty) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-gray-400 p-8">
        <FileQuestionMark size={64} className="mb-4" />
        <p className="text-lg font-medium">{emptyTitle}</p>
        <p className="text-sm mt-2">{emptyHint}</p>
      </div>
    );
  }

  return (
    <div ref={scrollRef} onScroll={handleScroll} className="h-full overflow-y-auto p-2">
      {/* Spacer sized to the full list; only the visible window is rendered */}
      <div style={{ height: rows.length * ROW_HEIGHT, position: 'relative' }}>
        <div style={{ position: 'absolute', top: startIndex * ROW_HEIGHT, left: 0, right: 0 }}>
          {visibleRows.map((row, index) => (
            <TreeNode
              // Rows are positional: keying by index lets React reuse the DOM
              // nodes of the window while scrolling.
              key={startIndex + index}
              node={row.node}
              displayName={row.displayName}
              level={row.level}
              hasChildren={row.hasChildren}
              isExpanded={row.isExpanded}
              isSelected={
                selectedOid !== null &&
                (row.chainOids ? row.chainOids.includes(selectedOid) : row.node.oid === selectedOid)
              }
              isMatch={rowMatchesQuery(row, query, lowerQuery)}
              onSelect={onSelectNode}
              onToggleExpand={handleToggleExpand}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export default memo(MibTreeView);
