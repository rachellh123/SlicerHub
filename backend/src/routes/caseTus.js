/**
 * TUS resumable-upload endpoint for case attachments.
 *
 * Mount path:  /api/cases/:caseId/files/tus
 *
 * Upload lifecycle:
 *   1. Browser POSTs to create an upload — TUS server assigns an upload ID.
 *   2. Browser PATCHes chunks until complete.
 *   3. On completion, onUploadFinish creates a Payload `attachments` record.
 *      storage_key = caseFiles/{uploadId}  (where FileStore actually wrote it)
 *
 * De-identification (deidentify/, docs/deidentification.md): a file whose name has a refusing
 * finding (deidentify `refusing`) is refused when the upload is created, before any bytes are
 * sent; one whose contents have one is refused when it finishes, and deleted. Either way the
 * response is 422 with the reasons, and no record is made. Any other finding, in the name or the
 * contents, holds the file instead (422, NEEDS_CONFIRMATION) until its uploader confirms it's
 * de-identified:
 *   POST   /api/cases/:caseId/files/tus/:uploadId/confirmation   records it, noting the confirmation
 *   DELETE /api/cases/:caseId/files/tus/:uploadId/confirmation   deletes it
 *
 * Storage backend swap:
 *   @tus/file-store → replace with a custom DataStore that wraps
 *   AzureBlobStore or S3Store when moving to cloud. No route-level changes.
 */

import path from 'path';
import { Server as TusServer } from '@tus/server';
import { FileStore } from '@tus/file-store';
import { authenticateToken } from '../middleware/authMiddleware.js';
import { assertCaseAccess } from '../utils/caseAccess.js';
import { isOpenWithKey } from '../services/workflows.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { NotFoundError } from '../utils/errors.js';
import { checkName, checkUpload, refusing, refusalBody, confirmationBody } from '../deidentify/index.js';
import { createHolds, HOLD_MINUTES } from '../deidentify/holds.js';
import { deleteAbandonedUploads } from '../services/abandonedUploads.js';

// FileStore writes files flat under this directory as {uploadId}.
// The storage key is caseFiles/{uploadId} — matches CASE_KEY_PREFIX in contract.js.
const CASE_FILES_DIR = path.resolve('caseFiles');
const ABANDONED_SWEEP_MS = 10 * 60 * 1000;

/**
 * The error @tus/server sends as the response to refuse an upload that may identify a patient.
 * The log names the reasons only: the file's name may itself identify someone.
 */
const findingKeys = (findings) => [...new Set(findings.map((finding) => finding.key))];

function refusal(filename, findings, { caseId, uploadId }) {
    console.warn('[TUS] upload refused: may identify a patient', { caseId, uploadId, reasons: findingKeys(findings) });
    return {
        status_code: 422,
        body: JSON.stringify(refusalBody(filename, findings)),
    };
}

/**
 * Registers the TUS upload route on the Express app.
 * Called from the main app setup after Payload is initialised.
 *
 * @param {import('express').Application} app
 * @param {import('payload').Payload} payload
 */
export function registerCaseTusRoute(app, payload) {
    const datastore = new FileStore({ directory: CASE_FILES_DIR });
    const holds = createHolds(datastore);
    holds.recover().catch((err) => console.warn('[TUS] could not recover held uploads', err?.message));

    // Unfinished uploads were never checked: delete them once idle for an hour (services/abandonedUploads.js).
    const sweepAbandoned = () => deleteAbandonedUploads(datastore, { directory: CASE_FILES_DIR })
        .then((count) => { if (count) console.log(`[TUS] deleted ${count} abandoned upload(s)`); })
        .catch((err) => console.warn('[TUS] abandoned-upload sweep failed', err?.message));
    sweepAbandoned();
    setInterval(sweepAbandoned, ABANDONED_SWEEP_MS).unref?.();

    /**
     * The attachment record for a finished upload (the file is already on disk, under
     * caseFiles/{uploadId}). `confirmation`: { by, at, warnings } when its uploader confirmed it's
     * de-identified despite warnings.
     */
    async function createAttachment(upload, { caseId, userId, confirmation = null }) {
        const meta = upload.metadata ?? {};
        const storageKey = `caseFiles/${upload.id}`;
        try {
            return await payload.create({
                collection: 'attachments',
                data: {
                    case:              parseInt(caseId, 10),
                    storage_key:       storageKey,
                    // Metadata values are already base64-decoded by @tus/utils — no extra decode needed.
                    original_filename: meta.filename || upload.id,
                    mime_type:         meta.filetype || 'application/octet-stream',
                    size_bytes:        upload.size ?? null,
                    uploaded_by:       userId,
                    // The uploader's choice of default; anything malformed is dropped, not fatal.
                    open_with:         isOpenWithKey(meta.openWith) ? meta.openWith : null,
                    deidentify_confirmation: confirmation,
                },
            });
        } catch (err) {
            console.error('[TUS] creating the attachment failed:', {
                caseId,
                userId,
                storageKey,
                uploadId: upload.id,
                error: err?.message,
                details: JSON.stringify(err?.data || err?.errors || ''),
            });
            throw err;
        }
    }

    const tusServer = new TusServer({
        // path is required but overridden by generateUrl below.
        path: '/api/cases',
        relativeLocation: true,
        datastore,
        // A finished upload is a case attachment; it is removed through the
        // attachments API (case admin only), never by a TUS DELETE.
        disableTerminationForFinishedUploads: true,

        // Build Location: /api/cases/{caseId}/files/tus/{uploadId}
        // req here is srvx's NodeRequest; original Express req is at req.runtime.node.req.
        generateUrl(req, { id }) {
            const expressReq = req.runtime?.node?.req ?? req;
            const caseId = expressReq.params?.caseId ?? 'unknown';
            return `/api/cases/${encodeURIComponent(caseId)}/files/tus/${encodeURIComponent(id)}`;
        },

        // Auth and case access are enforced by the Express middleware on the routes below.
        // onIncomingRequest is NOT used here because @tus/server wraps Express's req in a
        // srvx NodeRequest before calling hooks — req.user from Express is not present on it.

        /**
         * Stamp the case and uploader into the upload's metadata (overwriting anything
         * the client sent) so later PATCH/HEAD/DELETE requests can be tied back to them.
         */
        async onUploadCreate(req, upload) {
            const expressReq = req.runtime?.node?.req ?? req;
            const filename = upload.metadata?.filename || '';
            // Only a refusing name stops it before any bytes arrive; other findings hold it once finished.
            const nameFindings = checkName(filename);
            if (refusing(nameFindings).length) {
                throw refusal(filename, nameFindings, { caseId: expressReq.params?.caseId, uploadId: upload.id });
            }
            return {
                metadata: {
                    ...(upload.metadata ?? {}),
                    caseId: String(expressReq.params?.caseId ?? ''),
                    uploaderSub: String(expressReq.tusUploaderSub ?? ''),
                },
            };
        },

        /**
         * Called once the upload is 100% complete.
         * Creates the Payload attachment record; the file is already on disk.
         *
         * req here is srvx's NodeRequest wrapper; original Express req is at req.runtime.node.req.
         */
        async onUploadFinish(req, upload) {
            const expressReq = req.runtime?.node?.req ?? req;
            const caseId = expressReq.params?.caseId;
            // The upload guard below resolved the uploader's Keycloak id (tusUploaderSub).
            const userId = expressReq.tusUploaderSub
                || expressReq.user?.keycloakSub
                || null;
            const filename = upload.metadata?.filename || upload.id;

            if (!userId) {
                console.error('[TUS] onUploadFinish: uploader has no Keycloak identity — attachment not created', { caseId, uploadId: upload.id });
                throw new Error('[TUS] uploader has no Keycloak identity — cannot create attachment record');
            }

            const findings = await checkUpload(path.join(CASE_FILES_DIR, upload.id), filename);
            if (refusing(findings).length) {
                await datastore.remove(upload.id).catch((err) => {
                    console.error('[TUS] could not delete a refused upload', { caseId, uploadId: upload.id, error: err?.message });
                });
                throw refusal(filename, findings, { caseId, uploadId: upload.id });
            }
            if (findings.length) {
                await holds.hold(upload.id, findingKeys(findings));
                console.warn('[TUS] upload held for its uploader to confirm', { caseId, uploadId: upload.id, warnings: findingKeys(findings) });
                throw { status_code: 422, body: JSON.stringify(confirmationBody(filename, findings, HOLD_MINUTES)) };
            }

            await createAttachment(upload, { caseId, userId });
        },
    });

    /**
     * Uploading needs collaborator access to the case in the URL. An existing upload
     * can only be resumed, inspected or cancelled by the person who started it, on the
     * case it was started on. GET is refused: @tus/server would otherwise serve the
     * file bytes, bypassing the attachment download permission check.
     */
    async function requireCaseUploadAccess(req, res, next) {
        try {
            const method = req.method.toUpperCase();
            if (method === 'OPTIONS') return next();
            if (method === 'GET') {
                return res.status(405).json({ error: { message: 'Method not allowed' } });
            }

            const caseId = String(req.params.caseId || '');
            if (!/^\d+$/.test(caseId)) {
                return res.status(404).json({ error: { message: 'Case not found' } });
            }
            const caseDoc = await payload.findByID({ collection: 'cases', id: caseId, depth: 0 })
                .catch(() => null);
            if (!caseDoc) {
                return res.status(404).json({ error: { message: 'Case not found' } });
            }
            await assertCaseAccess(caseDoc, req, 'collaborator');

            const uploaderSub = req.user?.keycloakSub;
            if (!uploaderSub) {
                return res.status(403).json({ error: { message: 'A Keycloak identity is required to upload' } });
            }
            req.tusUploaderSub = uploaderSub;

            if (req.params.uploadId) {
                const upload = await datastore.getUpload(req.params.uploadId).catch(() => null);
                const meta = upload?.metadata ?? {};
                if (!upload || meta.caseId !== caseId || meta.uploaderSub !== uploaderSub) {
                    return res.status(404).json({ error: { message: 'Upload not found' } });
                }
            }
            next();
        } catch (err) {
            next(err);
        }
    }

    /** Confirm a held upload is de-identified: it becomes an attachment that notes the confirmation. */
    const CONFIRMATION_PATH = '/api/cases/:caseId/files/tus/:uploadId/confirmation';
    app.post(CONFIRMATION_PATH, authenticateToken, requireCaseUploadAccess, asyncHandler(async (req, res) => {
        const { caseId, uploadId } = req.params;
        const warnings = await holds.claim(uploadId);
        if (!warnings) throw NotFoundError.fromKey('deidentify.hold_expired', { minutes: HOLD_MINUTES });
        let attachment;
        try {
            const upload = await datastore.getUpload(uploadId);
            const userId = req.tusUploaderSub;
            attachment = await createAttachment(upload, {
                caseId, userId, confirmation: { by: userId, at: new Date().toISOString(), warnings },
            });
        } catch (err) {
            await holds.release(uploadId, { confirmed: false });
            throw err;
        }
        await holds.release(uploadId, { confirmed: true });
        console.log('[TUS] held upload confirmed de-identified by its uploader', { caseId, uploadId, warnings });
        res.status(201).json({ attachment });
    }));

    /** Don't add a held upload: it's deleted now rather than when the hold runs out. */
    app.delete(CONFIRMATION_PATH, authenticateToken, requireCaseUploadAccess, asyncHandler(async (req, res) => {
        if (!await holds.discard(req.params.uploadId)) throw NotFoundError.fromKey('deidentify.hold_expired', { minutes: HOLD_MINUTES });
        res.status(204).end();
    }));

    // All TUS methods under /api/cases/:caseId/files/tus[/:uploadId]
    app.all(
        '/api/cases/:caseId/files/tus',
        authenticateToken,
        requireCaseUploadAccess,
        (req, res) => tusServer.handle(req, res),
    );
    app.all(
        '/api/cases/:caseId/files/tus/:uploadId',
        authenticateToken,
        requireCaseUploadAccess,
        (req, res) => tusServer.handle(req, res),
    );
}
