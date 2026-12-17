/* Shared user balance, subscription and currency reader for Social Boost Horizon. */
(function (global) {
  'use strict';
  const CURRENCY_CONFIG = {
    'cm': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇨🇲' }, 'ga': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇬🇦' },
    'cg': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇨🇬' }, 'td': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇹🇩' },
    'cf': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇨🇫' }, 'gq': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇬🇶' },
    'sn': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇸🇳' }, 'ci': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇨🇮' },
    'ml': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇲🇱' }, 'bf': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇧🇫' },
    'bj': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇧🇯' }, 'tg': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇹🇬' },
    'ne': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇳🇪' }, 'gw': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇬🇼' },
    'cd': { code:'CDF', symbol:'FC', rate:4.27, flag:'🇨🇩' }, 'gh': { code:'GHS', symbol:'GH₵', rate:0.024, flag:'🇬🇭' },
    'ng': { code:'NGN', symbol:'₦', rate:2.44, flag:'🇳🇬' }, 'ke': { code:'KES', symbol:'KSh', rate:0.20, flag:'🇰🇪' },
    'ug': { code:'UGX', symbol:'USh', rate:5.64, flag:'🇺🇬' }, 'tz': { code:'TZS', symbol:'TSh', rate:3.81, flag:'🇹🇿' },
    'rw': { code:'RWF', symbol:'FRw', rate:1.98, flag:'🇷🇼' }, 'zm': { code:'ZMW', symbol:'ZK', rate:0.041, flag:'🇿🇲' },
    'mw': { code:'MWK', symbol:'MK', rate:2.67, flag:'🇲🇼' },
    'Cameroun': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇨🇲' }, 'Gabon': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇬🇦' },
    'Congo': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇨🇬' }, 'Congo Brazzaville': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇨🇬' },
    'Tchad': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇹🇩' }, 'Centrafrique': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇨🇫' },
    'Guinée Équatoriale': { code:'XAF', symbol:'FCFA', rate:1, flag:'🇬🇶' }, 'Sénégal': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇸🇳' },
    "Côte d'Ivoire": { code:'XOF', symbol:'FCFA', rate:1, flag:'🇨🇮' }, 'Mali': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇲🇱' },
    'Burkina Faso': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇧🇫' }, 'Bénin': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇧🇯' },
    'Togo': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇹🇬' }, 'Niger': { code:'XOF', symbol:'FCFA', rate:1, flag:'🇳🇪' },
    'RD Congo': { code:'CDF', symbol:'FC', rate:4.27, flag:'🇨🇩' }, 'RDC': { code:'CDF', symbol:'FC', rate:4.27, flag:'🇨🇩' },
    'Ghana': { code:'GHS', symbol:'GH₵', rate:0.024, flag:'🇬🇭' }, 'Nigeria': { code:'NGN', symbol:'₦', rate:2.44, flag:'🇳🇬' },
    'Nigéria': { code:'NGN', symbol:'₦', rate:2.44, flag:'🇳🇬' }, 'Kenya': { code:'KES', symbol:'KSh', rate:0.20, flag:'🇰🇪' },
    'Ouganda': { code:'UGX', symbol:'USh', rate:5.64, flag:'🇺🇬' }, 'Rwanda': { code:'RWF', symbol:'FRw', rate:1.98, flag:'🇷🇼' },
    'Zambie': { code:'ZMW', symbol:'ZK', rate:0.041, flag:'🇿🇲' }
  };
  function read(data) {
    const raw = data && data.balance;
    if (raw === null || raw === undefined || raw === '') return 0;
    const value = Number(raw);
    return Number.isFinite(value) ? value : 0;
  }
  function subscribe(db, userId, onValue, onError) {
    if (!db || !userId || typeof onValue !== 'function') throw new TypeError('SBHBalance.subscribe requires Firestore, a user ID and a callback.');
    return db.collection('users').doc(userId).onSnapshot(snapshot => {
      const exists = snapshot.exists, data = exists ? (snapshot.data() || {}) : null;
      onValue({ exists, data, balance: read(data) });
    }, error => {
      if (typeof onError === 'function') onError(error);
      else console.error('[SBHBalance] Impossible de lire le solde utilisateur:', error);
    });
  }
  function resolveCurrency(countryValue) {
    const raw = String(countryValue || 'Cameroun').trim();
    if (CURRENCY_CONFIG[raw]) return CURRENCY_CONFIG[raw];
    const lower = raw.toLowerCase();
    if (CURRENCY_CONFIG[lower]) return CURRENCY_CONFIG[lower];
    const match = Object.entries(CURRENCY_CONFIG).find(([name]) => name.toLowerCase() === lower);
    return match ? match[1] : CURRENCY_CONFIG.Cameroun;
  }
  function convertFromXAF(value, currency) {
    const config = currency && currency.rate ? currency : resolveCurrency(currency);
    const amount = Number(value);
    return Math.round((Number.isFinite(amount) ? amount : 0) * config.rate);
  }
  function formatCurrency(value, currency) {
    const config = currency && currency.rate ? currency : resolveCurrency(currency);
    return convertFromXAF(value, config).toLocaleString('fr-FR') + ' ' + config.symbol;
  }
  global.SBHBalance = Object.freeze({ read, subscribe, CURRENCY_CONFIG: Object.freeze(CURRENCY_CONFIG), resolveCurrency, convertFromXAF, formatCurrency });
})(window);
