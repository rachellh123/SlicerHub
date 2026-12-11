/**
 * Uploads held until their uploader confirms they're de-identified (only warnings were found).
 * A held upload is on disk but has no attachment record, so nobody can see or open it. It's
 * deleted if not confirmed within HOLD_MINUTES, discarded, or confirmed into an attachment.
 *
 * The hold is kept in the upload's own TUS metadata (`deidentifyHold`: JSON of { warnings, until }),
 * so it outlives a restart: recover() finds holds again at startup.
 */

export const HOLD_MINUTES = 15;

/** @param {import('@tus/file-store').FileStore} datastore */
export function createHolds(datastore, { holdMs = HOLD_MINUTES * 60 * 1000, now = () => Date.now() } = {}) {
    const timers = new Map(); // uploadId -> timeout deleting it when the hold runs out
    const claimed = new Map(); // uploadId being confirmed right now -> when its hold runs out

    const readHold = (info) => {
        try {
            const hold = JSON.parse(info?.metadata?.deidentifyHold || 'null');
            return hold && Array.isArray(hold.warnings) && Number.isFinite(hold.until) ? hold : null;
        } catch {
            return null;
        }
    };

    async function writeHold(id, hold) {
        const info = await datastore.configstore.get(id);
        if (!info) return false;
        const metadata = { ...(info.metadata ?? {}) };
        if (hold) metadata.deidentifyHold = JSON.stringify(hold);
        else delete metadata.deidentifyHold;
        await datastore.configstore.set(id, { ...info, metadata });
        return true;
    }

    /** Delete the upload if it's still held (not confirmed meanwhile). */
    async function expire(id) {
        timers.delete(id);
        if (claimed.has(id)) return;
        if (readHold(await datastore.configstore.get(id))) {
            await datastore.remove(id).catch((err) => console.warn('[TUS] could not delete an expired hold', { uploadId: id, error: err?.message }));
        }
    }

    function schedule(id, until) {
        clearTimeout(timers.get(id));
        const timer = setTimeout(() => { expire(id); }, Math.max(0, until - now()));
        timer.unref?.();
        timers.set(id, timer);
    }

    return {
        /** Hold a finished upload, with the keys of the warnings found. */
        async hold(id, warningKeys) {
            const until = now() + holdMs;
            await writeHold(id, { warnings: [...new Set(warningKeys)], until });
            schedule(id, until);
        },

        /**
         * Take a held upload for confirming: its warning keys, or null when it isn't held (expired,
         * discarded, already confirmed, or being confirmed). Until release(), nothing else can take it.
         */
        async claim(id) {
            if (claimed.has(id)) return null;
            const hold = readHold(await datastore.configstore.get(id));
            if (!hold || hold.until <= now()) return null;
            claimed.set(id, hold.until);
            return hold.warnings;
        },

        /** After claim(): `confirmed` ends the hold; otherwise it's held again, until it runs out. */
        async release(id, { confirmed }) {
            const until = claimed.get(id);
            try {
                if (confirmed) {
                    clearTimeout(timers.get(id));
                    timers.delete(id);
                    await writeHold(id, null);
                }
            } finally {
                claimed.delete(id);
                // Its timer may have fired while it was claimed, and skipped it.
                if (!confirmed && until !== undefined) schedule(id, until);
            }
        },

        /** Delete a held upload now. False when it isn't held (a confirmed file is never deleted here). */
        async discard(id) {
            if (claimed.has(id) || !readHold(await datastore.configstore.get(id))) return false;
            clearTimeout(timers.get(id));
            timers.delete(id);
            await datastore.remove(id);
            return true;
        },

        /** At startup: put timers back on holds from before a restart (expired ones go at once). */
        async recover() {
            const store = datastore.configstore;
            const ids = store?.list ? await store.list().catch(() => []) : [];
            for (const id of ids) {
                const hold = readHold(await datastore.configstore.get(id));
                if (hold) schedule(id, hold.until);
            }
        },
    };
}
