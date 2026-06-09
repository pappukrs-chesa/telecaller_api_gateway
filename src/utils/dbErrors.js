// Shared helper: turn a MySQL "bad value for column" error into a clean 422
// instead of leaking a raw 500. Used by controllers that write user-supplied
// values straight into ENUM/typed columns.
//
//   } catch (err) {
//     if (enumValidationError(res, err)) return;
//     ... generic 500 ...
//   }
//
// Matches:
//   ER_DATA_TOO_LONG (1406)             — value too long for column
//   ER_TRUNCATED_WRONG_VALUE_FOR_FIELD  — "Data truncated for column 'x'"
//   ER_WARN_DATA_OUT_OF_RANGE / 1265    — out-of-range / invalid ENUM value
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
