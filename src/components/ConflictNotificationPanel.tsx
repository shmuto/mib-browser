import { memo, useState, useMemo } from 'react';
import { TriangleExclamationPoint, X } from 'lucide-react';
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

interface ConflictNotificationPanelProps {
  mibs: StoredMibMetadata[];
  onDeleteFile: (id: string) => Promise<void>;
}

function ConflictNotificationPanel({ mibs, onDeleteFile }: ConflictNotificationPanelProps) {
  const [selectedConflict, setSelectedConflict] = useState<ConflictPair | null>(null);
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

  if (conflictPairs.length === 0) return null;

  return (
    <>
      {/* Notification bar */}
      <div className="bg-yellow-50 border-b border-yellow-200 px-6 py-3">
        <div className="flex items-center gap-3">
          <TriangleExclamationPoint size={20} className="text-yellow-600 shrink-0" />
          <div className="flex-1">
            <h3 className="text-sm font-semibold text-yellow-800">
              {conflictPairs.length} Conflict{conflictPairs.length > 1 ? 's' : ''} Detected
            </h3>
            <p className="text-xs text-yellow-700 mt-0.5">
              {conflictPairs.some(pair => pair.sameModule)
                ? 'Click a pair to see what differs between the files'
                : 'Click a pair to see which OIDs two modules both claim'}
            </p>
          </div>
          <div className="flex gap-2 flex-wrap">
            {conflictPairs.map((pair, index) => (
              <button
                key={index}
                onClick={() => setSelectedConflict(pair)}
                className="px-3 py-1.5 bg-yellow-100 hover:bg-yellow-200 rounded-sm text-xs font-medium text-yellow-800 transition-colors border border-yellow-300"
              >
                {pair.file1.fileName} ⇄ {pair.file2.fileName}
                <span className="ml-1.5 text-yellow-600">({pair.conflicts.length})</span>
              </button>
            ))}
          </div>
        </div>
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
