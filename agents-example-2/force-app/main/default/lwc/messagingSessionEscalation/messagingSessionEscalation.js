import { LightningElement, api, track } from 'lwc';
import { ShowToastEvent } from 'lightning/platformShowToastEvent';
import getSessionEscalationState from '@salesforce/apex/MessagingSessionEscalationController.getSessionEscalationState';
import escalateSession from '@salesforce/apex/MessagingSessionEscalationController.escalateSession';
import evaluateWithHermes from '@salesforce/apex/MessagingSessionEscalationController.evaluateWithHermes';

export default class MessagingSessionEscalation extends LightningElement {
    @api recordId;

    @track isLoading = false;
    @track sessionName = '';
    @track agentName = 'Agentforce Assistant';
    @track deploymentName = '';
    @track isAiHandled = false;
    @track isAiSuppressed = true;
    @track escalationStatus = 'Standard';
    @track escalationReason = '';
    @track escalatedBy = '';
    @track escalatedAt = '';
    @track isReadyForRouting = false;

    @track showEscalateModal = false;
    @track selectedReasonCategory = 'Customer Requested Live Agent';
    @track customReason = '';

    @track hermesResult = null;

    reasonCategories = [
        { label: 'Customer Requested Live Agent', value: 'Customer Requested Live Agent' },
        { label: 'Complex Inquiry Outside AI Scope', value: 'Complex Inquiry Outside AI Scope' },
        { label: 'Billing / Payment Dispute', value: 'Billing / Payment Dispute' },
        { label: 'Customer Dissatisfied with AI Answers', value: 'Customer Dissatisfied with AI Answers' },
        { label: 'Urgent Technical or Safety Escalation', value: 'Urgent Technical or Safety Escalation' }
    ];

    connectedCallback() {
        this.loadState();
    }

    async loadState() {
        if (!this.recordId) return;
        this.isLoading = true;
        try {
            const data = await getSessionEscalationState({ sessionId: this.recordId });
            this.sessionName = data.sessionName || 'Messaging Session';
            this.agentName = data.agentName || 'Agentforce';
            this.deploymentName = data.deploymentName || '';
            this.isAiHandled = data.isAiHandled;
            this.escalationStatus = data.escalationStatus;
            this.escalationReason = data.escalationReason;
            this.escalatedBy = data.escalatedBy;
            this.escalatedAt = data.escalatedAt;
            this.isReadyForRouting = data.isReadyForRouting;
            this.isAiSuppressed = data.isAiSuppressed;
        } catch (err) {
            console.error('Failed to load escalation state:', err);
        } finally {
            this.isLoading = false;
        }
    }

    handleRefresh() {
        this.loadState();
    }

    get isEscalated() {
        return this.escalationStatus === 'Escalated to Human';
    }

    get hermesConfidencePercent() {
        if (!this.hermesResult || !this.hermesResult.confidence) return 95;
        return Math.round(this.hermesResult.confidence * 100);
    }

    handleOpenEscalateModal() {
        this.showEscalateModal = true;
    }

    handleCloseEscalateModal() {
        this.showEscalateModal = false;
    }

    handleCategoryChange(event) {
        this.selectedReasonCategory = event.target.value;
    }

    handleReasonChange(event) {
        this.customReason = event.target.value;
    }

    async handleConfirmEscalate() {
        const fullReason = this.customReason 
            ? `${this.selectedReasonCategory}: ${this.customReason}` 
            : this.selectedReasonCategory;

        this.isLoading = true;
        this.showEscalateModal = false;

        try {
            const res = await escalateSession({ sessionId: this.recordId, reason: fullReason });
            this.showToast('Escalated to Human', res.message, 'success');
            await this.loadState();
        } catch (err) {
            this.showToast('Escalation Error', err.body?.message || err.message, 'error');
        } finally {
            this.isLoading = false;
        }
    }

    async handleEvaluateHermes() {
        this.isLoading = true;
        try {
            const res = await evaluateWithHermes({ sessionId: this.recordId });
            this.hermesResult = res;

            if (res.needsEscalation) {
                this.showToast(
                    'Hermes 2 Pro Escalation Triggered',
                    `Escalation needed: ${res.reason}. Omni-Channel queue unsuppressed.`,
                    'warning'
                );
                await this.loadState();
            } else {
                this.showToast(
                    'Hermes 2 Pro Evaluation Complete',
                    'Inquiry safely handled by Agentforce. No human escalation required.',
                    'info'
                );
            }
        } catch (err) {
            this.showToast('Hermes 2 Pro Evaluation Error', err.body?.message || err.message, 'error');
        } finally {
            this.isLoading = false;
        }
    }

    showToast(title, message, variant) {
        this.dispatchEvent(new ShowToastEvent({ title, message, variant }));
    }
}