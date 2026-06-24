// Payment-link seam (Amendment 2, Theme 8 — STUB ONLY, decision #5).
//
// The ₹5,000 designer-fee payment link is NOT wired to any real provider yet. This is
// the pluggable seam so a provider (Razorpay / PayU / etc.) can be dropped in later
// WITHOUT touching the meeting flow: implement `createDesignerFeeLink` against the
// provider and flip PAYMENT_PROVIDER. Until then it returns a placeholder and reports
// `provider: 'stub'` so the UI can show "link generation not enabled yet".

const PROVIDER = process.env.PAYMENT_PROVIDER || 'stub';
export const DESIGNER_FEE_AMOUNT = 5000; // INR

/**
 * Create a designer-fee payment link for an opportunity.
 * STUB: returns a placeholder, never calls out. A real provider implementation should
 * return { url, ref, provider } and throw on hard failure.
 *
 * @param {number} opportunityDocEntry
 * @param {object} [opts] { amount=5000, customerName, phone }
 * @returns {Promise<{ url: string|null, ref: string|null, provider: string, enabled: boolean }>}
 */
export async function createDesignerFeeLink(opportunityDocEntry, opts = {}) {
  const amount = opts.amount ?? DESIGNER_FEE_AMOUNT;
  if (PROVIDER === 'stub') {
    // No real link — placeholder so the flow exists end-to-end without a provider.
    return {
      url: null,
      ref: `STUB-${opportunityDocEntry}-${amount}`,
      provider: 'stub',
      enabled: false,
    };
  }
  // Future: dispatch to the configured provider here.
  throw new Error(`Payment provider '${PROVIDER}' is not implemented`);
}

export function isPaymentEnabled() {
  return PROVIDER !== 'stub';
}
