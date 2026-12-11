/**
 * Small synthetic files for the de-identification checks, built byte by byte so no real patient
 * data (or test file collection) is needed: DICOM, zip, NIfTI, JPEG with EXIF.
 */

import zlib from 'node:zlib';

const LONG_LENGTH_VRS = new Set(['OB', 'OW', 'OF', 'SQ', 'UT', 'UN']);

function evenPad(value, vr) {
    const bytes = typeof value === 'string' ? Buffer.from(value, 'latin1') : value;
    if (bytes.length % 2 === 0) return bytes;
    return Buffer.concat([bytes, Buffer.from([vr === 'UI' || vr === 'OB' ? 0 : 0x20])]);
}

/** One explicit-VR little-endian element. `value`: text, bytes, or (for SQ) a list of item element lists. */
function element([group, elem], vr, value) {
    let data;
    if (vr === 'SQ') {
        data = Buffer.concat(value.map((itemElements) => {
            const body = Buffer.concat(itemElements);
            const head = Buffer.alloc(8);
            head.writeUInt16LE(0xfffe, 0);
            head.writeUInt16LE(0xe000, 2);
            head.writeUInt32LE(body.length, 4);
            return Buffer.concat([head, body]);
        }));
    } else {
        data = evenPad(value, vr);
    }
    const long = LONG_LENGTH_VRS.has(vr);
    const head = Buffer.alloc(long ? 12 : 8);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(elem, 2);
    head.write(vr, 4, 'latin1');
    if (long) head.writeUInt32LE(data.length, 8);
    else head.writeUInt16LE(data.length, 6);
    return Buffer.concat([head, data]);
}

/**
 * A DICOM Part 10 file. `fields`: [[group, element], vr, value], added to the defaults (a CT image
 * with a subject code for a name), replacing any with the same tag. Marked de-identified unless
 * `marked` is false.
 */
export function dicomFile(fields = [], { marked = true } = {}) {
    const byTag = new Map([
        [[0x0008, 0x0016], 'UI', '1.2.840.10008.5.1.4.1.1.2'],
        [[0x0010, 0x0010], 'PN', 'SUBJ-001'],
        [[0x0010, 0x0020], 'LO', 'SUBJ-001'],
        ...(marked ? [[[0x0012, 0x0062], 'CS', 'YES']] : []),
        [[0x0020, 0x000d], 'UI', '2.25.1234567890123456789'],
        ...fields,
    ].map((field) => [field[0].join(','), field]));
    const all = [...byTag.values()].sort(([a], [b]) => (a[0] - b[0]) || (a[1] - b[1]));
    const meta = element([0x0002, 0x0010], 'UI', '1.2.840.10008.1.2.1');
    return Buffer.concat([
        Buffer.alloc(128), Buffer.from('DICM'),
        meta,
        ...all.map(([tag, vr, value]) => element(tag, vr, value)),
        element([0x7fe0, 0x0010], 'OW', Buffer.alloc(16)),
    ]);
}

export const sequenceItem = (fields) => fields.map(([tag, vr, value]) => element(tag, vr, value));

/** A zip archive with stored (uncompressed) entries: [{ name, data }]. */
export function zipFile(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBytes = Buffer.from(name);
        const body = Buffer.from(data);
        const crc = zlib.crc32(body);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(body.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(body.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, nameBytes, body);
        centrals.push(central, nameBytes);
        offset += local.length + nameBytes.length + body.length;
    }
    const centralDir = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralDir.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralDir, end]);
}

/** A NIfTI-1 single file (.nii) with the given description, and an empty extension flag. */
export function niftiFile(descrip = '') {
    const header = Buffer.alloc(352 + 16);
    header.writeInt32LE(348, 0);
    header.write(descrip, 148, 80, 'latin1');
    header.writeFloatLE(352, 108); // vox_offset
    header.write('n+1\0', 344, 'latin1');
    return header;
}

/** A Slicer scene with one patient item carrying the given DICOM attributes. */
export function mrmlScene({ patientName = 'SUBJ-001', attributes = {} } = {}) {
    const attrs = Object.entries({ 'DICOM.PatientName': patientName, 'DICOM.PatientSex': 'F', ...attributes })
        .map(([name, value]) => `${name}^${value}|`).join('');
    return `<MRML version="Slicer4.4.0">
 <SubjectHierarchy id="vtkMRMLSubjectHierarchyNode1" name="SubjectHierarchy">
  <SubjectHierarchyItem id="3" name="${patientName}" parent="1" type="" expanded="true" uids="DICOM^2.25.99887766554433221100|" attributes="${attrs}">
   <SubjectHierarchyItem id="4" dataNode="vtkMRMLScalarVolumeNode1" parent="3" type="Volumes" expanded="true"></SubjectHierarchyItem>
  </SubjectHierarchyItem>
 </SubjectHierarchy>
 <Volume id="vtkMRMLScalarVolumeNode1" name="3: CT Chest"></Volume>
</MRML>
`;
}

/** A JPEG whose EXIF (IFD0) holds one ASCII field: [tag number, text], e.g. [0x0132, '2024:03:01 10:00:00']. */
export function jpegWithExif(field) {
    const tiff = Buffer.alloc(8 + 2 + 12 + 4 + 32);
    tiff.write('II*\0', 0, 'latin1');
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8); // one entry
    const text = Buffer.from(`${field[1]}\0`, 'latin1');
    tiff.writeUInt16LE(field[0], 10);
    tiff.writeUInt16LE(2, 12); // ASCII
    tiff.writeUInt32LE(text.length, 14);
    tiff.writeUInt32LE(26, 18); // value offset
    tiff.writeUInt32LE(0, 22); // no next IFD
    text.copy(tiff, 26);
    const app1Body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const app1 = Buffer.alloc(4);
    app1.writeUInt16BE(0xffe1, 0);
    app1.writeUInt16BE(app1Body.length + 2, 2);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, app1Body, Buffer.from([0xff, 0xd9])]);
}

export const plainJpeg = () => Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9]);
