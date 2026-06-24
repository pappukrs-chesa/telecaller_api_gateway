// SAP write-retry processor (Amendment 2, Phase 1).
//
// Decision #6: interactive SAP writes (stage/close/handover) HARD-FAIL so the rep
// retries; but IDEMPOTENT, non-interactive writes (activity log, drip projected-close,
// background stage syncs) must not be lost on a transient Ashva flake. Controllers
// enqueue those here; this worker re-attempts the SAP write with BullMQ exponential
// backoff. The job is keyed by an idempotency token (e.g. lead_attempts.id or
// docEntry+stage) so a redelivery just re-PATCHes the same value — safe to repeat.
//
// Job shapes (job.data):
//   { kind: 'stage',          oppId, stage }
//   { kind: 'predictedClose', oppId, closeDate }            // 'YYYY-MM-DD'
//   { kind: 'ownership',      oppId, salesPersonCode, empId }
//
// On failure the processor THROWS so BullMQ retries per the queue's attempts/backoff;
// once attempts are exhausted the job lands in the failed set (visible in flow-oversight).

import * as sapOpportunity from '../../services/sapOpportunity.js';

export default async function processSapWriteRetry(job) {
  const { kind, oppId } = job.data || {};
  if (!oppId) {
    console.warn('[sap-retry] job missing oppId — dropping', job.id);
    return { skipped: true };
  }

  switch (kind) {
    case 'stage':
      await sapOpportunity.writeStage(oppId, job.data.stage);
      return { ok: true, kind, oppId, stage: job.data.stage };

    case 'predictedClose':
      await sapOpportunity.writePredictedClose(oppId, job.data.closeDate);
      return { ok: true, kind, oppId, closeDate: job.data.closeDate };

    case 'ownership':
      await sapOpportunity.writeOwnership(oppId, {
        salesPersonCode: job.data.salesPersonCode,
        empId: job.data.empId,
      });
      return { ok: true, kind, oppId };

    default:
      console.warn(`[sap-retry] unknown kind "${kind}" — dropping`, job.id);
      return { skipped: true, kind };
  }
}
