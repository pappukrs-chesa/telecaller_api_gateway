// SAP UDF (User Defined Fields) sync utility — Phase 7.
//
// Maps telecaller qualification fields to SAP UDFs on the SalesOpportunity.
// Called after rapid-qualify, full-qualify, and phone verification.
//
// UDF naming follows Ashva convention: U_<FieldName> on OOPD (Opportunities).
// These must be pre-created in SAP via Tools → Customization → User-Defined Fields.

import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

// Map from lead_extensions column → SAP UDF name
const UDF_MAP = {
  phone_verified:       'U_PhoneVerified',
  decision_maker:       'U_DecisionMaker',
  dentist_type:         'U_DentistType',
  practice_type:        'U_PracticeType',
  budget_range:         'U_BudgetRange',
  funding_method:       'U_FundingMethod',
  purchase_type:        'U_PurchaseType',
  purchase_type_class:  'U_PurchaseTypeClass',
  timeline:             'U_Timeline',
  equipment_interest:   'U_EquipmentInterest',
  competitor_evaluated: 'U_CompetitorEval',
  source:               'U_LeadSource',
  city:                 'U_City',
  lost_reason:          'U_LostReason',
  stage:                'U_CrmStage',
};

/**
 * Sync qualification fields to SAP UDFs on the SalesOpportunity.
 * Non-blocking: logs errors but doesn't throw.
 *
 * @param {number} opportunityDocEntry — SAP Opportunity DocEntry
 * @param {object} fields — partial lead_extensions row (only changed fields needed)
 */
export async function syncUdfsToSap(opportunityDocEntry, fields) {
  if (!opportunityDocEntry || !BASE_URL) return;
  // Every mapped field is a SAP UDF (U_*) that must be pre-created in Ashva.
  // Until they exist, SAP rejects the PATCH ("Property 'U_...' is invalid").
  // Skip entirely until the UDFs are created and SAP_SYNC_UDFS=true is set.
  if (process.env.SAP_SYNC_UDFS !== 'true') return;

  const udfPayload = {};
  for (const [col, udf] of Object.entries(UDF_MAP)) {
    if (fields[col] !== undefined && fields[col] !== null) {
      // SAP UDF boolean fields expect 'Y'/'N', not true/false
      const val = fields[col];
      if (typeof val === 'boolean' || val === 0 || val === 1) {
        udfPayload[udf] = val ? 'Y' : 'N';
      } else {
        udfPayload[udf] = String(val);
      }
    }
  }

  if (Object.keys(udfPayload).length === 0) return;

  try {
    await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'patch',
      url: `${BASE_URL}/SalesOpportunities(${opportunityDocEntry})`,
      data: udfPayload,
    });
    console.log(`[sap-udf] Synced ${Object.keys(udfPayload).length} UDFs for opp ${opportunityDocEntry}`);
  } catch (err) {
    // Non-blocking — UDF sync failures shouldn't break the main flow.
    // Common cause: UDF not yet created in SAP admin.
    console.warn(
      `[sap-udf] Sync failed for opp ${opportunityDocEntry}:`,
      err.response?.data?.error?.message?.value || err.message,
    );
  }
}
