# De-identification checks on upload

SlicerHub holds **de-identified data only** (US sites, HIPAA Safe Harbor). Every file uploaded to a case is checked on the server before it's recorded. Each finding is either:

- **Holding** (almost everything): something that might identify a patient, but may be fine, and only a person can tell (a date that was already shifted, a de-identifier that doesn't mark its output, a document). The file is **held** until its uploader confirms it's de-identified, and the confirmation is recorded with it ([Confirming a held file](#confirming-a-held-file)).
- **Refusing** (a short list): an identifier no de-identified file has a reason to carry. The file is **refused and never stored**: an email address or an SSN-shaped number (`123-45-6789`) in a name or header, or one of the DICOM fields about the patient or their family listed in `ALWAYS_REMOVED_DICOM` (`deidentify/index.js`): address, telephone and telecom details, other names and IDs, birth and mother's birth names, medical record locator, insurance plan ID, admission ID, responsible person.

Both are shown in a dialog. Files refused in a multi-file upload are listed together in one dialog at the end, and the upload row keeps a "See why" link to it; the other files carry on.

Uploads that are started but never finished are deleted: by the browser when cancelled or failed, otherwise once nothing has arrived for an hour ([Unfinished uploads](#unfinished-uploads)).

Code: `backend/src/deidentify/`, called from `backend/src/routes/caseTus.js`. Tests: `tests/unit/backend/deidentify.test.mjs`, `deidentifyHolds.test.mjs`, `caseTusRoute.test.mjs`.

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Refuse or hold | Hold, except the short refusing list above (decided 2026-12-11) | Refusing everything blocked correctly de-identified research data (shifted dates, unmarked DICOM, vendor fields, phone photos). Holding puts the decision with the person who knows the file, as toolkit approvals do, and records it. The refusing list is kept short so the dialog stays meaningful: it only appears when something very likely is wrong. |
| What happens to a file with a refusing finding | Refused and deleted. No override, no record. All its findings are listed, refusing ones first, so one round of fixes covers everything. | Identifying data never rests on the server. People clean the file and upload it again. |
| What happens to a file with no refusing finding | Held, hidden, for 15 minutes; added if its uploader confirms it's de-identified, deleted if they decline, close the dialog, or wait | Holding keeps the file invisible until someone vouches for it. |
| Several held files in one upload | The uploader can give the same answer for the other held files in that upload | Avoids one dialog per file for, say, 40 files with dates in their names. Each file still gets its own recorded confirmation. |
| Who confirms a held file | The uploader | They know the file. Nobody waits on an admin. |
| How long a held file waits | 15 minutes, then it's deleted | Long enough to read the dialog; a possibly identifying file doesn't linger. `HOLD_MINUTES` in `deidentify/holds.js`. |
| Where a confirmation is recorded | On the attachment (`deidentify_confirmation`: who, when, which findings by key, in its `warnings` field) | It lasts as long as the file, unlike the auth audit log (30 days). The file list shows "De-identification confirmed by the uploader". |
| Scene dates (study and series dates in a scene's DICOM details) | Hold | A scene made from DICOM keeps these dates but, unlike DICOM, doesn't say whether they were shifted, so the scene would be refused even when its DICOM passed. |
| Names outside DICOM | Only `Family^Given` (holds), for now | General name detection (such as `Smith_John`) needs name lists and would hold many ordinary names; revisit. |
| Documents and text files (PDF, Word, Excel, PowerPoint, OpenDocument, RTF, CSV/TSV, TXT, and PDFs wrapped in DICOM) | Hold | Referral letters, reports and patient lists are the likeliest accidental upload, and can't be checked by machine. One click makes someone look. Found by type and, for PDF and old Office files, by contents, so renaming doesn't skip it. Inside an MRB, `.csv`/`.tsv`/`.txt` are the scene's tables and text nodes, not documents, and don't hold the file (it would prompt on every scene save). |
| Text drawn into DICOM images | Hold, when Burned In Annotation (0028,0301) is YES, or when it's absent and the image is ultrasound, a secondary capture, or another kind that often has it (IVUS, OT, XC, ES, GM, DOC) | Ultrasound and screen captures often carry the patient's name in the pixels, which a header check can't see. Not held when the file says Burned In Annotation is NO, or that the de-identifier cleaned the pixels (Clean Pixel Data option, code 113101). Reading the pixels (text recognition) is a later step. |
| Unfinished uploads | Deleted by the browser when cancelled or failed; otherwise once nothing has arrived for an hour | Their contents were never checked, and nothing points to them. The upload client can't resume after a reload, so an idle upload can't be finished; an hour leaves time to sign in again mid-upload. `ABANDONED_AFTER_MINUTES` in `services/abandonedUploads.js`. |
| DICOM option: patient characteristics (sex, age, size, weight) | Accepted | Not Safe Harbor identifiers, and modelling often needs them. Ages over 89 still hold the file. |
| DICOM option: clean descriptors, structured content, graphics | Accepted | Descriptions such as Series Description are needed to work with the images. "Cleaned" can't be confirmed by machine, so the tool that cleaned them is trusted. |
| DICOM option: shifted dates | Accepted when the file says its dates were shifted (Longitudinal Temporal Information Modified (0028,0303) = `MODIFIED`) | Research sets such as TCIA's shift dates and keep the intervals between scans. This is Expert Determination, not Safe Harbor. A patient's birth date still holds the file even when dates are shifted. |
| DICOM options not accepted | Full dates, original UIDs, device identity, institution identity, private fields | Safe Harbor identifiers (dates, device serial numbers, locations smaller than a state), or contents that can't be known. |
| Fields the standard fills with a dummy value or a new UID | Trusted, if the file is marked de-identified | A dummy value can't be told apart from a real one by machine. |

To change an accepted option, edit `ACCEPTED_OPTIONS` or `SHIFTED_DATES_OPTION` in `deidentify/dicom.js`.

## What is checked

Every finding below holds the file, except the refusing list at the top of this page.

| What | Found when |
|---|---|
| The file's name (each folder too, inside archives) | It has a date, a record/ID/phone number, an SSN-shaped number, a DICOM UID, an email address, or a `Family^Given` name (see [Names](#names)). Checked when the upload starts, before any bytes are sent: a refusing name stops it there. |
| DICOM (by `DICM` in the file, or `.dcm`) | It isn't marked de-identified (Patient Identity Removed (0012,0062) isn't `YES`); a field the standard says to remove isn't empty; a date the standard says to empty isn't empty; it has private (vendor) fields; Patient's Age is over 89; or it can't be read. Fields inside sequences are checked too. Also: the images may have text drawn into them; it's a PDF or CDA document wrapped in DICOM. |
| Slicer scenes (`.mrml`, and inside `.mrb`) | The patient's birth date or comments are kept; the patient name or ID looks like a name, date or record number; a node's name has a date, a number, an email or a name. Also: a date in the scene's other DICOM details (study or series date). |
| NIfTI (`.nii`, `.nii.gz`, `.hdr`) | The description, `aux_file` or a header extension has a date, number, email or name; or the header has a copy of the DICOM header in it. |
| NRRD (`.nrrd`, `.nhdr`, `.seg.nrrd`) | Any header line (fields, `key:=value` pairs, comments) has a date, number, email or name. |
| Photos (JPEG, PNG, TIFF, WebP, HEIC, AVIF) | The EXIF details have a location, the date it was taken, a device serial number or an owner's name. |
| Documents and text files | Always (see Decisions). |
| Zip archives (`.zip`, `.mrb`) | Any file inside fails, by name or by contents. An archive inside the archive is opened and checked the same way, in memory: Slicer saves each sequence as a `.seq.mrb` inside the scene. An archive nested deeper than that, or larger than 64 MB, isn't opened: it holds the file, so the uploader confirms what's in it. Archives being opened share a memory budget across uploads (256 MB); an upload waits for it rather than exhausting the server's memory. |

The DICOM field list is Table E.1-1 of DICOM PS3.15 Annex E (the Basic Application Level Confidentiality Profile), stored in `deidentify/dicomProfile.json`. Don't edit it by hand: `node scripts/generate-dicom-profile.mjs` regenerates it from the machine-readable copy of the standard at [innolitics/dicom-standard](https://github.com/innolitics/dicom-standard), pinned to a commit. Move the pin to pick up a newer release of the standard, and review the diff.

### Names

There's no general name detection. Two narrow checks:

- **`Family^Given`**, DICOM's way of writing a person's name: two runs of two or more letters joined by `^`. Checked everywhere text is checked. It finds names copied out of DICOM (a folder named after the patient, a scene item, a NRRD key). `^` is almost never in ordinary text, so it rarely misfires.
- **`Family, Given`** (text starting with a word, a comma, then another word): checked only on a scene's patient item name and its `DICOM.PatientName`, where Slicer shows the patient's name. Elsewhere it would refuse ordinary text such as "Liver, Right lobe".

In DICOM files, names aren't matched by pattern. Fields the standard removes (physicians' and operators' names, other patient names) must be empty, and Patient's Name may hold the de-identifier's code, so it's trusted to the de-identified marker.

Not caught: names written any other way, such as `Smith_John_CT.nii`, `John Smith`, or a name in a NIfTI description. Catching them would need a list of first names and surnames, or a language model (Presidio), and both mistake ordinary words for names. Even holding the file on such matches would stop too many ordinary files, so that's left for later.

### Text patterns

`deidentify/patterns.js`. Numbers inside longer numbers or decimals are ignored (`0.20240301` isn't a date).

| Kind | Matches | Doesn't match |
|---|---|---|
| Date | `20240301`, DICOM date-times, `2024-03-01`, `01/03/2024`, `3-1-2024`, `1 Mar 2024`, `Mar 1, 2024` | A year on its own (`CT_2024`) |
| Record/ID/phone number | 7+ digits not starting with 0, `123-45-6789`, `555-123-4567`, `(555) 123-4567` | Zero-padded counters (`IM0000123`), numbers separated only by spaces (`256 256 1024`) |
| DICOM UID | Five or more dotted number parts starting `1.` or `2.` | Version numbers with fewer parts |
| Email | `name@host.tld` | |

## Libraries

All MIT-licensed, all running only in the backend.

| Package | Used for | Notes |
|---|---|---|
| [dicom-parser](https://github.com/cornerstonejs/dicomParser) | Reading DICOM headers | From the Cornerstone project (used by OHIF). Reads every field without needing a DICOM dictionary, handles all transfer syntaxes the checks need, and can stop at the pixel data so large files aren't read whole. No dependencies. |
| [exifr](https://github.com/MikeKovarik/exifr) | Reading photo details (EXIF) | Reads JPEG, PNG, TIFF, WebP, HEIC and AVIF, from a path or bytes, reading only as far as it needs. No dependencies. Last released in 2022 by one maintainer: stable, but replace it if a format stops working. |
| [yauzl](https://github.com/thejoshwolfe/yauzl) | Opening zip archives and MRBs | Reads the archive's index, then one file at a time, so a large MRB is never held in memory and a zip bomb isn't unpacked. One small dependency, `pend`. |

## Confirming a held file

1. The upload finishes and the checks find nothing refusing. The server keeps the file (no attachment record, so nobody can see or open it), notes the hold in the upload's TUS metadata, and answers the last upload request with `422` and code `NEEDS_CONFIRMATION`, listing the findings.
2. The browser shows the uploader a dialog with the findings. **Add file** needs "I've checked: nothing in this file identifies a patient" ticked. In a multi-file upload, a second box gives the same answer for the other files in it that are held; each is still confirmed (and recorded) on its own.
3. **Add file**: `POST /api/cases/:caseId/files/tus/:uploadId/confirmation` creates the attachment, with `deidentify_confirmation: { by, at, warnings }`. **Don't add** (or closing the dialog): `DELETE` on the same path deletes the file.
4. Unanswered, the file is deleted when the hold runs out. A restart doesn't lose holds: they're found again at startup and their deletion rescheduled.

Only the person who uploaded the file can confirm or discard it, on the case it was uploaded to. A file can be confirmed once; a confirmed file is never deleted through this route. Saving a scene from SlicerWeb asks the same way.

The server log records holds and confirmations with the case, upload id and finding keys, never the file's name.

## Unfinished uploads

A TUS upload that's started but not finished (a closed tab, a cancelled or failed upload) leaves part of the file in `backend/caseFiles/`. Its contents are never checked (checks run when an upload finishes) and no attachment points to it.

- **Cancelled or failed:** the browser deletes it at once (a TUS `DELETE`, `dev/services/tusUpload.js`). Not after a refusal (the server already deleted it) or a hold (answered through the confirmation route). The server won't delete a finished upload, so a reply lost after the last chunk can't remove a real file.
- **Anything else** (a closed tab, a lost connection): the backend deletes it once nothing has been written to it for an hour, checking at startup and every 10 minutes (`services/abandonedUploads.js`, scheduled in `routes/caseTus.js`). "Written to" is the data file's modification time.

Don't use `FileStore.deleteExpired()` (or the TUS server's `cleanUpExpiredUploads()`) instead: it compares an upload's size with the offset saved in its `.json` info, which `@tus/file-store` writes once as 0 and never updates, so it would delete every finished file, case files included. The sweep here uses the data file's size on disk.

## Limits

- Files already in cases aren't checked again.
- Not checked: tar/7z/rar archives, gzip files other than NIfTI, meshes (STL/OBJ/PLY/VTK), the pixels themselves (burned-in text is only guessed from the header; faces), images other than DICOM and photos with details (a screenshot saved as PNG), photo XMP/IPTC data.
- DICOM files over 64 MB are read up to their pixel data, so fields after it aren't checked. Photo details inside archives are read from the first 2 MB.
- Phone photos almost always carry the date they were taken, so they're refused until the browser removes EXIF before upload.
- A file from a de-identifier that doesn't set Patient Identity Removed is refused, whatever else it did.
- The contents are checked while the last upload request waits, so a large archive makes the end of its upload slow.

Planned next (local notes, `notes/deidentification.md`): cleaning files in the browser before upload, so identifiers never leave the person's computer; a pixel and face check; warnings on free text such as case titles and comments.
