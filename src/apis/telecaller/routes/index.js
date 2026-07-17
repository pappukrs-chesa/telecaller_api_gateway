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
import { salesOutcome } from '../controllers/salesOutcome.js';
import { getDashboardAnalytics, getFlowOversight, getReconciliation } from '../controllers/analytics.js';
import { getNotifications, getUnreadCount, markRead, markAllRead } from '../controllers/notifications.js';
import { streamConversations } from '../controllers/stream.js';

const router = express.Router();

router.post('/login', login);
router.get('/ping', (req, res) => res.json({ ok: true, module: 'telecaller' }));

router.get('/webhooks/whatsapp', whatsappWebhookVerify);
router.post('/webhooks/whatsapp', verifyWhatsappSignature, whatsappWebhookHandler);

router.post('/leads/:id/sales-outcome', salesOutcome);

const tokenFromQuery = (req, _res, next) => {
  if (!req.headers.authorization && typeof req.query.token === 'string' && req.query.token) {
    req.headers.authorization = `Bearer ${req.query.token}`;
  }
  next();
};
router.get('/stream/conversations', tokenFromQuery, telecallerAuth, streamConversations);

router.use(telecallerAuth);

router.post('/leads', checkSession(TELECALLER_SAP_DB), createLead);
router.get('/leads/:id', getLeadDetail);

router.patch('/leads/:id', crmLockedGate, updateLead);
router.put('/leads/:id/verify-phone', verifyPhone);
router.put('/leads/:id/timeline', updateTimeline);
router.post('/leads/:id/hand-back', phoneVerifiedGate, crmLockedGate, requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), handBackLead);

router.post('/leads/:id/unarchive-no-response', unarchiveToNoResponse);

router.post('/leads/:id/attempt', phoneVerifiedGate, crmLockedGate, logAttempt);

router.patch('/leads/:id/attempts/:attemptId', phoneVerifiedGate, crmLockedGate, editFirstAttempt);

router.put('/leads/:id/qualify', phoneVerifiedGate, qualifyLead);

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

router.put('/meetings/:meetingId/summary', upload.single('meetingSummary'), uploadMeetingSummary);
router.get('/meetings/:meetingId/sla', getMeetingSlaStatus);
router.put('/meetings/:meetingId/confirm-timeline', confirmDecisionTimeline);

router.put('/meetings/:meetingId/zoom-outcome', updateZoomOutcome);
router.post('/meetings/:meetingId/design-fee-link', sendDesignerFeeLink);

router.post('/meetings/:meetingId/resend', resendMeetingNotifications);
router.patch('/meetings/:meetingId/reschedule', rescheduleZoomMeeting);

router.post('/quotations', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), createQuotation);
router.get('/quotations/:id', getQuotation);
router.put('/quotations/:id', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), updateQuotation);
router.get('/quotations/:id/versions', getQuotationVersions);
router.post('/quotations/:id/sync-sap', checkSession(TELECALLER_SAP_DB), requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), syncQuotationToSap);
router.get('/quotations/:id/preview-pdf', previewQuotationPdf);
router.post('/quotations/:id/send-whatsapp', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), sendQuotationWhatsapp);
router.post('/quotations/:id/retry-send', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), retryQuotationSend);
router.get('/leads/:id/quotations', getLeadQuotations);

router.get('/follow-ups/pending', getPendingFollowUps);
router.get('/leads/:id/follow-ups', getLeadFollowUps);
router.put('/follow-ups/:id/complete', completeFollowUp);

router.get('/config/discount-limit', getDiscountLimit);
router.get('/quotations/:id/approval-status', getApprovalStatus);
router.post('/quotations/:id/request-approval', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), requestApproval);
router.put('/approvals/:id/approve', requireRole('manager', 'admin'), approveDiscount);
router.put('/approvals/:id/reject', requireRole('manager', 'admin'), rejectDiscount);
router.get('/approvals/pending', requireRole('manager', 'admin'), getPendingApprovals);

router.put('/leads/:id/close',
  phoneVerifiedGate,
  qualificationGate,
  requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'),
  upload.fields([{ name: 'signedQuote', maxCount: 1 }, { name: 'advancePaymentProof', maxCount: 1 }]),
  closeLead,
);
router.get('/leads/:id/closure', getClosureRecord);

router.post('/leads/:id/handover',
  phoneVerifiedGate,
  qualificationGate,
  requireRole('telecaller', 'manager', 'admin'),
  handoverToSales,
);
router.get('/sales/pipeline', requireRole('sale_staff', 'coordinator', 'sale_head', 'manager', 'admin'), getSalesPipeline);

router.get('/sales/users', requireRole('telecaller', 'manager', 'admin'), listSalesUsers);

router.post('/leads/:id/recovery-whatsapp', phoneVerifiedGate, sendRecoveryWhatsapp);

router.post('/leads/:id/recover-number', recoverNumber);

router.post('/leads/:id/reclassify', reclassifyInbound);

router.post('/leads/:id/replies/ack', ackInboundReplies);

router.post('/leads/:id/replies/send', sendReply);
router.post('/drip/enter/:id', phoneVerifiedGate, qualificationGate, enterDrip);
router.post('/drip/exit/:id', phoneVerifiedGate, exitDrip);

router.get('/sap/employees', checkSession(TELECALLER_SAP_DB), listEmployees);
router.get('/sap/items', checkSession(TELECALLER_SAP_DB), listItems);
router.get('/sap/sources', checkSession(TELECALLER_SAP_DB), listSources);
router.get('/sap/states', checkSession(TELECALLER_SAP_DB), listStates);

router.get('/analytics/dashboard', getDashboardAnalytics);

router.get('/analytics/flow-oversight', requireRole('manager', 'admin'), getFlowOversight);
router.get('/reports/reconciliation', requireRole('manager', 'admin'), getReconciliation);

router.get('/notifications', getNotifications);
router.get('/notifications/count', getUnreadCount);
router.put('/notifications/:id/read', markRead);
router.put('/notifications/read-all', markAllRead);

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
