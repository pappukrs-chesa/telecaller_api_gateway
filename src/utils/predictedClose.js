export const CLOSE_SOURCE_RANK = { auto_track: 1, manual: 2, drip_confirmed: 3 };

const YMD = /^\d{4}-\d{2}-\d{2}$/;

export const writePredictedClose = async (run, oppId, dateYmd, source) => {
  const rank = CLOSE_SOURCE_RANK[source];
  if (!rank || !dateYmd || !YMD.test(String(dateYmd))) return { wrote: false };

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
