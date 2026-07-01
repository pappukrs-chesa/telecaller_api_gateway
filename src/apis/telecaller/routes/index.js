// Single subrouter for the telecaller module. Mirrors the finance router
// pattern from chesa_api_gateway so the file can be lifted into the main
// gateway with zero changes when the two services merge.
import express from 'express';

import telecallerAuth, { requireRole } from '../middleware/auth.js';
import { phoneVerifiedGate, qualificationGate, designGate, crmLockedGate } from '../middleware/gates.js';
import upload from '../../../config/upload.js';
import checkSession from '../../../middleware/CheckSession.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';

import { login } from '../controllers/auth.js';
import { createLead, updateLead, updateTimeline, verifyPhone, handBackLead, unarchiveToNoResponse } from '../controllers/leads.js';
import { logAttempt, editFirstAttempt } from '../controllers/attempts.js';
import { qualifyLead } from '../controllers/qualification.js';
import {
  scheduleZoomMeeting, schedulePhysicalMeeting,
  uploadMeetingSummary, getMeetingSlaStatus, confirmDecisionTimeline,
  updateZoomOutcome, sendDesignerFeeLink,
  resendMeetingNotifications, rescheduleZoomMeeting,
} from '../controllers/meetings.js';
import { sendRecoveryWhatsapp, recoverNumber } from '../controllers/recovery.js';
import { enterDrip, exitDrip } from '../controllers/drip.js';
import {
  getPipelineQueue, getNoResponseQueue, getDripQueue, getIdleQueue, getDormantQueue,
  getReactivationQueue, getRequalificationQueue, getCallingQueue, getSixMonthQueue,
  getUpcomingDripCalls, getQueueCounts,
} from '../controllers/queues.js';
import { getLeadDetail } from '../controllers/leadDetail.js';
import { listEmployees, listItems, listSources, listStates } from '../controllers/sapRefs.js';
import { whatsappWebhookVerify, whatsappWebhookHandler, verifyWhatsappSignature, reclassifyInbound, ackInboundReplies, sendReply } from '../controllers/webhooks.js';
import {
  createQuotation, getQuotation, updateQuotation,
  getLeadQuotations, getQuotationVersions, syncQuotationToSap,
} from '../controllers/quotations.js';
import { previewQuotationPdf, sendQuotationWhatsapp, retryQuotationSend } from '../controllers/quotationDelivery.js';
import { getLeadFollowUps, getPendingFollowUps, completeFollowUp } from '../controllers/followUps.js';
import {
  getDiscountLimit, getApprovalStatus, requestApproval,
  approveDiscount, rejectDiscount, getPendingApprovals,
} from '../controllers/discountApproval.js';
import { closeLead, getClosureRecord } from '../controllers/closure.js';
import { handoverToSales, getSalesPipeline, listSalesUsers } from '../controllers/handover.js';
import { getDashboardAnalytics, getFlowOversight, getReconciliation } from '../controllers/analytics.js';
import { getNotifications, getUnreadCount, markRead, markAllRead } from '../controllers/notifications.js';
import { streamConversations } from '../controllers/stream.js';

const router = express.Router();

// ── Public ──────────────────────────────────────────────────────────────
router.post('/login', login);
router.get('/ping', (req, res) => res.json({ ok: true, module: 'telecaller' }));

// WhatsApp webhook (public — Meta verifies with a GET, sends events with POST).
// The POST is signature-verified (DS.3) before the handler runs.
router.get('/webhooks/whatsapp', whatsappWebhookVerify);
router.post('/webhooks/whatsapp', verifyWhatsappSignature, whatsappWebhookHandler);

// Live conversation SSE stream. Browser EventSource can't send an Authorization header,
// so this ONE route accepts the JWT as ?token= via a tiny shim that synthesises the Bearer
// header, then runs the SAME telecallerAuth verify. Declared ABOVE the global auth use()
// so the shim runs first (and so ?token= stays scoped to exactly this endpoint — every
// other route still requires a real Authorization header). DS: token in query is logged by
// proxies; acceptable for SSE given the 12h JWT expiry.
const tokenFromQuery = (req, _res, next) => {
  if (!req.headers.authorization && typeof req.query.token === 'string' && req.query.token) {
    req.headers.authorization = `Bearer ${req.query.token}`;
  }
  next();
};
router.get('/stream/conversations', tokenFromQuery, telecallerAuth, streamConversations);

// ── Authenticated ───────────────────────────────────────────────────────
router.use(telecallerAuth);

// Lead intake — needs SAP session because it talks to Ashva for BP + Opp.
router.post('/leads', checkSession(TELECALLER_SAP_DB), createLead);
router.get('/leads/:id', getLeadDetail);
// Amendment 2 (Theme 1) — full-field lead edit from the cockpit. crmLockedGate keeps
// edits blocked while a quote SLA is breached; no phone gate (editing the phone IS the
// recovery path).
router.patch('/leads/:id', crmLockedGate, updateLead);
router.put('/leads/:id/verify-phone', verifyPhone);
router.put('/leads/:id/timeline', updateTimeline);
router.post('/leads/:id/hand-back', phoneVerifiedGate, crmLockedGate, requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), handBackLead);
// One-button revive: un-archive a filed lead back to No Response + flag re-qualification.
router.post('/leads/:id/unarchive-no-response', unarchiveToNoResponse);

// Attempts + qualification — phoneVerifiedGate on attempts ensures
// unverified leads cannot be called. Qualification endpoints are
// stage-entry work, so only phone gate (not qual gate) applies.
router.post('/leads/:id/attempt', phoneVerifiedGate, crmLockedGate, logAttempt);
// Correct a mis-logged FIRST attempt only (chain-validated in the controller).
router.patch('/leads/:id/attempts/:attemptId', phoneVerifiedGate, crmLockedGate, editFirstAttempt);
// Amendment 2 — ONE qualification bar (rapid+full collapsed). MySQL capture commits;
// SAP-native predicted-close/competitors/stage are written awaited and reported via
// `sapSynced`. No checkSession gate (SAP failure must not block the capture).
router.put('/leads/:id/qualify', phoneVerifiedGate, qualifyLead);

// Meetings — both zoom and physical require phone verified + qualification.
// SOP §2: "Incomplete qualification blocks bucket movement."
router.post(
  '/leads/:id/zoom-meeting',
  phoneVerifiedGate,
  qualificationGate,
  upload.single('paymentProof'),
  designGate,
  scheduleZoomMeeting,
);
router.post(
  '/leads/:id/physical-meeting/schedule',
  phoneVerifiedGate,
  qualificationGate,
  crmLockedGate,
  schedulePhysicalMeeting,
);

// Meeting SLAs (Phase 3) — summary upload, SLA status, timeline confirmation
router.put('/meetings/:meetingId/summary', upload.single('meetingSummary'), uploadMeetingSummary);
router.get('/meetings/:meetingId/sla', getMeetingSlaStatus);
router.put('/meetings/:meetingId/confirm-timeline', confirmDecisionTimeline);
// Amendment 2 (Theme 8) — edit the Zoom call-log outcome post-meeting + send the
// (stubbed) ₹5,000 designer-fee payment link.
router.put('/meetings/:meetingId/zoom-outcome', updateZoomOutcome);
router.post('/meetings/:meetingId/design-fee-link', sendDesignerFeeLink);
// Resend the invite (email + WhatsApp) / reschedule an existing Zoom meeting (keeps the
// same join link, re-sends the invite with the new time).
router.post('/meetings/:meetingId/resend', resendMeetingNotifications);
router.patch('/meetings/:meetingId/reschedule', rescheduleZoomMeeting);

// Quotations (Phase 4) — sales track creates + manages quotes
router.post('/quotations', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), createQuotation);
router.get('/quotations/:id', getQuotation);
router.put('/quotations/:id', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), updateQuotation);
router.get('/quotations/:id/versions', getQuotationVersions);
router.post('/quotations/:id/sync-sap', checkSession(TELECALLER_SAP_DB), requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), syncQuotationToSap);
router.get('/quotations/:id/preview-pdf', previewQuotationPdf);
router.post('/quotations/:id/send-whatsapp', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), sendQuotationWhatsapp);
router.post('/quotations/:id/retry-send', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), retryQuotationSend);
router.get('/leads/:id/quotations', getLeadQuotations);

// Follow-ups (Phase 5)
router.get('/follow-ups/pending', getPendingFollowUps);
router.get('/leads/:id/follow-ups', getLeadFollowUps);
router.put('/follow-ups/:id/complete', completeFollowUp);

// Discount approvals (Phase 6)
router.get('/config/discount-limit', getDiscountLimit);
router.get('/quotations/:id/approval-status', getApprovalStatus);
router.post('/quotations/:id/request-approval', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), requestApproval);
router.put('/approvals/:id/approve', requireRole('manager', 'admin'), approveDiscount);
router.put('/approvals/:id/reject', requireRole('manager', 'admin'), rejectDiscount);
router.get('/approvals/pending', requireRole('manager', 'admin'), getPendingApprovals);

// Closure (Phase 6) — phone + qualification gates enforced.
// SOP §9: closure requires fully qualified lead.
router.put('/leads/:id/close',
  phoneVerifiedGate,
  qualificationGate,
  requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'),
  upload.fields([{ name: 'signedQuote', maxCount: 1 }, { name: 'advancePaymentProof', maxCount: 1 }]),
  closeLead,
);
router.get('/leads/:id/closure', getClosureRecord);

// Sales handover (Phase 6) — telecaller/manager/admin hands a qualified lead to
// a salesperson; assigns the SAP opportunity to that SalesPersonCode so it
// lands in the live sales pipeline. GET /sales/pipeline lists handed-over leads.
router.post('/leads/:id/handover',
  phoneVerifiedGate,
  qualificationGate,
  requireRole('telecaller', 'manager', 'admin'),
  handoverToSales,
);
router.get('/sales/pipeline', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), getSalesPipeline);
// Sales logins for the handover picker (who can a telecaller/manager route to).
router.get('/sales/users', requireRole('telecaller', 'manager', 'admin'), listSalesUsers);

// Recovery + drip — drip entry requires full qualification.
// SOP §2: bucket movement blocked without qualification.
router.post('/leads/:id/recovery-whatsapp', phoneVerifiedGate, sendRecoveryWhatsapp);
// Recover a wrong number (no phone gate — the whole point is the phone was wrong). P5.3.
router.post('/leads/:id/recover-number', recoverNumber);
// Manual classifier override for an inbound WhatsApp reply (P6.14).
router.post('/leads/:id/reclassify', reclassifyInbound);
// Mark a lead's inbound replies as read — clears the "Replied" badge (Issue 3).
router.post('/leads/:id/replies/ack', ackInboundReplies);
// Two-way reply — send a free-text WhatsApp message to the customer (24h window gated).
router.post('/leads/:id/replies/send', sendReply);
router.post('/drip/enter/:id', phoneVerifiedGate, qualificationGate, enterDrip);
router.post('/drip/exit/:id', phoneVerifiedGate, exitDrip);

// SAP reference data (active sales employees, items for quotation builder, etc.)
router.get('/sap/employees', checkSession(TELECALLER_SAP_DB), listEmployees);
router.get('/sap/items', checkSession(TELECALLER_SAP_DB), listItems);
router.get('/sap/sources', checkSession(TELECALLER_SAP_DB), listSources);
router.get('/sap/states', checkSession(TELECALLER_SAP_DB), listStates);

// Analytics (Phase 7)
router.get('/analytics/dashboard', getDashboardAnalytics);
// Manager flow-oversight + on-demand orphan reconciliation — manager/admin only (P7.1/P7.3).
router.get('/analytics/flow-oversight', requireRole('manager', 'admin'), getFlowOversight);
router.get('/reports/reconciliation', requireRole('manager', 'admin'), getReconciliation);

// Notifications (Phase 7)
router.get('/notifications', getNotifications);
router.get('/notifications/count', getUnreadCount);
router.put('/notifications/:id/read', markRead);
router.put('/notifications/read-all', markAllRead);

// Queues
router.get('/queue/pipeline', getPipelineQueue);
router.get('/queue/no-response', getNoResponseQueue);
router.get('/queue/drip', getDripQueue);
router.get('/queue/idle', getIdleQueue);
router.get('/queue/dormant', getDormantQueue);
router.get('/queue/reactivation', getReactivationQueue);
router.get('/queue/requalification', getRequalificationQueue);
router.get('/queue/calling', getCallingQueue);
router.get('/queue/drip-calls', getUpcomingDripCalls);
router.get('/queue/six-month', getSixMonthQueue);
router.get('/queue/counts', getQueueCounts);

export default router;
