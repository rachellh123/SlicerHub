import { LitElement, html, css } from 'lit-element';
import { t } from '../i18n/index.js';
import { buttonStyles } from '../styles/buttons.js';
import './app-dialog.js';
import './deidentify-reasons.js';

/**
 * What the de-identification check found in uploads (backend deidentify/), front and centre.
 *
 * ask({ message, reasons, others }): a held file. Adding it needs the "I've checked" box ticked
 * (the confirmation is recorded with the file). With `others` (more files in the same upload), the
 * answer can be given for those too. Resolves { added, forOthers }; closing it is "don't add".
 *
 * showRefused([{ message, reasons }]): files that weren't added, all in one dialog. Resolves when
 * it's closed.
 *
 * Requests are queued and shown one at a time: a refusal arriving while a held file waits for its
 * answer is shown after it, never answering it.
 */
export class DeidentifyDialog extends LitElement {
    static get properties() {
        return { request: { state: true }, checked: { state: true }, forOthers: { state: true } };
    }

    static get styles() {
        return [buttonStyles, css`
            deidentify-reasons { margin: 0.5rem 0 1rem; }
            .check { display: flex; gap: 0.5rem; align-items: flex-start; margin-top: 0.5rem; }
            .note { margin: 0.5rem 0 0; font-size: 0.85rem; color: var(--color-text-secondary); }
            .refused-file { margin: 0 0 0.25rem; font-weight: 600; overflow-wrap: anywhere; }
            .refused-file:not(:first-child) { margin-top: 1rem; }
        `];
    }

    constructor() {
        super();
        this.request = null;
        this.checked = false;
        this.forOthers = false;
        this._queue = []; // { request, resolve }, shown one at a time, in order
        this._current = null;
        this._answer = false;
    }

    get _dialog() {
        return this.renderRoot?.querySelector('app-dialog');
    }

    /** Show `request` once those before it are answered: one never answers another. */
    _open(request) {
        return new Promise((resolve) => {
            this._queue.push({ request, resolve });
            if (!this._current) this._showNext();
        });
    }

    async _showNext() {
        this._current = this._queue.shift() ?? null;
        if (!this._current) return;
        this.request = this._current.request;
        this.checked = false;
        this.forOthers = false;
        this._answer = false;
        await this.updateComplete;
        this._dialog?.openDialog();
        this.renderRoot.querySelector('input[type="checkbox"], .primary-button')?.focus();
    }

    ask({ message, reasons = [], others = 0 }) {
        return this._open({ kind: 'held', message, reasons, others });
    }

    showRefused(files) {
        return this._open({ kind: 'refused', files });
    }

    /** Close with an answer: a held file is added only when `added`. */
    _close(added = false) {
        this._answer = added;
        this._dialog?.closeDialog();
    }

    /** The dialog closed (a button, ×, Escape): settle the request shown, then show the next. */
    _closed() {
        const current = this._current;
        if (!current) return;
        current.resolve(current.request.kind === 'held' ? { added: this._answer, forOthers: this.forOthers } : undefined);
        this._showNext();
    }

    _renderHeld({ message, reasons, others }) {
        return html`
            <app-dialog .title=${t('uploads.deidentifyConfirm.title')} .message=${message}
                .lightDismiss=${false} @dialog-closed=${() => this._closed()}>
                <deidentify-reasons .reasons=${reasons}></deidentify-reasons>
                <label class="check">
                    <input type="checkbox" .checked=${this.checked} @change=${(e) => { this.checked = e.target.checked; }} />
                    <span>${t('uploads.deidentifyConfirm.check')}</span>
                </label>
                ${others ? html`
                    <label class="check">
                        <input type="checkbox" .checked=${this.forOthers} @change=${(e) => { this.forOthers = e.target.checked; }} />
                        <span>${others === 1
                            ? t('uploads.deidentifyConfirm.forOthersOne')
                            : t('uploads.deidentifyConfirm.forOthers', { count: others })}</span>
                    </label>
                ` : ''}
                <p class="note">${t('uploads.deidentifyConfirm.recorded')}</p>
                <button slot="actions" class="secondary-button" type="button" @click=${() => this._close(false)}>
                    ${t('uploads.deidentifyConfirm.dontAdd')}
                </button>
                <button slot="actions" class="primary-button" type="button" ?disabled=${!this.checked}
                    @click=${() => this._close(true)}>
                    ${t('uploads.deidentifyConfirm.add')}
                </button>
            </app-dialog>
        `;
    }

    _renderRefused({ files }) {
        const title = files.length === 1
            ? t('uploads.deidentifyRefused.titleOne')
            : t('uploads.deidentifyRefused.titleMany', { count: files.length });
        return html`
            <app-dialog .title=${title} @dialog-closed=${() => this._closed()}>
                ${files.map(({ message, reasons }) => html`
                    <p class="refused-file">${message}</p>
                    <deidentify-reasons .reasons=${reasons}></deidentify-reasons>
                `)}
                <p class="note">${t(files.length === 1 ? 'uploads.refusedHint' : 'uploads.refusedHintMany')}</p>
                <button slot="actions" class="primary-button" type="button" @click=${() => this._close()}>
                    ${t('uploads.deidentifyRefused.ok')}
                </button>
            </app-dialog>
        `;
    }

    render() {
        if (!this.request) return html`<app-dialog></app-dialog>`;
        return this.request.kind === 'held' ? this._renderHeld(this.request) : this._renderRefused(this.request);
    }
}

customElements.define('deidentify-dialog', DeidentifyDialog);
