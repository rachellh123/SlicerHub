import { LitElement, html, css } from 'lit-element';

/**
 * What the de-identification check found in an upload: each reason, with the file it was found in
 * (inside an archive) on a quieter line below. `reasons`: [{ text, file? }] (services/tusUpload.js).
 */
export class DeidentifyReasons extends LitElement {
    static properties = {
        reasons: { type: Array },
    };

    static styles = css`
        :host { display: block; }
        ul { margin: 0; padding-left: 1.25rem; display: grid; gap: 0.35rem; }
        .file {
            display: block;
            color: var(--color-text-secondary, #666);
            font-size: 0.8rem;
            overflow-wrap: anywhere;
        }
    `;

    constructor() {
        super();
        this.reasons = [];
    }

    render() {
        return html`
            <ul>
                ${this.reasons.map((reason) => html`
                    <li>${reason.text}${reason.file ? html`<span class="file">${reason.file}</span>` : ''}</li>
                `)}
            </ul>
        `;
    }
}

customElements.define('deidentify-reasons', DeidentifyReasons);
