/**
 * Patterns for identifiers in short free text: file names, and text fields in file headers.
 * Each finds a kind of HIPAA Safe Harbor identifier: a full date (a year alone is allowed), a
 * record-like number, an SSN-shaped number, a DICOM UID, an email address, a DICOM-style person
 * name ("Family^Given"). They lean towards finding too much: most only hold the file for its
 * uploader to confirm (an email or SSN refuses it: index.js `refusing`), and it can be renamed.
 */

// A number's edges: not inside a longer number or a decimal ("0.20240301" is not a date).
const START = String.raw`(?<!\d|\d\.)`;
const END = String.raw`(?!\d|\.\d)`;
const YEAR = '(?:19|20)\\d\\d';
const MONTH = '(?:0?[1-9]|1[0-2])';
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const MONTH_NAME = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const SEP = '([-_./ ])';

const DATE_PATTERNS = [
    // 20240301, and DICOM date-times (20240301143212.5)
    new RegExp(`${START}${YEAR}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])(?:\\d{2,6}(?:\\.\\d+)?)?${END}`),
    // 2024-03-01, 2024_3_1 (the same separator both times)
    new RegExp(`${START}${YEAR}${SEP}${MONTH}\\1${DAY}${END}`),
    // 01/03/2024, 3-1-2024 (day or month first)
    new RegExp(`${START}${DAY}${SEP}${MONTH}\\1${YEAR}${END}|${START}${MONTH}${SEP}${DAY}\\2${YEAR}${END}`),
    // 1 Mar 2024, 01-March-2024, 01Mar2024
    new RegExp(`${START}${DAY}[-_ ]?${MONTH_NAME}[-_ ,]*${YEAR}${END}`, 'i'),
    // Mar 1, 2024
    new RegExp(`\\b${MONTH_NAME}[-_ ]?${DAY}(?:st|nd|rd|th)?[-_ ,]+${YEAR}${END}`, 'i'),
];

const ALL_DATES = DATE_PATTERNS.map((re) => new RegExp(re.source, `${re.flags}g`));
const withoutDates = (text) => ALL_DATES.reduce((rest, re) => rest.replace(re, ' '), text);

// Medical record, account and phone numbers: seven or more digits not starting with 0
// ("IM0000123" is a counter), or written as a phone number. (Not phone numbers with spaces
// alone: "sizes: 256 256 1024" is an image size.)
const NUMBER_PATTERNS = [
    new RegExp(`${START}[1-9]\\d{6,}${END}`),
    new RegExp(`${START}(?:\\(\\d{3}\\) ?|\\d{3}[-.])\\d{3}[-.]\\d{4}${END}`),
];
const SSN_PATTERN = new RegExp(`${START}\\d{3}-\\d{2}-\\d{4}${END}`);

const KINDS = {
    date: (text) => DATE_PATTERNS.some((re) => re.test(text)),
    // A date isn't counted again as a number.
    id_number: (text) => NUMBER_PATTERNS.some((re) => re.test(withoutDates(text))),
    // Written as a US Social Security number (refused outright: index.js).
    ssn: (text) => SSN_PATTERN.test(withoutDates(text)),
    // DICOM UIDs: digits in five or more dotted parts, starting 1. or 2.
    uid: (text) => new RegExp(`${START}[12](?:\\.\\d+){4,}${END}`).test(text),
    // Ends in a letters-only domain (.org, .ca), so "seg@0.5mm" and "T1@3.0T" aren't emails.
    email: (text) => /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}(?![A-Za-z])/.test(text),
    // DICOM person names separate family and given names with ^.
    person_name: (text) => /\p{L}{2,}\^\p{L}{2,}/u.test(text),
};

/** The kinds of identifier `text` seems to contain, as keys of KINDS ('date', 'uid', ...). */
export function identifierKinds(text) {
    const value = String(text ?? '');
    if (!value.trim()) return [];
    return Object.keys(KINDS).filter((kind) => KINDS[kind](value));
}

/**
 * A file's name without its type, so "1234567.dcm" is checked as "1234567". Removes at most two
 * extensions of up to five letters ("scan.nii.gz", "a.seg.nrrd").
 */
export function baseName(filename) {
    return String(filename ?? '').replace(/(?:\.[a-z][a-z0-9]{0,4}){1,2}$/i, '');
}
