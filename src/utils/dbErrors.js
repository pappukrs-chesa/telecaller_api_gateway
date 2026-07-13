export function enumValidationError(res, err) {
  const msg = err?.message || '';
  const errno = err?.errno;
  const isEnumIssue =
    errno === 1265 || errno === 1406 ||
    err?.code === 'ER_DATA_TOO_LONG' ||
    err?.code === 'WARN_DATA_TRUNCATED' ||
    /Data truncated for column/i.test(msg) ||
    /Incorrect .* value/i.test(msg);
  if (!isEnumIssue) return false;
  const col = (msg.match(/column '([^']+)'/) || [])[1] || null;
  res.status(422).json({
    success: false,
    error: 'invalid_field_value',
    message: col
      ? `Invalid value for field '${col}' — it is not one of the allowed options.`
      : 'One or more fields have an invalid value.',
    ...(col ? { field: col } : {}),
  });
  return true;
}
