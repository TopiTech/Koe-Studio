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
 * Atomically writes a buffer or UTF-8 string to filePath by writing to a unique
 * temporary file in the same directory and renaming it into place with retries
 * for transient Windows file-lock errors (EPERM/EACCES/EBUSY).
 */
export async function writeFileAtomic(filePath: string, data: Buffer | string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  try {
    if (typeof data === 'string') {
      await fs.writeFile(tmp, data, 'utf8');
    } else {
      await fs.writeFile(tmp, data);
    }

    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await fs.rename(tmp, filePath);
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
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(data, null, 2));
}

const ATOMIC_TMP_RE = /\.[0-9a-f]{8}\.tmp$/i;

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

/**
 * Moves a corrupted file aside so the application can recover cleanly without
 * silently destroying the user's raw bytes.
 */
export async function quarantineCorruptFile(filePath: string): Promise<string | null> {
  const suffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const backupPath = `${filePath}.corrupt.${suffix}`;
  try {
    await fs.rename(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}
