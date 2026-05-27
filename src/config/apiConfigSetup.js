// Single source of truth for the SAP database used by telecaller routes.
// Telecaller is Ashva-only — but the constant exists so controllers and the
// router don't hardcode the string literal. When the merge happens, this
// matches the FINANCE_SAP_DB pattern in chesa_api_gateway.
export const TELECALLER_SAP_DB = 'ashva_live';

export const SAP_BASE_URL = process.env.BASE_URL;
