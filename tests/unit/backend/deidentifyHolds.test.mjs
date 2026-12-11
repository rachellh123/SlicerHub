import test from 'node:test';
import assert from 'node:assert/strict';
import { createHolds } from '../../../backend/src/deidentify/holds.js';

// Uploads held until their uploader confirms they're de-identified (docs/deidentification.md).

/** A FileStore stand-in: upload info in a Map, and the ids removed. */
function fakeStore(ids = ['u1']) {
    const info = new Map(ids.map((id) => [id, { id, size: 3, metadata: { filename: 'Scene.mrb' } }]));
    const removed = [];
    return {
        info,
        removed,
        configstore: {
            get: async (id) => (info.has(id) ? structuredClone(info.get(id)) : undefined),
            set: async (id, value) => { info.set(id, structuredClone(value)); },
            list: async () => [...info.keys()],
        },
        async remove(id) { info.delete(id); removed.push(id); },
    };
}
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('a held upload can be claimed once, and confirming ends the hold for good', async () => {
    const store = fakeStore();
    const holds = createHolds(store, { holdMs: 60_000 });
    await holds.hold('u1', ['deidentify.text.date', 'deidentify.text.date']);

    assert.deepEqual(await holds.claim('u1'), ['deidentify.text.date']);
    assert.equal(await holds.claim('u1'), null, 'not while it is being confirmed');
    assert.equal(await holds.discard('u1'), false, 'not discarded while it is being confirmed');

    await holds.release('u1', { confirmed: true });
    assert.equal(store.info.get('u1').metadata.deidentifyHold, undefined);
    assert.equal(store.info.get('u1').metadata.filename, 'Scene.mrb', 'the rest of its metadata is kept');
    assert.equal(await holds.claim('u1'), null);
    assert.equal(await holds.discard('u1'), false, 'a confirmed file is never deleted here');
    assert.deepEqual(store.removed, []);
});

test('a failed confirmation leaves the upload held', async () => {
    const holds = createHolds(fakeStore(), { holdMs: 60_000 });
    await holds.hold('u1', ['deidentify.text.date']);
    await holds.claim('u1');
    await holds.release('u1', { confirmed: false });
    assert.deepEqual(await holds.claim('u1'), ['deidentify.text.date']);
});

test('a held upload can be discarded; an unknown one cannot', async () => {
    const store = fakeStore();
    const holds = createHolds(store, { holdMs: 60_000 });
    await holds.hold('u1', ['deidentify.text.date']);
    assert.equal(await holds.discard('u1'), true);
    assert.equal(await holds.discard('nope'), false);
    assert.deepEqual(store.removed, ['u1']);
});

test('a hold that runs out is deleted, and can no longer be claimed', async () => {
    const store = fakeStore();
    const holds = createHolds(store, { holdMs: 20 });
    await holds.hold('u1', ['deidentify.text.date']);
    await wait(60);
    assert.deepEqual(store.removed, ['u1']);
    assert.equal(await holds.claim('u1'), null);
});

test('holds from before a restart are found again: expired ones are deleted, the rest still wait', async () => {
    let clock = 1_000_000;
    const store = fakeStore(['old', 'live', 'plain']);
    const before = createHolds(store, { holdMs: 1_000, now: () => clock });
    await before.hold('old', ['deidentify.text.date']);
    clock += 500;
    await before.hold('live', ['deidentify.text.date']);
    clock += 700; // 'old' ran out 200 ms ago; 'live' has 800 ms left

    const after = createHolds(store, { now: () => clock });
    await after.recover();
    await wait(30);
    assert.deepEqual(store.removed, ['old']);
    assert.deepEqual(await after.claim('live'), ['deidentify.text.date']);
    assert.equal(await after.claim('plain'), null, 'uploads that were never held are left alone');
});
