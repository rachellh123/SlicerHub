import test from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { tusUpload, TusError, NOT_DEIDENTIFIED, NEEDS_CONFIRMATION } from '../../../dev/services/tusUpload.js';

const ENDPOINT = 'http://localhost/api/cases/case-1/files/tus';
const UPLOAD_URL = 'http://localhost/api/cases/case-1/files/tus/upload-1';

/**
 * A scripted in-memory TUS server behind the transport interface. `hooks.patch(n)` may return an HTTP
 * status (or 'drop' for a network failure) to inject on the nth PATCH attempt.
 */
function fakeServer({ patch = () => null } = {}) {
    const state = { offset: 0, requests: [], patchAttempts: 0, metadata: null, deleted: 0 };
    const transport = async ({ method, url, headers = {}, body, onUploadProgress, signal }) => {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        state.requests.push({ method, url });
        if (method === 'POST') {
            state.metadata = headers['Upload-Metadata'];
            return { status: 201, header: (name) => (name === 'Location' ? UPLOAD_URL : null) };
        }
        if (method === 'DELETE') {
            state.deleted += 1;
            return { status: 204, header: () => null };
        }
        if (method === 'HEAD') {
            return { status: 200, header: (name) => (name === 'Upload-Offset' ? String(state.offset) : null) };
        }
        state.patchAttempts += 1;
        const injected = patch(state.patchAttempts);
        if (injected === 'drop') throw new TusError('Network error', 0);
        if (injected) return { status: injected, header: () => null };
        assert.equal(Number(headers['Upload-Offset']), state.offset, 'client resumed at the server offset');
        state.offset += body.size;
        onUploadProgress?.(body.size);
        return { status: 204, header: (name) => (name === 'Upload-Offset' ? String(state.offset) : null) };
    };
    return { state, transport };
}

const makeFile = (size, name = 'scan.nrrd') => new File([new Uint8Array(size)], name, { type: 'application/x-nrrd' });
const run = (file, server, extra = {}) => tusUpload({
    file, endpoint: ENDPOINT, chunkSize: 1000, transport: server.transport, retryDelayMs: 1, ...extra
});

test('uploads in chunks and reports monotonic progress ending at 100%', async () => {
    const server = fakeServer();
    const progress = [];
    const result = await run(makeFile(2500), server, { onProgress: (sent, total) => progress.push(sent / total) });

    assert.equal(server.state.offset, 2500);
    assert.equal(server.state.patchAttempts, 3, 'chunks of 1000, 1000 and 500');
    assert.ok(progress.every((p, i) => i === 0 || p >= progress[i - 1]));
    assert.equal(progress.at(-1), 1);
    assert.equal(result.uploadUrl, UPLOAD_URL);
});

test('sends the file name, type and caller metadata (base64) when creating the upload', async () => {
    const server = fakeServer();
    await run(makeFile(10), server, { metadata: { description: 'slicerweb-upload:abc' } });

    const decoded = Object.fromEntries(server.state.metadata.split(',').map((pair) => {
        const [key, value] = pair.split(' ');
        return [key, Buffer.from(value, 'base64').toString()];
    }));
    assert.deepEqual(decoded, {
        filename_download: 'scan.nrrd',
        type: 'application/x-nrrd',
        description: 'slicerweb-upload:abc'
    });
});

test('retries a transient server error and continues from the server offset', async () => {
    const server = fakeServer({ patch: (n) => (n === 2 ? 503 : null) });
    await run(makeFile(3000), server);
    assert.equal(server.state.offset, 3000);
    assert.ok(server.state.requests.some((r) => r.method === 'HEAD'), 'resynchronised with HEAD before retrying');
});

test('resumes after a dropped connection', async () => {
    const server = fakeServer({ patch: (n) => (n === 2 ? 'drop' : null) });
    await run(makeFile(3000), server);
    assert.equal(server.state.offset, 3000);
});

test('does not retry a permission error', async () => {
    const server = fakeServer({ patch: () => 403 });
    await assert.rejects(run(makeFile(500), server), { status: 403 });
    assert.equal(server.state.patchAttempts, 1);
});

test('gives up after repeated failures', async () => {
    const server = fakeServer({ patch: () => 503 });
    await assert.rejects(run(makeFile(500), server), { status: 503 });
    assert.ok(server.state.patchAttempts > 1 && server.state.patchAttempts < 10);
});

test('an aborted upload rejects with AbortError', async () => {
    const controller = new AbortController();
    const server = fakeServer({ patch: () => { controller.abort(); return null; } });
    await assert.rejects(run(makeFile(3000), server, { signal: controller.signal }), { name: 'AbortError' });
});

test('refuses an empty file', async () => {
    await assert.rejects(run(makeFile(0), fakeServer()), TusError);
});

test('error messages come from the catalog, and a failed request keeps its status', async () => {
    const { t } = await import('../../../dev/i18n/index.js');

    await assert.rejects(run(makeFile(0), fakeServer()), { message: t('uploads.errorEmptyFile') });
    await assert.rejects(run(makeFile(500), fakeServer({ patch: () => 403 })), (err) => {
        assert.equal(err.message, t('uploads.failed'));
        assert.equal(err.status, 403, 'the status is kept as data, not written into the message');
        return true;
    });
});

test('a file refused as possibly identifying a patient fails at once, with its reasons in the browser language', async () => {
    const refusal = JSON.stringify({
        error: {
            code: 'NOT_DEIDENTIFIED',
            key: 'deidentify.refused',
            vars: { name: 'study.zip' },
            message: 'server English',
            reasons: [
                { key: 'deidentify.dicom.date', vars: { tag: 'Study Date' }, message: 'x', file: 'a/IM1', otherFiles: 2 },
                { key: 'deidentify.text.date', vars: { field: 'deidentify.where.file_name' }, message: 'x', file: null, otherFiles: 0 },
            ],
            moreReasons: 3,
        },
    });
    const server = fakeServer({ patch: () => 422 });
    const transport = async (opts) => {
        const response = await server.transport(opts);
        return response.status === 422 ? { ...response, body: () => refusal } : response;
    };
    await assert.rejects(run(makeFile(500), { transport }), (err) => {
        assert.equal(err.code, NOT_DEIDENTIFIED);
        assert.equal(err.status, 422);
        assert.match(err.message, /^“study\.zip” wasn’t added because it may contain details that identify a patient/);
        assert.deepEqual(err.reasons, [
            { text: 'Study Date has a date.', file: 'a/IM1 · and 2 more files' },
            { text: 'The name has a date.' },
            { text: '…and 3 more.' },
        ]);
        return true;
    });
    assert.equal(server.state.patchAttempts, 1, 'a refusal is not retried');
});

test('a refused upload without a readable reason is a plain failure', async () => {
    const server = fakeServer({ patch: () => 422 });
    const transport = async (opts) => ({ ...(await server.transport(opts)), body: () => 'not json' });
    await assert.rejects(run(makeFile(500), { transport }), (err) => err.code === null && err.reasons.length === 0);
});

test('a file held for its uploader to confirm keeps its upload URL, to answer for it', async () => {
    const held = JSON.stringify({
        error: {
            code: 'NEEDS_CONFIRMATION', key: 'deidentify.confirm', vars: { name: 'Scene.mrb', minutes: 15 }, message: 'x',
            reasons: [{ key: 'deidentify.text.date', vars: { field: 'deidentify.where.scene_dicom' }, message: 'x', file: 'Scene.mrml', otherFiles: 0 }],
            moreReasons: 0,
        },
    });
    const server = fakeServer({ patch: () => 422 });
    const transport = async (opts) => ({ ...(await server.transport(opts)), body: () => held });
    await assert.rejects(run(makeFile(500), { transport }), (err) => {
        assert.equal(err.code, NEEDS_CONFIRMATION);
        assert.equal(err.uploadUrl, UPLOAD_URL);
        assert.match(err.message, /is on hold .* within 15 minutes/);
        assert.deepEqual(err.reasons, [{ text: 'A DICOM detail in the scene has a date.', file: 'Scene.mrml' }]);
        return true;
    });
});

test('an upload that fails for good, or is cancelled, is deleted from the server', async () => {
    const failing = fakeServer({ patch: () => 403 });
    await assert.rejects(run(makeFile(3000), failing));
    assert.equal(failing.state.deleted, 1);

    const controller = new AbortController();
    const cancelled = fakeServer({ patch: (n) => { if (n === 2) controller.abort(); return null; } });
    await assert.rejects(run(makeFile(3000), cancelled, { signal: controller.signal }), { name: 'AbortError' });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    assert.equal(cancelled.state.deleted, 1);
});

test('a finished upload is not deleted, nor a refused or held one (the server has them in hand)', async () => {
    const done = fakeServer();
    await run(makeFile(3000), done);
    assert.equal(done.state.deleted, 0);

    for (const code of ['NOT_DEIDENTIFIED', 'NEEDS_CONFIRMATION']) {
        const server = fakeServer({ patch: () => 422 });
        const body = JSON.stringify({ error: { code, message: 'x', reasons: [] } });
        const transport = async (opts) => ({ ...(await server.transport(opts)), body: () => body });
        await assert.rejects(run(makeFile(500), { transport }), { code });
        assert.equal(server.state.deleted, 0, code);
    }
});
