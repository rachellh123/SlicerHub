import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { checkName, checkUpload, refusing, refusalBody } from '../../../backend/src/deidentify/index.js';
import { identifierKinds } from '../../../backend/src/deidentify/patterns.js';
import { checkPhoto } from '../../../backend/src/deidentify/formats.js';
import { dicomFile, sequenceItem, zipFile, niftiFile, mrmlScene, jpegWithExif, plainJpeg } from './helpers/deidentifyFixtures.mjs';

// Uploads that may identify a patient are held for their uploader to confirm, or for a few
// findings refused outright (docs/deidentification.md).

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deidentify-test-'));
test.after(() => fs.rm(dir, { recursive: true, force: true }));

let n = 0;
async function check(bytes, name) {
    const filePath = path.join(dir, `upload-${n += 1}`);
    await fs.writeFile(filePath, bytes);
    return checkUpload(filePath, name);
}
const keys = (findings) => findings.map((finding) => finding.key);
const tags = (findings) => findings.filter((f) => f.vars?.tag).map((f) => `${f.key}:${f.vars.tag}`);

test('names with dates, record numbers, UIDs, emails or DICOM person names are found', () => {
    assert.deepEqual(identifierKinds('IMG_20240301_143212'), ['date']);
    assert.deepEqual(identifierKinds('ct 01/03/2024'), ['date']);
    assert.deepEqual(identifierKinds('Mar 1, 2024 MRI'), ['date']);
    assert.deepEqual(identifierKinds('mrn 1234567'), ['id_number']);
    assert.deepEqual(identifierKinds('123-45-6789'), ['ssn']);
    assert.deepEqual(identifierKinds('jane.doe@example.org_ct'), ['email']);
    assert.deepEqual(identifierKinds('liver_seg@0.5mm'), [], 'a resolution, not an email');
    assert.deepEqual(identifierKinds('T1@3.0T'), [], 'a field strength, not an email');
    assert.deepEqual(identifierKinds('1.2.840.113619.2.55.3'), ['uid']);
    assert.deepEqual(identifierKinds('from jane@example.org'), ['email']);
    assert.deepEqual(identifierKinds('Doe^Jane'), ['person_name']);
});

test('ordinary names, counters, years, sizes and decimals pass', () => {
    for (const text of ['liver_seg', 'IM0000123', 'CT_2024', 'sizes: 256 256 1024',
        'space directions: (0.70312500000,0,0)', 'TE=30;Time=143212.500', 'SUBJ-001']) {
        assert.deepEqual(identifierKinds(text), [], text);
    }
});

test('every folder in a path is checked, and the name without its type', () => {
    assert.deepEqual(keys(checkName('heart.nii.gz')), []);
    assert.deepEqual(keys(checkName('1234567.dcm')), ['deidentify.text.id_number']);
    assert.deepEqual(keys(checkName('2024-03-01/IM0001.dcm')), ['deidentify.text.date']);
});

test('a DICOM file marked de-identified, with nothing left to remove, passes', async () => {
    const file = dicomFile([
        [[0x0008, 0x103e], 'LO', 'AX CHEST'], // a description: "clean descriptors" is accepted
        [[0x0010, 0x0040], 'CS', 'F'], // patient characteristics are kept
        [[0x0010, 0x1010], 'AS', '045Y'],
    ]);
    assert.deepEqual(await check(file, 'IM0001.dcm'), []);
});

test('a DICOM file not marked de-identified is refused, whatever its name or type', async () => {
    assert.deepEqual(keys(await check(dicomFile([], { marked: false }), 'IM0001')), ['deidentify.dicom.not_marked']);
});

test('fields the profile removes, dates, private fields and ages over 89 are refused', async () => {
    const findings = await check(dicomFile([
        [[0x0008, 0x0020], 'DA', '20240301'], // Study Date
        [[0x0009, 0x0010], 'LO', 'ACME 1.0'], // private creator
        [[0x0010, 0x0030], 'DA', '19500101'], // Patient's Birth Date
        [[0x0010, 0x1010], 'AS', '095Y'],
        [[0x0010, 0x1040], 'LO', '1 Main St'], // Patient's Address
    ]), 'IM0001.dcm');
    assert.deepEqual(tags(findings).sort(), [
        "deidentify.dicom.date:Patient's Birth Date",
        'deidentify.dicom.date:Study Date',
        "deidentify.dicom.field:Patient's Address",
    ]);
    assert.ok(keys(findings).includes('deidentify.dicom.private'));
    assert.ok(keys(findings).includes('deidentify.dicom.age'));
});

test('shifted dates are accepted when the file says so, but never a birth date', async () => {
    const findings = await check(dicomFile([
        [[0x0008, 0x0020], 'DA', '20240301'],
        [[0x0010, 0x0030], 'DA', '19500101'],
        [[0x0028, 0x0303], 'CS', 'MODIFIED'],
    ]), 'IM0001.dcm');
    assert.deepEqual(tags(findings), ["deidentify.dicom.date:Patient's Birth Date"]);
});

test('dates the profile allows a dummy value for are left to the marker', async () => {
    // Series Date is X/D: a de-identifier may put a dummy date there, which can't be told from a real one.
    assert.deepEqual(await check(dicomFile([[[0x0008, 0x0021], 'DA', '20240301']]), 'IM0001.dcm'), []);
});

test('fields inside sequences are checked too', async () => {
    const findings = await check(dicomFile([
        [[0x0008, 0x1140], 'SQ', [sequenceItem([[[0x0010, 0x1040], 'LO', '1 Main St']])]], // Referenced Image Sequence
    ]), 'IM0001.dcm');
    assert.deepEqual(tags(findings), ["deidentify.dicom.field:Patient's Address"]);
});

test('a file that claims to be DICOM but cannot be read is refused', async () => {
    assert.deepEqual(keys(await check(Buffer.from('not dicom at all'), 'IM0001.dcm')), ['deidentify.unreadable']);
});

test('an MRB passes when its scene keeps no patient details', async () => {
    const mrb = zipFile([{ name: 'Scene/Scene.mrml', data: mrmlScene() }, { name: 'Scene/Data/CT.nrrd', data: 'NRRD0004\ntype: short\n\n' }]);
    assert.deepEqual(await check(mrb, 'Scene.mrb'), []);
});

test("an MRB is refused for the patient's birth date or name in its scene, naming the file inside", async () => {
    const mrb = zipFile([{
        name: 'Scene/Scene.mrml',
        data: mrmlScene({ patientName: 'Doe^Jane', attributes: { 'DICOM.PatientBirthDate': '19500101' } }),
    }]);
    const findings = await check(mrb, 'Scene.mrb');
    assert.ok(keys(findings).includes('deidentify.scene.birth_date'));
    assert.ok(findings.some((f) => f.key === 'deidentify.text.person_name' && f.vars.field === 'deidentify.where.scene_patient'));
    assert.ok(findings.every((f) => f.file === 'Scene/Scene.mrml'));
});

test('only emails, SSN-shaped numbers and DICOM fields about the patient refuse a file; the rest hold it', async () => {
    const refused = (findings) => refusing(findings).map((f) => f.vars?.tag ?? f.key);
    assert.deepEqual(refused(checkName('jane.doe@example.org scan.nii')), ['deidentify.text.email']);
    assert.deepEqual(refused(checkName('123-45-6789.nrrd')), ['deidentify.text.ssn']);
    assert.deepEqual(refused(checkName('MRN 1234567 2024-03-01.nrrd')), [], 'record numbers and dates hold');
    assert.deepEqual(refused(await check(dicomFile([[[0x0010, 0x1040], 'LO', '1 Main St']]), 'IM1.dcm')), ["Patient's Address"]);
    assert.deepEqual(refused(await check(dicomFile([[[0x0008, 0x1030], 'LO', 'CT chest']], { marked: false }), 'IM1.dcm')), [],
        'a study description or an unmarked file holds');

    const scene = zipFile([{ name: 'Scene.mrml', data: mrmlScene({ attributes: { 'DICOM.StudyDate': '20240301', 'DICOM.PatientBirthDate': '19500101' } }) }]);
    assert.deepEqual(refused(await check(scene, 'Scene.mrb')), [], "a scene's dates hold: it can't say whether they were shifted");
});

test('a refusal lists what refused it first, then what would have held it', () => {
    const { error } = refusalBody('a.nrrd', [
        { key: 'deidentify.text.date', vars: { field: 'deidentify.where.file_name' } },
        { key: 'deidentify.text.email', vars: { field: 'deidentify.where.file_name' } },
    ]);
    assert.deepEqual(error.reasons.map((r) => r.key), ['deidentify.text.email', 'deidentify.text.date']);
});

test('a scene names its patient "Family, Given" only where a name is expected', async () => {
    const findings = await check(Buffer.from(mrmlScene({ patientName: 'Doe, Jane' })), 'Scene.mrml');
    assert.deepEqual([...new Set(keys(findings))], ['deidentify.text.person_name']);
});

test('in a zip, DICOM files are found without their type, and folder names are checked', async () => {
    const zip = zipFile([{ name: 'Doe^Jane/IM0001', data: dicomFile([], { marked: false }) }]);
    const findings = await check(zip, 'study.zip');
    assert.deepEqual(findings.map((f) => `${f.file} ${f.key}`).sort(), [
        'Doe^Jane/IM0001 deidentify.dicom.not_marked',
        'Doe^Jane/IM0001 deidentify.text.person_name',
    ]);
});

test("a scene's sequences (.seq.mrb inside the .mrb) are opened and checked as scene files", async () => {
    const sequence = zipFile([
        { name: 'Camera.seq.mrml', data: mrmlScene({ patientName: 'Doe^Jane' }) },
        { name: 'Table.csv', data: 'time,value\n0,1\n' },
    ]);
    const scene = zipFile([{ name: 'Scene/Data/Camera.seq.mrb', data: sequence }]);
    const findings = await check(scene, 'Scene.mrb');
    assert.deepEqual([...new Set(findings.map((f) => `${f.file} ${f.key}`))], [
        'Scene/Data/Camera.seq.mrb/Camera.seq.mrml deidentify.text.person_name',
    ]);
    assert.deepEqual(await check(zipFile([{ name: 'Camera.seq.mrb', data: zipFile([{ name: 'a.mrml', data: mrmlScene({}) }]) }]), 'Scene.mrb'), []);
});

test('an archive that breaks partway keeps what was found before it, so a refusing finding still refuses', async () => {
    const zip = zipFile([
        { name: 'a/IM1', data: dicomFile([[[0x0010, 0x1040], 'LO', '1 Main St']]) },
        { name: 'a/IM2', data: dicomFile([]) },
    ]);
    // Claim one more file than the archive has: reading its entries fails after the first two.
    zip.writeUInt16LE(zip.readUInt16LE(zip.length - 12) + 1, zip.length - 12);
    zip.writeUInt16LE(zip.readUInt16LE(zip.length - 14) + 1, zip.length - 14);
    const findings = await check(zip, 'study.zip');
    assert.ok(findings.some((f) => f.vars?.tag === "Patient's Address"), 'the address found first is kept');
    assert.ok(keys(findings).includes('deidentify.unreadable'));
    assert.equal(refusing(findings).length, 1);
});

test('archives nested deeper than one level hold the file, unopened', async () => {
    const deep = zipFile([{ name: 'a.zip', data: zipFile([{ name: 'b.zip', data: zipFile([]) }]) }]);
    const findings = await check(deep, 'outer.zip');
    assert.deepEqual(findings.map((f) => `${f.file} ${f.key}`), ['a.zip/b.zip deidentify.nested_archive']);
    assert.deepEqual(refusing(findings), [], 'a warning: the uploader confirms its contents');
});

test('NIfTI descriptions are checked, gzipped or not; ordinary converter notes pass', async () => {
    assert.deepEqual(await check(niftiFile('TE=30;Time=143212.500'), 'scan.nii'), []);
    assert.deepEqual(keys(await check(niftiFile('acquired 2024-03-01'), 'scan.nii')), ['deidentify.text.date']);
    assert.deepEqual(keys(await check(zlib.gzipSync(niftiFile('Doe^Jane')), 'scan.nii.gz')), ['deidentify.text.person_name']);
});

test('NRRD header lines are checked, comments and key/value pairs included', async () => {
    const nrrd = (lines) => Buffer.from(`NRRD0004\ntype: short\nsizes: 256 256 1024\n${lines}\n\n\u0001\u0002`, 'latin1');
    assert.deepEqual(await check(nrrd('Segment0_Name:=Liver'), 'seg.seg.nrrd'), []);
    assert.deepEqual(keys(await check(nrrd('# scanned 20240301'), 'seg.nrrd')), ['deidentify.text.date']);
});

test('photos are refused for when they were taken; a photo without details passes', async () => {
    assert.deepEqual(keys(await check(jpegWithExif([0x0132, '2024:03:01 10:00:00']), 'photo.jpg')), ['deidentify.photo.date']);
    assert.deepEqual(keys(await check(jpegWithExif([0x013b, 'J. Doe']), 'photo.jpg')), ['deidentify.photo.owner']);
    assert.deepEqual(await check(plainJpeg(), 'photo.jpg'), []);
});

const held = (findings) => findings.filter((f) => !refusing([f]).length).map((f) => (f.file ? `${f.file} ${f.key}` : f.key));

test('documents and text files hold the file, found by type or by contents', async () => {
    assert.deepEqual(held(await check(Buffer.from('%PDF-1.7'), 'scan')), ['deidentify.document'], 'a PDF without its type');
    assert.deepEqual(held(await check(zipFile([{ name: 'word/document.xml', data: '<w/>' }]), 'letter.docx')), ['deidentify.document'],
        'Office files are zips, but are documents');
    assert.deepEqual(held(await check(Buffer.from('a,b'), 'patients.csv')), ['deidentify.document']);
    assert.deepEqual(held(await check(zipFile([{ name: 'notes.txt', data: 'x' }]), 'files.zip')), ['notes.txt deidentify.document']);
});

test("a scene's own tables and text are scene data, but a document in it still holds the file", async () => {
    const mrb = zipFile([
        { name: 'Scene/Scene.mrml', data: mrmlScene() },
        { name: 'Scene/Data/Measurements.tsv', data: 'a\tb' },
        { name: 'Scene/Data/Notes.txt', data: 'x' },
        { name: 'Scene/Data/report.pdf', data: '%PDF-1.7' },
    ]);
    assert.deepEqual(held(await check(mrb, 'Scene.mrb')), ['Scene/Data/report.pdf deidentify.document']);
});

test('meshes are not checked', async () => {
    assert.deepEqual(await check(Buffer.from('solid heart\nendsolid'), 'heart.stl'), []);
});

test('DICOM images that may have text drawn in them hold the file, unless the file says otherwise', async () => {
    const dicomHeld = async (fields) => held(await check(dicomFile(fields), 'IM0001.dcm'));
    const MODALITY = [0x0008, 0x0060];
    const BURNED_IN = [0x0028, 0x0301];
    assert.deepEqual(await dicomHeld([[MODALITY, 'CS', 'US']]), ['deidentify.dicom.burned_in']);
    assert.deepEqual(await dicomHeld([[MODALITY, 'CS', 'CT'], [BURNED_IN, 'CS', 'YES']]), ['deidentify.dicom.burned_in']);
    assert.deepEqual(await dicomHeld([[MODALITY, 'CS', 'CT']]), []);
    assert.deepEqual(await dicomHeld([[MODALITY, 'CS', 'US'], [BURNED_IN, 'CS', 'NO']]), []);
    assert.deepEqual(await dicomHeld([[MODALITY, 'CS', 'US'],
        [[0x0012, 0x0064], 'SQ', [sequenceItem([[[0x0008, 0x0100], 'SH', '113101']])]]]), [], 'pixels cleaned by the de-identifier');
    assert.deepEqual(await dicomHeld([[[0x0008, 0x0016], 'UI', '1.2.840.10008.5.1.4.1.1.7']]), ['deidentify.dicom.burned_in'],
        'secondary capture');
    assert.deepEqual(await dicomHeld([[[0x0008, 0x0016], 'UI', '1.2.840.10008.5.1.4.1.1.104.1']]), ['deidentify.document'],
        'a PDF wrapped in DICOM');
});

test('a refusal lists each reason once, with the first file and how many others, and a count past ten', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ key: 'deidentify.dicom.field', vars: { tag: `Field ${i}` } }));
    const body = refusalBody('study.zip', [
        { key: 'deidentify.dicom.not_marked', file: 'a/IM1' },
        { key: 'deidentify.dicom.not_marked', file: 'a/IM2' },
        { key: 'deidentify.text.date', vars: { field: 'deidentify.where.file_name' }, file: 'a/IM3' },
        ...many,
    ]);
    const { error } = body;
    assert.equal(error.code, 'NOT_DEIDENTIFIED');
    assert.equal(error.key, 'deidentify.refused');
    assert.deepEqual(error.vars, { name: 'study.zip' });
    assert.deepEqual(error.reasons[0], {
        key: 'deidentify.dicom.not_marked', vars: null, file: 'a/IM1', otherFiles: 1,
        message: 'It isn’t marked as de-identified (Patient Identity Removed isn’t YES).',
    });
    assert.equal(error.reasons[1].message, 'The name has a date.');
    assert.equal(error.reasons.length, 10);
    assert.equal(error.moreReasons, 4);
});

test('photo details are only read from local files or bytes, never fetched from a URL', async () => {
    const fetched = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => { fetched.push(url); throw new Error('no network in tests'); };
    try {
        assert.deepEqual(keys(await checkPhoto('http://example.invalid/photo.jpg')), ['deidentify.unreadable']);
        assert.deepEqual(fetched, []);
    } finally {
        globalThis.fetch = realFetch;
    }
});
