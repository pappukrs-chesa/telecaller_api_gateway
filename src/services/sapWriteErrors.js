// SAP write-error surface (Amendment 2, Phase 1).
//
// Amendment 2 inverts the old fire-and-forget posture: SAP-native writes are now
// AWAITED and their success/failure is reported back to the rep. This module is the
// single place that (a) wraps a raw axios/SAP error into a typed `SapWriteError`
// carrying a clean human reason, and (b) builds the uniform `{ sapSynced, reason }`
// envelope every controller folds into its JSON response, so the dashboard can show
// one consistent "SAP not synced" toast regardless of which endpoint failed.

/**
 * Typed error for a failed SAP Service-Layer write. Controllers catch this to decide
 * between hard-fail (interactive writes → non-2xx) and queue-for-retry (idempotent
 * writes). `reason` is already human-readable and safe to surface to the rep.
 */
export class SapWriteError extends Error {
  constructor(reason, { docEntry = null, operation = null, status = null, sapCode = null, cause = null } = {}) {
    super(reason);
    this.name = 'SapWriteError';
    this.reason = reason;
    this.docEntry = docEntry;
    this.operation = operation; // e.g. 'writeStage', 'writePredictedClose'
    this.status = status;       // HTTP status from SAP, if any
    this.sapCode = sapCode;     // SAP Service-Layer error.code, if any
    this.cause = cause;
  }
}

/**
 * Pull the cleanest human-readable message out of a raw SAP/axios error.
 * SAP Service-Layer errors live at err.response.data.error.message.value.
 */
export function sapErrorMessage(err) {
  if (err instanceof SapWriteError) return err.reason;
  return (
    err?.response?.data?.error?.message?.value ||
    err?.response?.data?.error?.message ||
    err?.message ||
    'Unknown SAP error'
  );
}

/**
 * Wrap any thrown SAP/axios error into a typed SapWriteError with context.
 * Idempotent: a SapWriteError passed back in is returned (with context filled).
 */
export function toSapWriteError(err, { docEntry = null, operation = null } = {}) {
  if (err instanceof SapWriteError) {
    if (docEntry != null && err.docEntry == null) err.docEntry = docEntry;
    if (operation && !err.operation) err.operation = operation;
    return err;
  }
  return new SapWriteError(sapErrorMessage(err), {
    docEntry,
    operation,
    status: err?.response?.status ?? null,
    sapCode: err?.response?.data?.error?.code ?? null,
    cause: err,
  });
}

/**
 * The uniform envelope every controller merges into its response so the FE can
 * render one consistent SAP-sync indicator.
 *   ok   → { sapSynced: true }
 *   fail → { sapSynced: false, sapReason: '<human reason>' }
 */
export function sapSyncEnvelope(okOrError) {
  if (okOrError === true || okOrError == null) return { sapSynced: true };
  return { sapSynced: false, sapReason: sapErrorMessage(okOrError) };
}
