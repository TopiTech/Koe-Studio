import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Combines abort signals without attaching permanent listeners to long-lived
 * parent signals. Call cleanup() once the operation settles so listeners never
 * accumulate on reused request/job AbortSignals.
 */
export function composeSignals(
  ...signals: Array<AbortSignal | undefined>
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  const listeners = active.map((source) => {
    const onAbort = () => controller.abort(source.reason);
    if (source.aborted) {
      onAbort();
    } else {
      source.addEventListener('abort', onAbort, { once: true });
    }
    return { source, onAbort };
  });
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const { source, onAbort } of listeners) {
        source.removeEventListener('abort', onAbort);
      }
    },
  };
}

export async function renameWithRetry(src: string, dest: string, maxAttempts = 8): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = getErrnoCode(err);
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!transient || attempt === maxAttempts) {
        throw err;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 40 * attempt));
    }
  }
}

/**
 * Atomically writes a buffer or UTF-8 string to filePath by writing to a unique
 * temporary file in the same directory and renaming it into place with retries
 * for transient Windows file-lock errors (EPERM/EACCES/EBUSY).
 */
export async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;

  try {
    const handle = await fs.open(tmp, 'wx');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }

    await renameWithRetry(tmp, filePath);

    // Directory fsync makes the rename durable on POSIX; Windows does not allow
    // opening a directory handle, so this is best-effort there.
    let dirHandle: fs.FileHandle | undefined;
    try {
      dirHandle = await fs.open(dir, 'r');
      await dirHandle.sync();
    } catch {
      // Directory sync unsupported on this platform.
    } finally {
      await dirHandle?.close().catch(() => undefined);
    }
  } catch (err) {
    try {
      await fs.unlink(tmp);
    } catch (cleanupErr) {
      if (getErrnoCode(cleanupErr) !== 'ENOENT') {
        console.warn(`Failed to remove temporary file ${tmp}:`, cleanupErr);
      }
    }
    throw err;
  }
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(data, null, 2));
}

const ATOMIC_TMP_RE = /\.(?:[0-9a-f]{8}|[0-9a-f]{12})\.tmp$/i;

/**
 * Removes orphaned temporary files left behind by interrupted atomic writes.
 */
export async function cleanupOrphanedTempFiles(dir: string): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!ATOMIC_TMP_RE.test(name)) continue;
    try {
      await fs.unlink(path.join(dir, name));
      removed += 1;
    } catch {
      // Ignore concurrent deletion or locked files
    }
  }
  return removed;
}

const MAX_CORRUPT_BACKUPS = 20;

/**
 * Moves a corrupted file aside so the application can recover cleanly without
 * silently destroying the user's raw bytes.
 */
export async function quarantineCorruptFile(filePath: string): Promise<string | null> {
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const backupPath = `${filePath}.corrupt.${suffix}`;
  try {
    await renameWithRetry(filePath, backupPath);
  } catch (err) {
    console.warn(`Failed to quarantine corrupted file ${filePath}:`, err);
    return null;
  }

  try {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const prefix = `${base}.corrupt.`;
    const entries = (await fs.readdir(dir))
      .filter((name) => name.startsWith(prefix))
      .map((name) => ({ name, path: path.join(dir, name) }));
    const stats = await Promise.all(
      entries.map(async (entry) => ({
        ...entry,
        mtimeMs: (await fs.stat(entry.path)).mtimeMs,
      }))
    );
    stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of stats.slice(MAX_CORRUPT_BACKUPS)) {
      await fs.unlink(stale.path).catch(() => undefined);
    }
  } catch {
    // Retention pruning is best-effort.
  }
  return backupPath;
}
