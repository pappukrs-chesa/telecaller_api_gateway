// Predicted-closing-date provenance + precedence (single source of truth for HOW a
// lead's predicted close is set).
//
// A predicted close can come from three sources, ranked by trust:
//   auto_track (1)     — derived from the drip track / qualified-timeline projection. The
//                        drip engine keeps this fresh as the schedule slips.
//   manual (2)         — the rep explicitly typed a specific date on a call log (an override
//                        of the auto value).
//   drip_confirmed (3) — the CUSTOMER confirmed timing: the rep logged an engaged call after
//                        a WhatsApp reply. The strongest source; never auto-overwritten.
//
// A write only lands when its source ranks >= the stored source, so a lower-trust write can
// never clobber a higher-trust one (e.g. the engine's per-touch auto_track re-projection
// cannot overwrite a customer-confirmed date). The precedence is enforced atomically in the
// UPDATE's WHERE clause, so it is race-safe without a transaction.
//
// Pure DB helper (no SAP / no network): callers own the post-commit SAP push so this stays
// safe to call inside a transaction. `run(sql, params) -> rows/OkPacket` is any query fn
// (a pool wrapper or a withTransaction tx.query).

export const CLOSE_SOURCE_RANK = { auto_track: 1, manual: 2, drip_confirmed: 3 };

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Precedence-guarded write of the predicted close onto lead_extensions.
 * @returns {Promise<{wrote: boolean}>} wrote=true only if this source outranked the stored one.
 */
export const writePredictedClose = async (run, oppId, dateYmd, source) => {
  const rank = CLOSE_SOURCE_RANK[source];
  if (!rank || !dateYmd || !YMD.test(String(dateYmd))) return { wrote: false };

  // The set of stored sources this write is allowed to overwrite: every source ranked at or
  // below this one, plus NULL (never set). Built from the fixed rank table, so interpolating
  // the names into SQL is injection-safe.
  const overwritable = Object.entries(CLOSE_SOURCE_RANK)
    .filter(([, r]) => r <= rank)
    .map(([name]) => `'${name}'`)
    .join(', ');

  const res = await run(
    `UPDATE lead_extensions
        SET predicted_closing_date = ?,
            predicted_close_source = ?,
            predicted_close_confirmed_at = ${source === 'drip_confirmed' ? 'NOW()' : 'predicted_close_confirmed_at'}
      WHERE opportunity_doc_entry = ?
        AND (predicted_close_source IS NULL OR predicted_close_source IN (${overwritable}))`,
    [dateYmd, source, oppId],
  );
  return { wrote: !!(res && res.affectedRows) };
};
