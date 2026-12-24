import fs from 'node:fs/promises';

const RETRYABLE_CODES = new Set(['ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM', 'EACCES']);

/** Windows may keep recently renamed/unlinked files delete-pending (AV/indexer). */
export async function removeTempDirRecursive(dir: string): Promise<void> {
  const maxAttempts = 15;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      return;
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      if (typeof code !== 'string' || !RETRYABLE_CODES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 60 * attempt));
    }
  }
}

export async function removeTempDirs(dirs: string[]): Promise<void> {
  const pending = dirs.splice(0);
  const failures: unknown[] = [];
  for (const dir of pending) {
    try {
      await removeTempDirRecursive(dir);
    } catch (err) {
      failures.push(err);
    }
  }
  if (failures.length > 0) {
    throw new Error(`Failed to remove ${failures.length} temp dir(s): ${String(failures[0])}`);
  }
}
