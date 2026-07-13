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
