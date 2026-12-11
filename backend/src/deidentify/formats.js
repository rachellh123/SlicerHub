/**
 * Checks for the free text in image-file headers, Slicer scenes and photo details. Each returns
 * findings ({ key, vars }) from the bytes it's given.
 */

import exifr from 'exifr';
import { identifierKinds } from './patterns.js';

/**
 * Findings for identifiers in `text`; `where` names the place they were found (deidentify.where.*).
 * Kinds in `warn` are warnings: the uploader may confirm the file is de-identified anyway.
 */
export function textFindings(text, where, { skip = [], warn = [] } = {}) {
    return identifierKinds(text)
        .filter((kind) => !skip.includes(kind))
        .map((kind) => ({
            key: `deidentify.text.${kind}`,
            vars: { field: `deidentify.where.${where}` },
            ...(warn.includes(kind) ? { warn: true } : {}),
        }));
}

const latin1 = (bytes) => Buffer.from(bytes).toString('latin1').replace(/\0.*$/s, '');

/** NIfTI-1 or -2 header: sizeof_hdr (348 or 540), little- or big-endian. */
export function niftiVersion(bytes) {
    if (bytes.length < 4) return null;
    for (const size of [bytes.readInt32LE(0), bytes.readInt32BE(0)]) {
        if (size === 348 && bytes.length >= 348) return { size, descrip: 148, auxFile: 228, le: size === bytes.readInt32LE(0) };
        if (size === 540 && bytes.length >= 540) return { size, descrip: 240, auxFile: 320, le: size === bytes.readInt32LE(0) };
    }
    return null;
}

/** NIfTI: the description and aux_file text fields, and any header extensions. */
export function checkNifti(bytes) {
    const version = niftiVersion(bytes);
    if (!version) return [{ key: 'deidentify.unreadable' }];
    const findings = [
        ...textFindings(latin1(bytes.subarray(version.descrip, version.descrip + 80)), 'nifti_description'),
        ...textFindings(latin1(bytes.subarray(version.auxFile, version.auxFile + 24)), 'nifti_description'),
    ];
    // Extensions: a flag byte after the header, then blocks of (size, code, data).
    if (bytes[version.size]) {
        const int32 = (at) => (version.le ? bytes.readInt32LE(at) : bytes.readInt32BE(at));
        for (let at = version.size + 4; at + 8 <= bytes.length;) {
            const size = int32(at);
            if (size < 16 || size % 16) break;
            if (int32(at + 4) === 2) findings.push({ key: 'deidentify.nifti_dicom' });
            else findings.push(...textFindings(latin1(bytes.subarray(at + 8, at + size)), 'nifti_extension'));
            at += size;
        }
    }
    return findings;
}

/** NRRD: every header line (fields, key/value pairs, comments), up to the blank line before the data. */
export function checkNrrd(bytes) {
    const text = Buffer.from(bytes).toString('latin1');
    if (!text.startsWith('NRRD')) return [{ key: 'deidentify.unreadable' }];
    const header = text.split(/\r?\n\r?\n/, 1)[0];
    return header.split(/\r?\n/).slice(1).flatMap((line) => textFindings(line, 'nrrd_header'));
}

const XML_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
const decodeXml = (text) => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => (
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : XML_ENTITIES[name] ?? all));

function xmlAttributes(tagText) {
    const out = {};
    for (const [, name, value] of tagText.matchAll(/([\w:.-]+)="([^"]*)"/g)) out[name] = decodeXml(value);
    return out;
}

/** "Family, Given": how a patient's name may be shown in a scene (only checked where a name is expected). */
const LISTED_NAME = /^\s*\p{L}[\p{L}'-]+,\s*\p{L}[\p{L}'-]+/u;

/**
 * Slicer scene (.mrml). A scene made from DICOM keeps the patient's details as subject hierarchy
 * attributes (DICOM.PatientName, DICOM.PatientBirthDate, ...), and names the patient's folder
 * after them. UIDs are expected there (they were replaced when the DICOM was de-identified).
 * Study and series dates are only warnings: unlike DICOM, a scene doesn't say whether they were
 * shifted, so the uploader confirms.
 */
export function checkMrml(text) {
    const findings = [];
    for (const [, tagText] of text.matchAll(/<SubjectHierarchyItem\b([^>]*)>/g)) {
        const item = xmlAttributes(tagText);
        // attributes="DICOM.PatientName^Doe^Jane|DICOM.PatientSex^F|": name, then ^, then value.
        const dicom = Object.fromEntries(String(item.attributes ?? '').split('|')
            .filter((pair) => pair.includes('^'))
            .map((pair) => [pair.slice(0, pair.indexOf('^')), pair.slice(pair.indexOf('^') + 1)])
            .filter(([name, value]) => name.startsWith('DICOM.') && value.trim()));
        const isPatient = Object.keys(dicom).some((name) => name.startsWith('DICOM.Patient'));
        if (dicom['DICOM.PatientBirthDate']) findings.push({ key: 'deidentify.scene.birth_date' });
        if (dicom['DICOM.PatientComments']) findings.push({ key: 'deidentify.scene.comments' });
        for (const [name, value] of Object.entries(dicom)) {
            if (/UIDs?$/.test(name) || name === 'DICOM.PatientBirthDate' || name === 'DICOM.PatientComments') continue;
            findings.push(...(isPatient && /Patient(Name|ID)$/.test(name)
                ? textFindings(value, 'scene_patient', { skip: ['uid'] })
                : textFindings(value, 'scene_dicom', { skip: ['uid'], warn: ['date'] })));
        }
        if (isPatient) {
            for (const value of [item.name, dicom['DICOM.PatientName']]) {
                if (value && LISTED_NAME.test(value)) findings.push({ key: 'deidentify.text.person_name', vars: { field: 'deidentify.where.scene_patient' } });
            }
        }
    }
    // Every node's and item's name ("CT 2024-03-01", "Doe^Jane").
    for (const [, name] of text.matchAll(/\sname="([^"]*)"/g)) {
        findings.push(...textFindings(decodeXml(name), 'scene_names', { skip: ['uid'] }));
    }
    return findings;
}

const SERIAL_FIELDS = ['BodySerialNumber', 'SerialNumber', 'LensSerialNumber', 'CameraSerialNumber', 'InternalSerialNumber'];
const DATE_FIELDS = ['DateTimeOriginal', 'CreateDate', 'ModifyDate', 'DateTimeDigitized', 'GPSDateStamp'];
const OWNER_FIELDS = ['CameraOwnerName', 'OwnerName', 'Artist'];

/**
 * Photo details (EXIF): location, when it was taken, device serial numbers, owner names.
 * `input`: the file's path (read as far as needed), or its first bytes.
 */
export async function checkPhoto(input) {
    // exifr fetches a string with "://" in it as a URL: only ever give it a local path (or bytes),
    // so a file's contents never leave the server while being checked.
    if (typeof input === 'string' && input.includes('://')) return [{ key: 'deidentify.unreadable' }];
    let exif;
    try {
        exif = await exifr.parse(typeof input === 'string' ? input : Buffer.from(input), {
            tiff: true, exif: true, gps: true, ifd1: false, interop: false,
            xmp: false, icc: false, iptc: false, jfif: false, ihdr: false,
            translateValues: false, reviveValues: false, mergeOutput: true,
        });
    } catch {
        return [{ key: 'deidentify.unreadable' }];
    }
    if (!exif) return [];
    const has = (names) => names.some((name) => String(exif[name] ?? '').trim());
    return [
        has(['GPSLatitude', 'GPSLongitude', 'latitude', 'longitude']) && 'gps',
        has(DATE_FIELDS) && 'date',
        has(SERIAL_FIELDS) && 'serial',
        has(OWNER_FIELDS) && 'owner',
    ].filter(Boolean).map((kind) => ({ key: `deidentify.photo.${kind}` }));
}
