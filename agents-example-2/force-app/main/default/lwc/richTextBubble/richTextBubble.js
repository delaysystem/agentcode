import { LightningElement, api } from 'lwc';

export default class RichTextBubble extends LightningElement {
    static renderMode = 'light';

    @api message;

    connectedCallback() {
        this.injectTargetedCSS();
    }

    // Strictly scoped CSS injection to prevent accidental removal of normal messages/images
    injectTargetedCSS() {
        const styleId = 'rich-text-bubble-scoped-hider';
        if (!document.getElementById(styleId)) {
            const style = document.createElement('style');
            style.id = styleId;
            style.textContent = `
                /* Strictly scoped: Only hide link icons inside rich link panels */
                .conversation-link-message__panel .linkIconContainer,
                .conversation-link-message__panel .defaultLinkImage .linkIconContainer {
                    display: none !important;
                    width: 0 !important;
                    height: 0 !important;
                    visibility: hidden !important;
                }
            `;
            document.head.appendChild(style);
        }
    }

    get sanitizedText() {
        if (!this.message) {
            return '';
        }
        if (typeof this.message === 'string') {
            return this.message;
        }
        // Direct string properties
        if (typeof this.message.value === 'string') {
            return this.message.value;
        }
        if (typeof this.message.content === 'string') {
            return this.message.content;
        }
        if (typeof this.message.text === 'string') {
            return this.message.text;
        }
        // Nested object properties
        if (this.message.value && typeof this.message.value === 'object') {
            if (typeof this.message.value.text === 'string') return this.message.value.text;
            if (typeof this.message.value.payload === 'string') return this.message.value.payload;
            if (typeof this.message.value.content === 'string') return this.message.value.content;
        }
        if (this.message.content && typeof this.message.content === 'object') {
            if (typeof this.message.content.text === 'string') return this.message.content.text;
            if (typeof this.message.content.value === 'string') return this.message.content.value;
        }
        return '';
    }
}