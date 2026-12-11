#!/usr/bin/env node
/**
 * Writes backend/src/deidentify/dicomProfile.json: DICOM PS3.15 Annex E, Table E.1-1 (the Basic
 * Application Level Confidentiality Profile and its options), which the upload checks read.
 *
 *   node scripts/generate-dicom-profile.mjs [commit]
 *
 * The table comes from the machine-readable copy of the standard kept by innolitics/dicom-standard
 * (MIT), pinned to a commit so the output only changes when this script's pin does. Run it again
 * after moving the pin to a newer release of the standard, and review the diff.
 */

import { writeFile } from 'node:fs/promises';

const COMMIT = process.argv[2] || '90571bcc4e46b08bc815bd683e6c466308bcff9a';
const SOURCE = `https://raw.githubusercontent.com/innolitics/dicom-standard/${COMMIT}/standard/confidentiality_profile_attributes.json`;
const OUT = new URL('../backend/src/deidentify/dicomProfile.json', import.meta.url);

// The source's option columns, by the names the checks use.
const OPTIONS = {
    cleanDescOpt: 'cleanDescriptors',
    cleanStructContOpt: 'cleanStructuredContent',
    rtnLongFullDatesOpt: 'retainFullDates',
    rtnLongModifDatesOpt: 'retainModifiedDates',
    rtnUIDsOpt: 'retainUids',
    rtnPatCharsOpt: 'retainPatientCharacteristics',
    rtnDevIdOpt: 'retainDeviceIdentity',
    rtnInstIdOpt: 'retainInstitutionIdentity',
    cleanGraphOpt: 'cleanGraphics',
    rtnSafePrivOpt: 'retainSafePrivate',
};

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`Could not fetch ${SOURCE}: ${response.status}`);
const rows = await response.json();

// The row for all private attributes ("(GGGG,EEEE) WHERE GGGG IS ODD") is a rule, not a tag:
// the checks apply it themselves.
const fields = rows.filter((row) => !/where/i.test(row.tag)).map((row) => {
    // "(0008,0050)" -> "00080050"; repeating groups keep their x's: "(60XX,3000)" -> "60xx3000".
    const tag = row.tag.replace(/[(),]/g, '').toLowerCase();
    if (!/^[0-9a-fx]{8}$/.test(tag)) throw new Error(`Unexpected tag ${row.tag}`);
    const options = {};
    for (const [column, name] of Object.entries(OPTIONS)) {
        if (row[column]) options[name] = row[column];
    }
    return { tag, name: row.name, action: row.basicProfile, ...(Object.keys(options).length ? { options } : {}) };
}).sort((a, b) => a.tag.localeCompare(b.tag));

const out = {
    source: `innolitics/dicom-standard@${COMMIT} (MIT), from DICOM PS3.15 Table E.1-1`,
    fields,
};
await writeFile(OUT, `${JSON.stringify(out, null, 1)}\n`);
console.log(`Wrote ${fields.length} fields to ${OUT.pathname}`);
