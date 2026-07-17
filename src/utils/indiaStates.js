const STATE_NAME_TO_CODE = {
  'andaman and nicobar islands': 'AN', 'andaman & nicobar islands': 'AN', 'andaman and nicobar': 'AN',
  'andhra pradesh': 'AP',
  'arunachal pradesh': 'AR',
  'assam': 'AS',
  'bihar': 'BR',
  'chhattisgarh': 'CG', 'chattisgarh': 'CG',
  'chandigarh': 'CH',
  'daman and diu': 'DD', 'daman & diu': 'DD',
  'delhi': 'DL', 'nct of delhi': 'DL', 'new delhi': 'DL',
  'dadra and nagar haveli': 'DN', 'dadra & nagar haveli': 'DN',
  'dadra and nagar haveli and daman and diu': 'DN',
  'goa': 'GA',
  'gujarat': 'GJ',
  'himachal pradesh': 'HP',
  'haryana': 'HR',
  'jharkhand': 'JH',
  'jammu and kashmir': 'JK', 'jammu & kashmir': 'JK',
  'kerala': 'KL',
  'karnataka': 'KT',
  'lakshadweep': 'LD',
  'maharashtra': 'MH',
  'meghalaya': 'ML',
  'manipur': 'MN',
  'madhya pradesh': 'MP',
  'mizoram': 'MZ',
  'nagaland': 'NL',
  'odisha': 'OD', 'orissa': 'OD',
  'punjab': 'PB',
  'puducherry': 'PY', 'pondicherry': 'PY',
  'rajasthan': 'RJ',
  'sikkim': 'SK',
  'tamil nadu': 'TN', 'tamilnadu': 'TN',
  'telangana': 'TS', 'telengana': 'TS',
  'tripura': 'TR',
  'uttarakhand': 'UK', 'uttaranchal': 'UK',
  'uttar pradesh': 'UP',
  'west bengal': 'WB',
};

const CODE_ALIAS = {
  KA: 'KT',
  OR: 'OD',
  TG: 'TS',
  UT: 'UK',
  UA: 'UK',
  PN: 'PB',
  AN: 'AN',
};

export const resolveStateCode = (value) => {
  const n = String(value ?? '').trim().toLowerCase();
  if (!n) return '';
  if (STATE_NAME_TO_CODE[n]) return STATE_NAME_TO_CODE[n];
  const up = n.toUpperCase();
  return CODE_ALIAS[up] || up;
};
