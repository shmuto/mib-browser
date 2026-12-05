import { memo, useState, useMemo } from 'react';
import { TriangleExclamationPoint, X, ChevronDown, ChevronUp, Search } from 'lucide-react';
import type { StoredMibMetadata, MibConflict } from '../types/mib';
import ConfirmModal from './ConfirmModal';

interface ConflictPair {
  file1: StoredMibMetadata;
  file2: StoredMibMetadata;
  conflicts: MibConflict[];
  /**
   * True when the two files declare the same module and their definitions
   * differ - the case where keeping one of them is the answer. A pair that
   * only shares OIDs is two different modules landing on the same branch, and
   * deleting either of them would throw away a module the user wants.
   */
  sameModule: boolean;
}

type ConflictFilter = 'all' | 'module' | 'oid';

interface ConflictNotificationPanelProps {
  mibs: StoredMibMetadata[];
  onDeleteFile: (id: string) => Promise<void>;
}

function ConflictNotificationPanel({ mibs, onDeleteFile }: ConflictNotificationPanelProps) {
  const [selectedConflict, setSelectedConflict] = useState<ConflictPair | null>(null);
  // Collapsed by default: loading a whole vendor MIB collection can produce
  // hundreds of pairs, and listing them all pushed the tree off the screen
  const [isExpanded, setIsExpanded] = useState(false);
  const [filter, setFilter] = useState<ConflictFilter>('all');
  const [query, setQuery] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState<{
    isOpen: boolean;
    fileId: string;
    fileName: string;
    keepFileName: string;
  } | null>(null);

  // Extract all conflict pairs
  const conflictPairs = useMemo(() => {
    const pairs: ConflictPair[] = [];
    const processedPairs = new Set<string>();
    const mibsByFileName = new Map(mibs.map(mib => [mib.fileName, mib]));

    mibs.forEach(mib => {
      if (!mib.conflicts || mib.conflicts.length === 0) return;

      // Create pairs with each file this MIB conflicts with
      const conflictingFiles = new Set<string>();
      mib.conflicts.forEach(conflict => {
        conflictingFiles.add(conflict.existingFile);
      });

      conflictingFiles.forEach(fileName => {
        const otherMib = mibsByFileName.get(fileName);
        if (!otherMib) return;

        // Create unique key for pair (sorted alphabetically)
        const pairKey = [mib.fileName, otherMib.fileName].sort().join('|');
        if (processedPairs.has(pairKey)) return;

        processedPairs.add(pairKey);

        // Extract conflicts between these two files
        const pairConflicts = mib.conflicts!.filter(
          c => c.existingFile === otherMib.fileName || c.newFile === otherMib.fileName
        );

        if (pairConflicts.length > 0) {
          pairs.push({
            file1: otherMib,  // Existing file (corresponds to existingValue)
            file2: mib,       // New file (corresponds to newValue)
            conflicts: pairConflicts,
            // 'kind' is absent on conflicts stored before the two were told
            // apart, and those were all same-module ones
            sameModule: pairConflicts.some(c => (c.kind ?? 'module') === 'module'),
          });
        }
      });
    });

    return pairs;
  }, [mibs]);

  const sameModuleCount = useMemo(
    () => conflictPairs.filter(pair => pair.sameModule).length,
    [conflictPairs]
  );
  const sharedOidCount = conflictPairs.length - sameModuleCount;

  // Same-module pairs first (they are the ones the user can act on), then
  // the pairs with the most conflicting OIDs, then by name
  const visiblePairs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return conflictPairs
      .filter(pair => {
        if (filter === 'module' && !pair.sameModule) return false;
        if (filter === 'oid' && pair.sameModule) return false;
        if (!q) return true;
        return (
          pair.file1.fileName.toLowerCase().includes(q) ||
          pair.file2.fileName.toLowerCase().includes(q)
        );
      })
      .sort((a, b) =>
        Number(b.sameModule) - Number(a.sameModule) ||
        b.conflicts.length - a.conflicts.length ||
        a.file1.fileName.localeCompare(b.file1.fileName)
      );
  }, [conflictPairs, filter, query]);

  if (conflictPairs.length === 0) return null;

  const filterButton = (value: ConflictFilter, label: string, count: number) => (
    <button
      type="button"
      onClick={() => setFilter(value)}
      className={`px-2 py-0.5 rounded-full border transition-colors ${
        filter === value
          ? 'bg-yellow-600 border-yellow-600 text-white'
          : 'bg-white border-yellow-300 text-yellow-800 hover:bg-yellow-100'
      }`}
    >
      {label} <span className="opacity-75">{count}</span>
    </button>
  );

  return (
    <>
      {/* Notification bar: one summary line, the pair list only on demand */}
      <div className="bg-yellow-50 border-b border-yellow-200">
        <button
          type="button"
          onClick={() => setIsExpanded(!isExpanded)}
          aria-expanded={isExpanded}
          className="w-full flex items-center gap-3 px-4 py-2 text-left hover:bg-yellow-100/60 transition-colors"
        >
          <TriangleExclamationPoint size={16} className="text-yellow-600 shrink-0" />
          <span className="text-sm font-semibold text-yellow-800">
            {conflictPairs.length} Conflict{conflictPairs.length > 1 ? 's' : ''} Detected
          </span>
          <span className="text-xs text-yellow-700 truncate">
            {sameModuleCount > 0 && (
              <>
                {sameModuleCount} same module (differing definitions)
                {sharedOidCount > 0 && ' · '}
              </>
            )}
            {sharedOidCount > 0 && <>{sharedOidCount} shared OID (different modules)</>}
          </span>
          <span className="ml-auto flex items-center gap-1 text-xs text-yellow-700 shrink-0">
            {isExpanded ? 'Hide' : 'Show'}
            {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </span>
        </button>

        {isExpanded && (
          <div className="px-4 pb-3">
            <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
              <div className="relative">
                <Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-yellow-600" />
                <input
                  type="text"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Filter by file name..."
                  className="pl-7 pr-2 py-1 w-64 bg-white border border-yellow-300 rounded-sm text-xs text-gray-800 focus:outline-hidden focus:ring-1 focus:ring-yellow-500"
                />
              </div>
              {filterButton('all', 'All', conflictPairs.length)}
              {sameModuleCount > 0 && filterButton('module', 'Same module', sameModuleCount)}
              {sharedOidCount > 0 && filterButton('oid', 'Shared OID', sharedOidCount)}
              <span className="text-yellow-700 ml-auto">
                {sameModuleCount > 0
                  ? 'Click a pair to see what differs between the files'
                  : 'Click a pair to see which OIDs two modules both claim'}
              </span>
            </div>

            <div className="max-h-48 overflow-y-auto bg-white border border-yellow-200 rounded-sm">
              {visiblePairs.length === 0 ? (
                <p className="px-3 py-2 text-xs text-gray-500">No conflicts match the filter.</p>
              ) : (
                <ul className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3">
                  {visiblePairs.map(pair => (
                    <li key={`${pair.file1.id}|${pair.file2.id}`}>
                      <button
                        type="button"
                        onClick={() => setSelectedConflict(pair)}
                        title={`${pair.file1.fileName} ⇄ ${pair.file2.fileName}`}
                        className="w-full flex items-center gap-2 px-3 py-1 text-xs text-left hover:bg-yellow-50 border-b border-yellow-100"
                      >
                        <span
                          className={`shrink-0 w-20 text-center px-1.5 py-px rounded-sm text-[10px] font-medium ${
                            pair.sameModule
                              ? 'bg-red-100 text-red-700'
                              : 'bg-gray-100 text-gray-600'
                          }`}
                        >
                          {pair.sameModule ? 'Same module' : 'Shared OID'}
                        </span>
                        <span className="truncate text-gray-800 font-mono">
                          {pair.file1.fileName} <span className="text-gray-400">⇄</span> {pair.file2.fileName}
                        </span>
                        <span className="ml-auto shrink-0 text-gray-500 tabular-nums">
                          {pair.conflicts.length} OID{pair.conflicts.length > 1 ? 's' : ''}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Conflict details dialog */}
      {selectedConflict && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg shadow-xl max-w-4xl w-full max-h-[90vh] flex flex-col">
            {/* Header */}
            <div className="flex items-center justify-between p-4 border-b border-gray-200">
              <div className="flex items-center gap-2">
                <TriangleExclamationPoint size={20} className="text-yellow-600" />
                <h2 className="text-lg font-semibold text-gray-800">Conflict Details</h2>
              </div>
              <button
                onClick={() => setSelectedConflict(null)}
                className="p-2 hover:bg-gray-100 rounded-sm transition-colors"
              >
                <X size={20} className="text-gray-500" />
              </button>
            </div>

            {/* File info */}
            <div className="p-4 bg-gray-50 border-b border-gray-200">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <h3 className="text-sm font-semibold text-gray-700 mb-1">File 1</h3>
                  <p className="text-sm text-gray-900 font-medium">{selectedConflict.file1.fileName}</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {selectedConflict.file1.nodeCount} nodes
                  </p>
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-gray-700 mb-1">File 2</h3>
                  <p className="text-sm text-gray-900 font-medium">{selectedConflict.file2.fileName}</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {selectedConflict.file2.nodeCount} nodes
                  </p>
                </div>
              </div>
            </div>

            {/* Conflict list */}
            <div className="flex-1 overflow-y-auto p-4">
              <h3 className="text-sm font-semibold text-gray-700 mb-1">
                Conflicting OIDs ({selectedConflict.conflicts.length})
              </h3>
              <p className="text-xs text-gray-500 mb-3">
                {selectedConflict.sameModule
                  ? 'Both files declare the same module, and these definitions differ between them.'
                  : 'These are different modules that assign different names to the same OID. Both may be correct - a node is identified by its OID, so the tree shows them together.'}
              </p>
              <div className="space-y-3">
                {selectedConflict.conflicts.map((conflict, index) => (
                  <div key={index} className="bg-gray-50 border border-gray-200 rounded-sm p-3">
                    <div className="flex items-start justify-between mb-2">
                      <div>
                        {/* For a shared OID the OID is the subject, not the name:
                            the two files disagree about what to call it */}
                        <h4 className="text-sm font-medium text-gray-900 font-mono">
                          {selectedConflict.sameModule ? conflict.name : conflict.oid}
                        </h4>
                        <p className="text-xs text-gray-600 mt-0.5">
                          {selectedConflict.sameModule ? `OID: ${conflict.oid}` : 'claimed by both files'}
                        </p>
                      </div>
                    </div>
                    {conflict.differences.length > 0 && (
                      <div className="mt-2 space-y-1">
                        <p className="text-xs font-medium text-gray-700">Differences:</p>
                        {conflict.differences.map((diff, idx) => (
                          <div key={idx} className="text-xs bg-white border border-gray-200 rounded-sm p-2">
                            <div className="font-medium text-gray-700">{diff.field}:</div>
                            <div className="grid grid-cols-2 gap-2 mt-1">
                              <div>
                                <span className="text-gray-500">File 1:</span>
                                <span className="ml-1 text-gray-900">{diff.existingValue || '(empty)'}</span>
                              </div>
                              <div>
                                <span className="text-gray-500">File 2:</span>
                                <span className="ml-1 text-gray-900">{diff.newValue || '(empty)'}</span>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* Action buttons */}
            <div className="p-4 border-t border-gray-200 flex justify-between items-center bg-gray-50">
              <p className="text-sm text-gray-600">
                {selectedConflict.sameModule
                  ? 'Choose which file to keep:'
                  : 'Nothing to resolve: keep both unless you know one of them is wrong.'}
              </p>
              <div className="flex gap-3">
                {selectedConflict.sameModule && (
                  <>
                    <button
                      onClick={() => {
                        setDeleteConfirm({
                          isOpen: true,
                          fileId: selectedConflict.file1.id,
                          fileName: selectedConflict.file1.fileName,
                          keepFileName: selectedConflict.file2.fileName,
                        });
                      }}
                      className="px-4 py-2 bg-red-500 text-white rounded-sm hover:bg-red-600 transition-colors text-sm font-medium"
                    >
                      Delete {selectedConflict.file1.fileName}
                    </button>
                    <button
                      onClick={() => {
                        setDeleteConfirm({
                          isOpen: true,
                          fileId: selectedConflict.file2.id,
                          fileName: selectedConflict.file2.fileName,
                          keepFileName: selectedConflict.file1.fileName,
                        });
                      }}
                      className="px-4 py-2 bg-red-500 text-white rounded-sm hover:bg-red-600 transition-colors text-sm font-medium"
                    >
                      Delete {selectedConflict.file2.fileName}
                    </button>
                  </>
                )}
                <button
                  onClick={() => setSelectedConflict(null)}
                  className="px-4 py-2 bg-gray-300 text-gray-700 rounded-sm hover:bg-gray-400 transition-colors text-sm font-medium"
                >
                  {selectedConflict.sameModule ? 'Cancel' : 'Close'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirm Modal */}
      {deleteConfirm && (
        <ConfirmModal
          isOpen={deleteConfirm.isOpen}
          title="Delete File"
          message={`Delete ${deleteConfirm.fileName}?\nThis will keep ${deleteConfirm.keepFileName}.`}
          confirmLabel="Delete"
          onConfirm={async () => {
            await onDeleteFile(deleteConfirm.fileId);
            setDeleteConfirm(null);
            setSelectedConflict(null);
          }}
          onCancel={() => setDeleteConfirm(null)}
        />
      )}
    </>
  );
}

export default memo(ConflictNotificationPanel);
