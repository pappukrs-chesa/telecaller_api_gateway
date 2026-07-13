const PROVIDER = process.env.PAYMENT_PROVIDER || 'stub';
export const DESIGNER_FEE_AMOUNT = 5000;

export async function createDesignerFeeLink(opportunityDocEntry, opts = {}) {
  const amount = opts.amount ?? DESIGNER_FEE_AMOUNT;
  if (PROVIDER === 'stub') {

    return {
      url: null,
      ref: `STUB-${opportunityDocEntry}-${amount}`,
      provider: 'stub',
      enabled: false,
    };
  }

  throw new Error(`Payment provider '${PROVIDER}' is not implemented`);
}

export function isPaymentEnabled() {
  return PROVIDER !== 'stub';
}
