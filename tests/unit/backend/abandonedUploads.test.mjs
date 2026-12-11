import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deleteAbandonedUploads } from '../../../backend/src/services/abandonedUploads.js';

// Unfinished uploads were never checked for identifying details: they're deleted once nothing has
// arrived for an hour. Finished ones (case files) never are, even though their .json info keeps offset 0.

const MINUTE = 60 * 1000;
const NOW = Date.parse('2026-12-11T12:00:00Z');

test('only unfinished uploads that nothing has reached for an hour are deleted', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abandoned-test-'));
    try {
        const info = new Map();
        const add = async (id, { size, received, lastWriteMinutesAgo }) => {
            const file = path.join(dir, id);
            await fs.writeFile(file, Buffer.alloc(received));
            const lastWrite = new Date(NOW - lastWriteMinutesAgo * MINUTE);
            await fs.utimes(file, lastWrite, lastWrite);
            // Started long ago: only the last write counts.
            info.set(id, { id, size, offset: 0, creation_date: new Date(NOW - 48 * 60 * MINUTE).toISOString() });
        };
        await add('idle-partial', { size: 100, received: 40, lastWriteMinutesAgo: 61 });
        await add('old-finished', { size: 100, received: 100, lastWriteMinutesAgo: 90_000 });
        await add('active-partial', { size: 100, received: 40, lastWriteMinutesAgo: 5 });

        const removed = [];
        const datastore = {
            configstore: { list: async () => [...info.keys()], get: async (id) => info.get(id) },
            async remove(id) { removed.push(id); },
        };
        assert.equal(await deleteAbandonedUploads(datastore, { directory: dir, now: NOW }), 1);
        assert.deepEqual(removed, ['idle-partial']);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('a store that cannot list its uploads deletes nothing', async () => {
    assert.equal(await deleteAbandonedUploads({ configstore: {} }, { directory: os.tmpdir() }), 0);
});
