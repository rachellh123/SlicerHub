/**
 * De-identification checks for case uploads (docs/deidentification.md). A file that fails is refused
 * and never stored: the uploader is told which checks failed, without the values found. A file
 * with only warnings ({ warn: true }) is held until its uploader confirms it (holds.js).
 *
 * Checked: the file's name, and its contents by type: DICOM headers, NIfTI and NRRD header text,
 * Slicer scenes (.mrml, and inside .mrb), photo details (EXIF). Zip archives, MRBs included, have
 * each file inside checked the same way, names and all. Documents can't be checked, so they're
 * warnings. Other types (meshes, archives other than zip) pass unchecked for now.
 */

import fs from 'node:fs';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import yauzl from 'yauzl';
import { msg } from '../i18n/index.js';
import { baseName } from './patterns.js';
import { checkDicom, FULL_READ } from './dicom.js';
import { textFindings, niftiVersion, checkNifti, checkNrrd, checkMrml, checkPhoto } from './formats.js';

/** Enough to tell the type, and for NIfTI/NRRD headers and photo details. */
const HEAD_BYTES = 2 * 1024 * 1024;
/** Reasons listed in a refusal; past this, a count. */
const MAX_REASONS = 10;
export const NOT_DEIDENTIFIED = 'NOT_DEIDENTIFIED';
/** Only warnings were found: the file is held until its uploader confirms it's de-identified. */
export const NEEDS_CONFIRMATION = 'NEEDS_CONFIRMATION';

const openZip = promisify(yauzl.open);

/** Findings for a name: each folder in a path, and the file's name without its type. */
export function checkName(filePath) {
    const parts = String(filePath ?? '').split(/[\\/]/).filter(Boolean);
    return parts.flatMap((part, i) => textFindings(i === parts.length - 1 ? baseName(part) : part, 'file_name'));
}

/** The first `size` bytes of a stream, then stops reading it. */
function readStreamHead(stream, size) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        const done = () => {
            stream.off('data', onData);
            stream.destroy();
            resolve(Buffer.concat(chunks).subarray(0, size));
        };
        const onData = (chunk) => {
            chunks.push(chunk);
            total += chunk.length;
            if (total >= size) done();
        };
        stream.on('data', onData);
        stream.on('end', done);
        stream.on('error', reject);
    });
}

/** Documents and text files: anything could be in them, so the uploader confirms (a warning). */
const DOCUMENT_TYPES = /\.(pdf|docx?|docm|xlsx?|xlsm|pptx?|odt|ods|odp|rtf|csv|tsv|txt)$/;
/** In a scene (.mrb), tables and text nodes are saved as these: scene data, not documents. */
const SCENE_TEXT_TYPES = /\.(csv|tsv|txt)$/;
const documentWarning = () => [{ key: 'deidentify.document', warn: true }];

const startsWith = (bytes, text, at = 0) => bytes.subarray(at, at + text.length).toString('latin1') === text;
const isZip = (bytes) => startsWith(bytes, 'PK\x03\x04') || startsWith(bytes, 'PK\x05\x06');
const isPhoto = (bytes) => startsWith(bytes, '\xff\xd8\xff') || startsWith(bytes, '\x89PNG')
    || startsWith(bytes, 'II*\0') || startsWith(bytes, 'MM\0*')
    || (startsWith(bytes, 'RIFF') && startsWith(bytes, 'WEBP', 8))
    || (startsWith(bytes, 'ftyp', 4) && /^(heic|heix|hevc|mif1|msf1|avif)$/.test(bytes.subarray(8, 12).toString('latin1')));

/**
 * Findings for one file's contents, or null for a zip archive to open. `source`: { name, size,
 * open(): Promise<readable stream>, each call a fresh read from the start; path, if on disk }.
 * `inScene`: it's inside an MRB.
 */
async function checkContents(source, { inScene = false } = {}) {
    const name = source.name.toLowerCase();
    const read = async (size) => readStreamHead(await source.open(), size);
    const head = await read(HEAD_BYTES);

    // PDF, or an old Office file (OLE). Before the zip check: newer Office files are zips.
    if (startsWith(head, '%PDF') || startsWith(head, '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')
        || (DOCUMENT_TYPES.test(name) && !(inScene && SCENE_TEXT_TYPES.test(name)))) {
        return documentWarning();
    }
    if (isZip(head) || /\.(mrb|zip)$/.test(name)) return null;
    if (startsWith(head, 'DICM', 128) || /\.(dcm|dicom)$/.test(name)) {
        const complete = source.size <= FULL_READ;
        const bytes = source.size <= head.length ? head : await read(Math.min(source.size, FULL_READ));
        return checkDicom(bytes, { complete });
    }
    if (head[0] === 0x1f && head[1] === 0x8b) {
        // Gzipped: NIfTI (.nii.gz) is checked; other gzip files aren't opened.
        const gunzip = zlib.createGunzip();
        pipeline(await source.open(), gunzip, () => {});
        const header = await readStreamHead(gunzip, HEAD_BYTES).catch(() => Buffer.alloc(0));
        return niftiVersion(header) || /\.nii\.gz$/.test(name) ? checkNifti(header) : [];
    }
    if (niftiVersion(head) && /\.(nii|hdr)$/.test(name)) return checkNifti(head);
    if (startsWith(head, 'NRRD') || /\.(nrrd|nhdr)$/.test(name)) return checkNrrd(head);
    if (/\.mrml$/.test(name)) {
        const bytes = source.size <= head.length ? head : await read(Math.min(source.size, FULL_READ));
        return checkMrml(bytes.toString('utf8'));
    }
    if (isPhoto(head)) return checkPhoto(source.path ?? head);
    return [];
}

/** Each file in a zip archive, by name and contents. An archive inside one isn't opened. */
async function checkArchive(filePath, { isScene }) {
    const zip = await openZip(filePath, { lazyEntries: true, autoClose: false });
    const openEntry = promisify(zip.openReadStream.bind(zip));
    const findings = [];
    try {
        for await (const entry of zipEntries(zip)) {
            const file = entry.fileName;
            const found = checkName(file);
            if (!file.endsWith('/')) {
                const source = { name: file, size: entry.uncompressedSize, open: () => openEntry(entry) };
                found.push(...(await checkContents(source, { inScene: isScene }).catch(() => [{ key: 'deidentify.unreadable' }])
                    ?? [{ key: 'deidentify.nested_archive' }]));
            }
            findings.push(...found.map((finding) => ({ ...finding, file })));
        }
    } finally {
        zip.close();
    }
    return findings;
}

/** A yauzl zip's entries, one at a time. */
async function* zipEntries(zip) {
    const next = () => new Promise((resolve, reject) => {
        const cleanup = () => {
            zip.off('entry', onEntry);
            zip.off('end', onEnd);
            zip.off('error', onError);
        };
        const onEntry = (entry) => { cleanup(); resolve(entry); };
        const onEnd = () => { cleanup(); resolve(null); };
        const onError = (error) => { cleanup(); reject(error); };
        zip.on('entry', onEntry);
        zip.on('end', onEnd);
        zip.on('error', onError);
        zip.readEntry();
    });
    for (let entry = await next(); entry; entry = await next()) yield entry;
}

/**
 * Findings ({ key, vars, file? }) for an uploaded file on disk, named `filename` by the uploader.
 * `file` is the path inside an archive. Anything that can't be read counts as a finding.
 */
export async function checkUpload(filePath, filename) {
    const findings = checkName(filename);
    try {
        const { size } = await fs.promises.stat(filePath);
        const source = { name: String(filename ?? ''), size, path: filePath, open: async () => fs.createReadStream(filePath) };
        findings.push(...(await checkContents(source)
            ?? await checkArchive(filePath, { isScene: /\.mrb$/i.test(String(filename ?? '')) })));
    } catch {
        findings.push({ key: 'deidentify.unreadable' });
    }
    return findings;
}

/** A finding's text in the server catalog; `field` names a catalog key too (as in AppError.fromKey). */
function findingText({ key, vars }) {
    return msg(key, vars?.field ? { ...vars, field: msg(vars.field) } : vars);
}

/** The reasons in a response: the same one for many files in an archive once, with the first file and a count. */
function reasonList(findings) {
    const grouped = new Map();
    for (const finding of findings) {
        const id = `${finding.key}|${JSON.stringify(finding.vars ?? {})}`;
        const seen = grouped.get(id);
        if (seen) seen.otherFiles += 1;
        else grouped.set(id, { ...finding, otherFiles: 0 });
    }
    const reasons = [...grouped.values()];
    return {
        reasons: reasons.slice(0, MAX_REASONS).map((finding) => ({
            key: finding.key,
            vars: finding.vars ?? null,
            message: findingText(finding),
            file: finding.file ?? null,
            otherFiles: finding.otherFiles,
        })),
        moreReasons: Math.max(0, reasons.length - MAX_REASONS),
    };
}

/** Findings that refuse a file outright; the rest are warnings the uploader may confirm. */
export const refusing = (findings) => findings.filter((finding) => !finding.warn);

/** The refusal for `filename`, as the JSON error body the API sends ({ error: ... }). */
export function refusalBody(filename, findings) {
    return {
        error: {
            code: NOT_DEIDENTIFIED,
            key: 'deidentify.refused',
            vars: { name: filename },
            message: msg('deidentify.refused', { name: filename }),
            ...reasonList(findings),
        },
    };
}

/**
 * The answer for a file held until its uploader confirms it's de-identified (only warnings found).
 * `confirmMinutes`: how long it's held.
 */
export function confirmationBody(filename, warnings, confirmMinutes) {
    const vars = { name: filename, minutes: confirmMinutes };
    return {
        error: {
            code: NEEDS_CONFIRMATION,
            key: 'deidentify.confirm',
            vars,
            message: msg('deidentify.confirm', vars),
            ...reasonList(warnings),
        },
    };
}
