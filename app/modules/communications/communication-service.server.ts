import { ZodError } from "zod";
import type { ContextArguments } from "~/lib/context-arguments";
import { CommunicationAutomationService } from "./communication-automation-service.server";
import {
  cancel,
  confirm,
  schedule,
  testSend,
} from "./communication-delivery-actions.server";
import {
  type CommunicationDeliveryContext,
  createCommunicationDeliveryContext,
} from "./communication-delivery-foundation.server";
import {
  preview,
  previewCandidate,
} from "./communication-delivery-preview.server";
import { CommunicationDraftService } from "./communication-draft-service.server";
import { CommunicationTemplateService } from "./communication-template-service.server";
import { ResendReconciliationService } from "./resend-reconciliation-service.server";
import { ScheduleChangeNotificationService } from "./schedule-change-notification.server";
import { SenderProfileService } from "./sender-profile-service.server";

export type {
  CommunicationPreview,
  CommunicationTemplateVersion,
} from "./communication-service-shared";
export {
  CommunicationNotFoundError,
  CommunicationQueueUnavailableError,
  CommunicationStateError,
} from "./communication-service-shared";

/** Stable facade over template, delivery, and provider-reconciliation workflows. */
export class CommunicationService {
  private readonly templates: CommunicationTemplateService;
  private readonly delivery: CommunicationDeliveryContext;
  private readonly reconciliation: ResendReconciliationService;
  private readonly senders: SenderProfileService;
  private readonly automation: CommunicationAutomationService;
  private readonly drafts: CommunicationDraftService;
  private readonly scheduleChanges: ScheduleChangeNotificationService;

  constructor(env: CloudflareEnvironment) {
    this.templates = new CommunicationTemplateService(env);
    this.delivery = createCommunicationDeliveryContext(env);
    this.reconciliation = new ResendReconciliationService(env);
    this.senders = new SenderProfileService(env);
    this.automation = new CommunicationAutomationService(env);
    this.drafts = new CommunicationDraftService(env);
    this.scheduleChanges = new ScheduleChangeNotificationService(env);
  }

  listCentre(...args: Parameters<CommunicationTemplateService["listCentre"]>) {
    return this.templates.listCentre(...args);
  }
  listDeliveryHealth(
    ...args: Parameters<CommunicationTemplateService["listDeliveryHealth"]>
  ) {
    return this.templates.listDeliveryHealth(...args);
  }

  saveTemplate(
    ...args: Parameters<CommunicationTemplateService["saveTemplate"]>
  ) {
    return this.templates.saveTemplate(...args);
  }

  publishTemplate(
    ...args: Parameters<CommunicationTemplateService["publishTemplate"]>
  ) {
    return this.templates.publishTemplate(...args);
  }

  preview(...args: ContextArguments<typeof preview>) {
    return preview(this.delivery, ...args);
  }

  previewCandidate(...args: ContextArguments<typeof previewCandidate>) {
    return previewCandidate(this.delivery, ...args);
  }

  confirm(...args: ContextArguments<typeof confirm>) {
    return confirm(this.delivery, ...args);
  }

  schedule(...args: ContextArguments<typeof schedule>) {
    return schedule(this.delivery, ...args);
  }

  createDraft(...args: Parameters<CommunicationDraftService["create"]>) {
    return this.drafts.create(...args);
  }

  getDraft(...args: Parameters<CommunicationDraftService["get"]>) {
    return this.drafts.get(...args);
  }

  updateDraft(...args: Parameters<CommunicationDraftService["update"]>) {
    return this.drafts.update(...args);
  }

  previewDraft(...args: Parameters<CommunicationDraftService["preview"]>) {
    return this.drafts.preview(...args);
  }

  confirmDraft(...args: Parameters<CommunicationDraftService["confirm"]>) {
    return this.drafts.confirm(...args);
  }

  discardDraft(...args: Parameters<CommunicationDraftService["discard"]>) {
    return this.drafts.discard(...args);
  }

  testSend(...args: ContextArguments<typeof testSend>) {
    return testSend(this.delivery, ...args);
  }

  cancel(...args: ContextArguments<typeof cancel>) {
    return cancel(this.delivery, ...args);
  }

  reconcileResendEvent(
    ...args: Parameters<ResendReconciliationService["reconcileResendEvent"]>
  ) {
    return this.reconciliation.reconcileResendEvent(...args);
  }

  listSenderProfiles(...args: Parameters<SenderProfileService["list"]>) {
    return this.senders.list(...args);
  }

  saveSenderProfile(...args: Parameters<SenderProfileService["save"]>) {
    return this.senders.save(...args);
  }

  provisionSenderProfile(
    ...args: Parameters<SenderProfileService["provision"]>
  ) {
    return this.senders.provision(...args);
  }

  setSenderProfileEnabled(
    ...args: Parameters<SenderProfileService["setEnabled"]>
  ) {
    return this.senders.setEnabled(...args);
  }

  listTriggers(
    ...args: Parameters<CommunicationAutomationService["listTriggers"]>
  ) {
    return this.automation.listTriggers(...args);
  }

  saveTrigger(
    ...args: Parameters<CommunicationAutomationService["saveTrigger"]>
  ) {
    return this.automation.saveTrigger(...args);
  }

  setTriggerEnabled(
    ...args: Parameters<CommunicationAutomationService["setTriggerEnabled"]>
  ) {
    return this.automation.setTriggerEnabled(...args);
  }

  getScheduleChangeNotificationSetting(
    ...args: Parameters<ScheduleChangeNotificationService["getSetting"]>
  ) {
    return this.scheduleChanges.getSetting(...args);
  }

  saveScheduleChangeNotificationSetting(
    ...args: Parameters<ScheduleChangeNotificationService["saveSetting"]>
  ) {
    return this.scheduleChanges.saveSetting(...args);
  }

  disableScheduleChangeNotificationSetting(
    ...args: Parameters<ScheduleChangeNotificationService["disableSetting"]>
  ) {
    return this.scheduleChanges.disableSetting(...args);
  }
}
export function communicationErrorMessage(error: unknown) {
  if (error instanceof ZodError)
    return error.issues[0]?.message ?? "Communication input is invalid.";
  return error instanceof Error
    ? error.message
    : "Communication operation failed.";
}
