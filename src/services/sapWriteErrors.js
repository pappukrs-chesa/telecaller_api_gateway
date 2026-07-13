export class SapWriteError extends Error {
  constructor(reason, { docEntry = null, operation = null, status = null, sapCode = null, cause = null } = {}) {
    super(reason);
    this.name = 'SapWriteError';
    this.reason = reason;
    this.docEntry = docEntry;
    this.operation = operation;
    this.status = status;
    this.sapCode = sapCode;
    this.cause = cause;
  }
}

export function sapErrorMessage(err) {
  if (err instanceof SapWriteError) return err.reason;
  return (
    err?.response?.data?.error?.message?.value ||
    err?.response?.data?.error?.message ||
    err?.message ||
    'Unknown SAP error'
  );
}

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

export function sapSyncEnvelope(okOrError) {
  if (okOrError === true || okOrError == null) return { sapSynced: true };
  return { sapSynced: false, sapReason: sapErrorMessage(okOrError) };
}
