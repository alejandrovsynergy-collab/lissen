const CREDIT_PACKAGES = {
  credits_50: {
    id: 'credits_50',
    credits: 50,
    amountCents: 5000,
    label: '50 creditos',
  },
  credits_100: {
    id: 'credits_100',
    credits: 100,
    amountCents: 10000,
    label: '100 creditos',
  },
  credits_250: {
    id: 'credits_250',
    credits: 250,
    amountCents: 25000,
    label: '250 creditos',
  },
  credits_500: {
    id: 'credits_500',
    credits: 500,
    amountCents: 50000,
    label: '500 creditos',
  },
};

const FREE_WELCOME_CREDITS = 50;

function getCreditPackage(packageId) {
  return CREDIT_PACKAGES[packageId] || null;
}

export {
  CREDIT_PACKAGES,
  FREE_WELCOME_CREDITS,
  getCreditPackage,
};
