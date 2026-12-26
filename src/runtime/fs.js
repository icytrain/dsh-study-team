/**
 * File-system helpers shared by the persistent stores, the executor registry
 * and the memory state.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * The real path of a directory, so that spellings which differ in case,
 * separators or `..` segments give one identity. Falls back to the resolved
 * path when the directory is missing or cannot be resolved.
 *
 * @param {string} directory
 * @returns {Promise<string>}
 */
export async function canonicalPath(directory) {
  const resolved = path.resolve(directory)
  try {
    return path.resolve(await fs.realpath(resolved))
  } catch {
    return resolved
  }
}

/**
 * Rename `temp` onto `target`. Windows answers EPERM, EBUSY, EACCES or
 * ENOTEMPTY while another process (an indexer, an antivirus scanner) holds
 * the target open, so those are retried with a growing delay before the error
 * is raised to the caller.
 *
 * @param {string} temp
 * @param {string} target
 */
export async function renameWithRetry(temp, target) {
  const retryable = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(temp, target)
      return
    } catch (error) {
      if (!retryable.has(error?.code) || attempt >= 20) throw error
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
}
