/**
 * Storage utility functions
 */

/**
 * Read a persisted UI setting.
 *
 * Browsers configured to block site data throw on the `localStorage` accessor
 * itself, not just on read - and these settings are read while rendering, so
 * an unguarded access takes the whole app down with it.
 * @param key Storage key
 * @returns The stored string, or null if absent or unreadable
 */
export function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Persist a UI setting, ignoring a storage that refuses to be written to
 * (blocked site data, or a full quota)
 * @param key Storage key
 * @param value Value to store
 */
export function writeSetting(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // A setting that cannot be remembered is not worth failing over
  }
}

/**
 * Generate a unique ID
 * @returns UUID string
 */
export function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Sanitize filename (path traversal prevention, XSS prevention)
 * @param fileName Original filename
 * @returns Sanitized filename
 */
export function sanitizeFileName(fileName: string): string {
  if (!fileName || typeof fileName !== 'string') {
    return 'unnamed';
  }

  // Remove path traversal characters
  let sanitized = fileName
    .replace(/\.\./g, '')           // Remove ..
    .replace(/[\/\\]/g, '_')        // Replace / and \ with _
    .replace(/[\x00-\x1f\x7f]/g, '') // Remove control characters
    .replace(/[<>:"|?*]/g, '_')     // Replace Windows forbidden characters with _
    .trim();

  // Fallback if empty
  if (!sanitized) {
    return 'unnamed';
  }

  // Max length limit (255 bytes)
  if (sanitized.length > 255) {
    const ext = sanitized.lastIndexOf('.');
    if (ext > 0 && ext > sanitized.length - 10) {
      // Preserve extension
      const extension = sanitized.substring(ext);
      sanitized = sanitized.substring(0, 255 - extension.length) + extension;
    } else {
      sanitized = sanitized.substring(0, 255);
    }
  }

  return sanitized;
}

/**
 * Format file size to human-readable format
 * @param bytes Byte count
 * @returns Formatted string
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';

  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];

  // Clamped to the units we have names for: a fractional byte count gives a
  // negative index and anything past the last unit runs off the end, both of
  // which used to render as "undefined"
  const i = Math.min(sizes.length - 1, Math.max(0, Math.floor(Math.log(bytes) / Math.log(k))));

  return `${Math.round(bytes / Math.pow(k, i) * 100) / 100} ${sizes[i]}`;
}

function stringByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Estimate the serialized byte size of a structured-cloneable value stored in
 * IndexedDB (handles strings, numbers, TypedArrays, ArrayBuffers, Blobs,
 * arrays, Maps, Sets, and plain objects without allocating intermediate copies).
 */
export function estimateValueByteSize(root: unknown): number {
  let total = 0;
  const stack: unknown[] = [root];
  const seen = new WeakSet<object>();

  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || value === undefined) continue;

    const type = typeof value;
    if (type === 'string') {
      total += stringByteLength(value as string);
    } else if (type === 'number' || type === 'bigint') {
      total += 8;
    } else if (type === 'boolean') {
      total += 1;
    } else if (type === 'object') {
      const obj = value as object;
      if (seen.has(obj)) continue;
      seen.add(obj);

      if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
          const item = obj[i];
          if (typeof item === 'string') {
            total += stringByteLength(item);
          } else if (typeof item === 'number' || typeof item === 'bigint') {
            total += 8;
          } else if (typeof item === 'boolean') {
            total += 1;
          } else if (item !== null && item !== undefined) {
            stack.push(item);
          }
        }
      } else if (ArrayBuffer.isView(obj)) {
        total += obj.byteLength;
      } else if (obj instanceof ArrayBuffer) {
        total += obj.byteLength;
      } else if (typeof Blob !== 'undefined' && obj instanceof Blob) {
        total += obj.size;
      } else if (obj instanceof Date) {
        total += 8;
      } else if (obj instanceof Map) {
        obj.forEach((v, k) => {
          stack.push(k, v);
        });
      } else if (obj instanceof Set) {
        obj.forEach(v => {
          stack.push(v);
        });
      } else {
        const record = obj as Record<string, unknown>;
        for (const key in record) {
          if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
          const prop = record[key];
          if (prop === undefined) continue;
          total += stringByteLength(key);
          if (typeof prop === 'string') {
            total += stringByteLength(prop);
          } else if (typeof prop === 'number' || typeof prop === 'bigint') {
            total += 8;
          } else if (typeof prop === 'boolean') {
            total += 1;
          } else if (prop !== null) {
            stack.push(prop);
          }
        }
      }
    }
  }

  return total;
}
