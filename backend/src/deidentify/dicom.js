/**
 * DICOM header check against PS3.15 Annex E (dicomProfile.json, from scripts/generate-dicom-profile.mjs).
 *
 * A file passes when:
 * - it is marked de-identified: Patient Identity Removed (0012,0062) is YES, which the standard
 *   asks every de-identifier to set;
 * - every field the profile says to remove (X) is absent or empty, and so is every date it says
 *   to empty (Z, X/Z), apart from the options accepted below;
 * - it has no private (vendor) fields, whose contents can't be known;
 * - Patient's Age, if kept, is 89 or under.
 * Fields the profile replaces with a dummy value or a new UID (D, U; dates included) can't be told
 * apart from the original by machine, so the marker stands for them.
 *
 * Warnings (the uploader confirms): images that may have text burned into their pixels, and
 * documents wrapped in DICOM (encapsulated PDF or CDA). Neither can be checked by reading the header.
 *
 * Fields after the pixel data are only checked in files small enough to read whole (FULL_READ).
 */

import zlib from 'node:zlib';
import dicomParser from 'dicom-parser';
import profile from './dicomProfile.json' with { type: 'json' };

/** Read files up to this size whole; for larger ones, only the header before the pixel data. */
export const FULL_READ = 64 * 1024 * 1024;

/**
 * The profile options (PS3.15 E.3) a file may have used. Patient characteristics (sex, age, size,
 * weight) aren't Safe Harbor identifiers; descriptions, structured content and graphics are
 * "cleaned", which no check can confirm. Not accepted: full dates, UIDs, device and
 * institution identity, and private fields.
 */
const ACCEPTED_OPTIONS = ['retainPatientCharacteristics', 'cleanDescriptors', 'cleanStructuredContent', 'cleanGraphics'];
/** Dates shifted per patient (0028,0303 MODIFIED) are accepted: research sets such as TCIA's use them. */
const SHIFTED_DATES_OPTION = 'retainModifiedDates';

/** Kinds of image that often have patient details drawn into the pixels: ultrasound, screen and
 * camera captures, endoscopy, scanned documents. (Modality (0008,0060) values.) */
const BURNED_IN_MODALITIES = new Set(['US', 'IVUS', 'OT', 'XC', 'ES', 'GM', 'DOC']);
const SECONDARY_CAPTURE_SOP = '1.2.840.10008.5.1.4.1.1.7';
const ENCAPSULATED_DOCUMENT_SOP = '1.2.840.10008.5.1.4.1.1.104';
/** The Clean Pixel Data option's code (PS3.16 CID 7050), in De-identification Method Code Sequence. */
const CLEAN_PIXEL_DATA_CODE = '113101';

const PROFILE = new Map(profile.fields.map((field) => [field.tag, field]));
const DATE_NAME = /\bDate(?:Time)?\b/;

/** The profile row for an element tag ('x60023000'), including repeating groups (60xx3000). */
function profileRow(tag) {
    const t = tag.slice(1);
    return PROFILE.get(t) ?? PROFILE.get(`${t.slice(0, 2)}xx${t.slice(4)}`) ?? PROFILE.get(`${t.slice(0, 2)}xxxxxx`);
}

function isEmpty(dataSet, element) {
    if (element.items) return element.items.length === 0;
    const bytes = dataSet.byteArray.subarray(element.dataOffset, element.dataOffset + element.length);
    // Padding (NUL, space) and value separators (\) only.
    return bytes.every((b) => b === 0x00 || b === 0x20 || b === 0x5c);
}

function allowedByOption(row, datesShifted) {
    const options = row.options || {};
    return ACCEPTED_OPTIONS.some((name) => options[name]) || (datesShifted && !!options[SHIFTED_DATES_OPTION]);
}

function checkDataSet(dataSet, state, findings) {
    for (const [tag, element] of Object.entries(dataSet.elements)) {
        if (parseInt(tag.slice(1, 5), 16) % 2 === 1) {
            state.hasPrivate = true;
            continue;
        }
        const row = profileRow(tag);
        if (row && !row.action.includes('U') && !isEmpty(dataSet, element) && !allowedByOption(row, state.datesShifted)) {
            if (row.action === 'X') {
                findings.push({ key: 'deidentify.dicom.field', vars: { tag: row.name } });
                continue; // what's inside doesn't matter: it all has to go
            }
            if (DATE_NAME.test(row.name) && !row.action.includes('D')) findings.push({ key: 'deidentify.dicom.date', vars: { tag: row.name } });
        }
        for (const item of element.items ?? []) {
            if (item.dataSet) checkDataSet(item.dataSet, state, findings);
        }
    }
}

const text = (dataSet, tag) => String(dataSet.string(tag) ?? '').trim().toUpperCase();

/** Whether the de-identifier says it removed burned-in text (the Clean Pixel Data option). */
function cleanedPixels(dataSet) {
    const items = dataSet.elements.x00120064?.items ?? [];
    return items.some((item) => item.dataSet && text(item.dataSet, 'x00080100') === CLEAN_PIXEL_DATA_CODE);
}

/**
 * Whether the images may have text burned in: Burned In Annotation (0028,0301) says so, or, when it
 * doesn't say, the kind of image often has (ultrasound, secondary capture, ...). Not when the file
 * says that text was cleaned, or Burned In Annotation is NO.
 */
function mayHaveBurnedInText(dataSet) {
    if (cleanedPixels(dataSet)) return false;
    const burnedIn = text(dataSet, 'x00280301');
    if (burnedIn) return burnedIn === 'YES';
    return BURNED_IN_MODALITIES.has(text(dataSet, 'x00080060'))
        || String(dataSet.string('x00080016') ?? '').trim().startsWith(SECONDARY_CAPTURE_SOP);
}

/** Deflated transfer syntax: dicom-parser hands over the rest of the file to inflate. */
function inflater(byteArray, position) {
    const inflated = zlib.inflateRawSync(byteArray.subarray(position), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const out = new Uint8Array(position + inflated.length);
    out.set(byteArray.subarray(0, position));
    out.set(inflated, position);
    return out;
}

/**
 * Findings ({ key, vars }) for a DICOM file. `complete`: `bytes` is the whole file, not just its start.
 */
export function checkDicom(bytes, { complete }) {
    let dataSet;
    try {
        dataSet = dicomParser.parseDicom(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), {
            inflater,
            ...(complete ? {} : { untilTag: 'x7fe00010' }),
        });
    } catch {
        return [{ key: 'deidentify.unreadable' }];
    }

    const findings = [];
    if (text(dataSet, 'x00120062') !== 'YES') findings.push({ key: 'deidentify.dicom.not_marked' });
    const state = {
        datesShifted: text(dataSet, 'x00280303') === 'MODIFIED',
        hasPrivate: false,
    };
    checkDataSet(dataSet, state, findings);
    if (state.hasPrivate) findings.push({ key: 'deidentify.dicom.private' });

    const age = /^(\d{3})Y$/.exec(String(dataSet.string('x00101010') ?? '').trim());
    if (age && Number(age[1]) > 89) findings.push({ key: 'deidentify.dicom.age' });

    if (String(dataSet.string('x00080016') ?? '').trim().startsWith(ENCAPSULATED_DOCUMENT_SOP)) {
        findings.push({ key: 'deidentify.document', warn: true });
    } else if (mayHaveBurnedInText(dataSet)) {
        findings.push({ key: 'deidentify.dicom.burned_in', warn: true });
    }
    return findings;
}
