/* Shared balance reader for the dashboard and all order pages. */
(function (global) {
  'use strict';
  function read(data) {
    const raw = data && data.balance;
    if (raw === null || raw === undefined || raw === '') return 0;
    const value = Number(raw);
    return Number.isFinite(value) ? value : 0;
  }
  function subscribe(db, userId, onValue, onError) {
    if (!db || !userId || typeof onValue !== 'function') {
      throw new TypeError('SBHBalance.subscribe requires Firestore, a user ID and a callback.');
    }
    return db.collection('users').doc(userId).onSnapshot((snapshot) => {
      const exists = snapshot.exists;
      const data = exists ? (snapshot.data() || {}) : null;
      onValue({ exists, data, balance: read(data) });
    }, (error) => {
      if (typeof onError === 'function') onError(error);
      else console.error('[SBHBalance] Impossible de lire le solde utilisateur:', error);
    });
  }
  global.SBHBalance = Object.freeze({ read, subscribe });
})(window);
