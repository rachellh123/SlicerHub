import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

// The TUS upload route must require collaborator access to the case in the URL, refuse
// GET (which @tus/server would answer with the file bytes), and only let the original
// uploader resume/inspect/cancel an upload on the case it was started on.
process.env.AUTH_PROVIDER = 'keycloak';

// @tus/* are resolved from backend/node_modules, so mock them at that resolved path.
const tusPkg = (name) => new URL(`../../../backend/node_modules/@tus/${name}/dist/index.js`, import.meta.url).href;

const uploads = {}; // uploadId -> { id, metadata }
const removed = []; // upload ids deleted from the store
const uploadInfo = new Map(); // the store's per-upload info (where holds are kept)
let tusOptions = null;
const tusHandled = [];
mock.module(tusPkg('file-store'), {
    namedExports: {
        FileStore: class {
            async getUpload(id) {
                if (!uploads[id]) throw new Error('not found');
                return uploads[id];
            }
            async remove(id) { removed.push(id); uploadInfo.delete(id); }
            configstore = {
                get: async (id) => structuredClone(uploadInfo.get(id)),
                set: async (id, value) => { uploadInfo.set(id, structuredClone(value)); },
            };
        }
    }
});
// The checks themselves are tested in deidentify.test.mjs; here, what the route does with their findings.
const deidentify = { nameFindings: [], fileFindings: [] };
mock.module('../../../backend/src/deidentify/index.js', {
    namedExports: {
        checkName: () => deidentify.nameFindings,
        checkUpload: async () => deidentify.fileFindings,
        refusing: (findings) => findings.filter((f) => f.refuses),
        refusalBody: (name, findings) => ({ error: { code: 'NOT_DEIDENTIFIED', name, reasons: findings } }),
        confirmationBody: (name, findings) => ({ error: { code: 'NEEDS_CONFIRMATION', name, reasons: findings } }),
    }
});
mock.module(tusPkg('server'), {
    namedExports: {
        Server: class {
            constructor(opts) { tusOptions = opts; }
            handle(req, res) { tusHandled.push(req.method); res.status(204).end(); }
        }
    }
});
mock.module('../../../backend/src/middleware/authMiddleware.js', {
    namedExports: { authenticateToken: (req, res, next) => next() }
});

const roles = {}; // `${sub}:${caseId}` -> role
mock.module('../../../backend/src/services/keycloakAdmin.js', {
    namedExports: {
        isSiteAdminAccount: async () => false,
        getUserCaseRole: async (sub, caseId) => roles[`${sub}:${caseId}`] ?? null,
        getUserCaseRoleMap: async () => ({}),
        listCaseCollaborators: async () => [],
    }
});
mock.module('../../../backend/src/services/caseGroupAccess.js', {
    namedExports: {
        getCaseRoleFromGroups: async () => null,
        getCaseRoleMapFromGroups: async () => ({}),
        listGroupAccessForCase: async () => [],
    }
});

const { registerCaseTusRoute } = await import('../../../backend/src/routes/caseTus.js');

const cases = { 5: { id: 5, owner_id: 'kc-owner' } };
const payload = {
    async findByID({ collection, id }) {
        if (collection === 'cases' && cases[id]) return cases[id];
        throw new Error('not found');
    },
    created: [],
    async create({ data }) { this.created.push(data); return data; }
};

const routes = [];
const route = (method) => (path, ...handlers) => {
    const keys = [];
    const pattern = path.replace(/:([^/]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; });
    routes.push({ method, re: new RegExp(`^${pattern}$`), keys, handlers });
};
const app = { all: route('*'), post: route('POST'), delete: route('DELETE') };
registerCaseTusRoute(app, payload);

function dispatch(method, path, user) {
    const route = routes.find((r) => (r.method === '*' || r.method === method) && r.re.test(path));
    const m = route.re.exec(path);
    const params = {};
    route.keys.forEach((k, i) => { params[k] = m[i + 1]; });
    const req = { method, path, params, user, headers: {} };
    return new Promise((resolve) => {
        const res = {
            _status: 200,
            status(code) { this._status = code; return this; },
            json(body) { resolve({ status: this._status, body }); },
            end() { resolve({ status: this._status }); }
        };
        let i = 0;
        const next = (err) => {
            if (err) return resolve({ error: err });
            route.handlers[i++](req, res, next);
        };
        next();
    });
}

const OWNER = { id: 'kc-owner', role: 'user', keycloakSub: 'kc-owner' };
const COLLAB = { id: 'kc-collab', role: 'user', keycloakSub: 'kc-collab' };
const READER = { id: 'kc-reader', role: 'user', keycloakSub: 'kc-reader' };
const STRANGER = { id: 'kc-stranger', role: 'user', keycloakSub: 'kc-stranger' };

test.beforeEach(() => {
    tusHandled.length = 0;
    removed.length = 0;
    deidentify.nameFindings = [];
    deidentify.fileFindings = [];
    for (const k of Object.keys(roles)) delete roles[k];
    for (const k of Object.keys(uploads)) delete uploads[k];
    uploadInfo.clear();
    roles['kc-collab:5'] = 'collaborator';
    roles['kc-reader:5'] = 'read_only';
});

test('someone with no access to the case cannot start an upload', async () => {
    const r = await dispatch('POST', '/api/cases/5/files/tus', STRANGER);
    assert.equal(r.error?.statusCode, 404); // as if the case didn't exist
    assert.deepEqual(tusHandled, []);
});

test('read-only collaborators cannot upload', async () => {
    const r = await dispatch('POST', '/api/cases/5/files/tus', READER);
    assert.equal(r.error?.statusCode, 403);
});

test('owners and collaborators can start an upload', async () => {
    assert.equal((await dispatch('POST', '/api/cases/5/files/tus', OWNER)).status, 204);
    assert.equal((await dispatch('POST', '/api/cases/5/files/tus', COLLAB)).status, 204);
    assert.deepEqual(tusHandled, ['POST', 'POST']);
});

test('an unknown case is a 404', async () => {
    assert.equal((await dispatch('POST', '/api/cases/999/files/tus', OWNER)).status, 404);
    assert.equal((await dispatch('POST', '/api/cases/abc/files/tus', OWNER)).status, 404);
});

test('GET is refused so uploads cannot be downloaded through TUS', async () => {
    uploads.u1 = { id: 'u1', metadata: { caseId: '5', uploaderSub: 'kc-owner' } };
    const r = await dispatch('GET', '/api/cases/5/files/tus/u1', OWNER);
    assert.equal(r.status, 405);
    assert.deepEqual(tusHandled, []);
});

test('only the original uploader can resume an upload, and only on its case', async () => {
    uploads.u1 = { id: 'u1', metadata: { caseId: '5', uploaderSub: 'kc-collab' } };
    assert.equal((await dispatch('PATCH', '/api/cases/5/files/tus/u1', COLLAB)).status, 204);
    assert.equal((await dispatch('PATCH', '/api/cases/5/files/tus/u1', OWNER)).status, 404);
    assert.equal((await dispatch('DELETE', '/api/cases/5/files/tus/u1', OWNER)).status, 404);

    cases[6] = { id: 6, owner_id: 'kc-collab' };
    assert.equal((await dispatch('HEAD', '/api/cases/6/files/tus/u1', COLLAB)).status, 404);
    assert.equal((await dispatch('PATCH', '/api/cases/5/files/tus/missing', COLLAB)).status, 404);
});

test('new uploads are stamped with the case and uploader, overriding client metadata', async () => {
    const expressReq = { params: { caseId: '5' }, tusUploaderSub: 'kc-collab' };
    const out = await tusOptions.onUploadCreate(
        { runtime: { node: { req: expressReq } } },
        { metadata: { filename: 'scan.mrb', caseId: '999', uploaderSub: 'kc-owner' } }
    );
    assert.deepEqual(out.metadata, { filename: 'scan.mrb', caseId: '5', uploaderSub: 'kc-collab' });
});

test("a finished upload stores the uploader's choice of default; a malformed one is dropped", async () => {
    const req = { runtime: { node: { req: { params: { caseId: '5' }, tusUploaderSub: 'kc-collab' } } } };
    const finish = (openWith) => tusOptions.onUploadFinish(req, { id: 'u1', size: 3, metadata: { filename: 'scan.mrb', openWith } });
    payload.created.length = 0;
    await finish('case:12');
    await finish('viewer:full');
    await finish('case:12; drop table');
    await finish(undefined);
    assert.deepEqual(payload.created.map((d) => d.open_with), ['case:12', 'viewer:full', null, null]);
});

test('an upload whose name refuses it is refused before any bytes are sent; a name that only holds it is let through', async () => {
    const expressReq = { params: { caseId: '5' }, tusUploaderSub: 'kc-collab' };
    const create = () => tusOptions.onUploadCreate({ runtime: { node: { req: expressReq } } }, { id: 'u2', metadata: { filename: 'x.nrrd' } });
    deidentify.nameFindings = [{ key: 'deidentify.text.email', refuses: true }];
    await assert.rejects(create(), (err) => err.status_code === 422 && JSON.parse(err.body).error.code === 'NOT_DEIDENTIFIED');
    deidentify.nameFindings = [{ key: 'deidentify.text.date' }];
    assert.equal((await create()).metadata.caseId, '5');
});

test('a finished upload with a refusing finding is deleted, refused and never recorded', async () => {
    deidentify.fileFindings = [{ key: 'deidentify.dicom.not_marked', refuses: true }];
    const req = { runtime: { node: { req: { params: { caseId: '5' }, tusUploaderSub: 'kc-collab' } } } };
    payload.created.length = 0;
    await assert.rejects(
        tusOptions.onUploadFinish(req, { id: 'u3', size: 3, metadata: { filename: 'scan.dcm' } }),
        (err) => err.status_code === 422 && JSON.parse(err.body).error.reasons[0].key === 'deidentify.dicom.not_marked',
    );
    assert.deepEqual(removed, ['u3']);
    assert.deepEqual(payload.created, []);
});

test('a finished upload with nothing refusing is held for its uploader, who can confirm it once', async () => {
    deidentify.fileFindings = [{ key: 'deidentify.text.date' }];
    const meta = { filename: 'Scene.mrb', caseId: '5', uploaderSub: 'kc-collab' };
    uploads.u4 = { id: 'u4', size: 3, metadata: meta };
    uploadInfo.set('u4', { id: 'u4', size: 3, metadata: meta });
    payload.created.length = 0;

    const req = { runtime: { node: { req: { params: { caseId: '5' }, tusUploaderSub: 'kc-collab' } } } };
    await assert.rejects(
        tusOptions.onUploadFinish(req, { id: 'u4', size: 3, metadata: meta }),
        (err) => err.status_code === 422 && JSON.parse(err.body).error.code === 'NEEDS_CONFIRMATION',
    );
    assert.deepEqual(payload.created, [], 'nothing is recorded while it is held');
    assert.deepEqual(removed, []);

    // Only the uploader can answer for it.
    assert.equal((await dispatch('POST', '/api/cases/5/files/tus/u4/confirmation', OWNER)).status, 404);

    const confirmed = await dispatch('POST', '/api/cases/5/files/tus/u4/confirmation', COLLAB);
    assert.equal(confirmed.status, 201);
    assert.equal(payload.created.length, 1);
    const { deidentify_confirmation: confirmation, uploaded_by: uploadedBy } = payload.created[0];
    assert.equal(uploadedBy, 'kc-collab');
    assert.equal(confirmation.by, 'kc-collab');
    assert.deepEqual(confirmation.warnings, ['deidentify.text.date']);

    const again = await dispatch('POST', '/api/cases/5/files/tus/u4/confirmation', COLLAB);
    assert.equal(again.error?.statusCode, 404, 'a second confirmation records nothing');
    const discard = await dispatch('DELETE', '/api/cases/5/files/tus/u4/confirmation', COLLAB);
    assert.equal(discard.error?.statusCode, 404, 'a confirmed file is not deleted through this route');
    assert.equal(payload.created.length, 1);
    assert.deepEqual(removed, []);
});

test('a held upload its uploader declines is deleted', async () => {
    deidentify.fileFindings = [{ key: 'deidentify.text.date' }];
    const meta = { filename: 'Scene.mrb', caseId: '5', uploaderSub: 'kc-collab' };
    uploads.u5 = { id: 'u5', size: 3, metadata: meta };
    uploadInfo.set('u5', { id: 'u5', size: 3, metadata: meta });
    const req = { runtime: { node: { req: { params: { caseId: '5' }, tusUploaderSub: 'kc-collab' } } } };
    await assert.rejects(tusOptions.onUploadFinish(req, { id: 'u5', size: 3, metadata: meta }));

    assert.equal((await dispatch('DELETE', '/api/cases/5/files/tus/u5/confirmation', COLLAB)).status, 204);
    assert.deepEqual(removed, ['u5']);
});

test('finished uploads cannot be deleted through TUS', () => {
    assert.equal(tusOptions.disableTerminationForFinishedUploads, true);
});
