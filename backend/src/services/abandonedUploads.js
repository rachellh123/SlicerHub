/**
 * Deletes case uploads that were started but never finished, once nothing has arrived for a while
 * (a closed tab, a lost connection). Their bytes were never checked for identifying details
 * (checks run when an upload finishes) and no attachment points to them, so nobody would ever find
 * or remove them. The browser deletes its own upload when it's cancelled or fails
 * (dev/services/tusUpload.js); this catches the rest.
 *
 * Our upload client can't resume after the page is reloaded (each upload starts afresh), so an
 * upload with nothing new for ABANDONED_AFTER_MINUTES can't be finished: long enough to sign in
 * again mid-upload, which pauses it.
 *
 * Not FileStore.deleteExpired(): it compares the upload's size with the offset in its .json info,
 * which @tus/file-store writes once (0) and never updates, so it would delete every finished file,
 * attachments included. Here, how much arrived and when are the data file's size and modification
 * time on disk.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export const ABANDONED_AFTER_MINUTES = 60;

/**
 * Delete unfinished uploads that nothing has been written to for `idleMs`. Returns how many.
 * @param {import('@tus/file-store').FileStore} datastore
 */
export async function deleteAbandonedUploads(datastore, {
    directory,
    idleMs = ABANDONED_AFTER_MINUTES * 60 * 1000,
    now = Date.now(),
} = {}) {
    const ids = await Promise.resolve().then(() => datastore.configstore.list()).catch(() => []);
    let deleted = 0;
    for (const id of ids) {
        const info = await datastore.configstore.get(id);
        if (!Number.isFinite(info?.size)) continue;
        const data = await fs.stat(path.join(directory, id)).catch(() => null);
        if (!data || data.size >= info.size || now - data.mtimeMs < idleMs) continue; // gone, finished, or still arriving
        await datastore.remove(id).then(() => { deleted += 1; }, (err) => {
            console.warn('[TUS] could not delete an abandoned upload', { uploadId: id, error: err?.message });
        });
    }
    return deleted;
}
