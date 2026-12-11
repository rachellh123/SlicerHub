import { LitElement, html, css } from 'lit-element';
import { t } from '../i18n/index.js';
import { buttonStyles } from '../styles/buttons.js';
import './app-dialog.js';

/**
 * Asks the uploader to confirm a held file is de-identified (the server found details that might
 * identify a patient, but can't tell). ask({ message, reasons }) resolves true to add the file, or
 * false (Don't add, ×, Escape). Adding needs the "I've checked" box ticked: the confirmation is
 * recorded with the file.
 */
export class DeidentifyConfirmDialog extends LitElement {
    static get properties() {
        return { request: { state: true }, checked: { state: true } };
    }

    static get styles() {
        return [buttonStyles, css`
            .reasons { margin: 0.5rem 0 1rem; padding-left: 1.25rem; overflow-wrap: anywhere; }
            .check { display: flex; gap: 0.5rem; align-items: flex-start; }
            .recorded { margin: 0.5rem 0 0; font-size: 0.85rem; color: var(--color-text-secondary); }
        `];
    }

    constructor() {
        super();
        this.request = { message: '', reasons: [] };
        this.checked = false;
        this._resolve = null;
    }

    get _dialog() {
        return this.renderRoot?.querySelector('app-dialog');
    }

    async ask({ message, reasons = [] }) {
        this._finish(false); // an earlier ask() still waiting counts as declined
        this.request = { message, reasons };
        this.checked = false;
        await this.updateComplete;
        this._dialog?.openDialog();
        this.renderRoot.querySelector('input[type="checkbox"]')?.focus();
        return new Promise((resolve) => { this._resolve = resolve; });
    }

    _finish(added) {
        const resolve = this._resolve;
        this._resolve = null;
        resolve?.(added);
    }

    _answer(added) {
        this._finish(added); // before closing, so dialog-closed doesn't decline it
        this._dialog?.closeDialog();
    }

    render() {
        const { message, reasons } = this.request;
        return html`
            <app-dialog .title=${t('uploads.deidentifyConfirm.title')} .message=${message}
                .lightDismiss=${false} @dialog-closed=${() => this._finish(false)}>
                <ul class="reasons">${reasons.map((line) => html`<li>${line}</li>`)}</ul>
                <label class="check">
                    <input type="checkbox" .checked=${this.checked} @change=${(e) => { this.checked = e.target.checked; }} />
                    <span>${t('uploads.deidentifyConfirm.check')}</span>
                </label>
                <p class="recorded">${t('uploads.deidentifyConfirm.recorded')}</p>
                <button slot="actions" class="secondary-button" type="button" @click=${() => this._answer(false)}>
                    ${t('uploads.deidentifyConfirm.dontAdd')}
                </button>
                <button slot="actions" class="primary-button" type="button" ?disabled=${!this.checked}
                    @click=${() => this._answer(true)}>
                    ${t('uploads.deidentifyConfirm.add')}
                </button>
            </app-dialog>
        `;
    }
}

customElements.define('deidentify-confirm-dialog', DeidentifyConfirmDialog);
