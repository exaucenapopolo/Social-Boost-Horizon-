const express = require('express');
const cors    = require('cors');
const admin   = require('firebase-admin');
const crypto  = require('crypto');
const orderPricing = require('../order-pricing.cjs');
const { calculateOrderFinancials, getResellerTier, getUtcIsoWeekKey, normalizePricingMode } = orderPricing;

const { sendWelcomeEmail, sendPartnershipEmail, sendAdminUserMessage, sendAdminUserMessages, sendRechargeClaimAdminAlert, sendRechargeClaimDecisionEmail, sendRechargeEmail } = require('./email-service.js');

const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-password', 'X-Api-Key', 'X-Ashtech-Event-Id', 'X-Ashtech-Timestamp', 'X-Ashtech-Signature'],
  exposedHeaders: ['X-Api-Key']
}));
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buffer) => {
    const requestPath = String(req.originalUrl || req.url || '').split('?')[0];
    if (requestPath.includes('/ashtechpay/webhook')) {
      req.rawBody = Buffer.from(buffer);
    }
  },
}));

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

function getTimestampMs(val) {
  if (!val) return 0;
  if (typeof val.toDate === 'function') { try { return val.toDate().getTime(); } catch(_){} }
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return val;
  if (typeof val === 'object' && (val._seconds !== undefined || val.seconds !== undefined)) {
    return Number(val._seconds !== undefined ? val._seconds : val.seconds) * 1000;
  }
  const parsed = new Date(val).getTime();
  return isNaN(parsed) ? 0 : parsed;
}

if (!admin.apps.length) {
  try {
    const privateKey = process.env.FIREBASE_PRIVATE_KEY
      ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
      : undefined;

    if (!process.env.FIREBASE_PROJECT_ID || !process.env.FIREBASE_CLIENT_EMAIL || !privateKey) {
      throw new Error('Variables Firebase manquantes (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY)');
    }

    admin.initializeApp({
      credential: admin.credential.cert({
        projectId:   process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey,
      }),
    });

    console.log('✅ Firebase Admin initialisé');
  } catch (error) {
    console.error('❌ Erreur Firebase :', error.message);
  }
}

const db = admin.firestore();

function addAdminOperationLog(transaction, details = {}) {
  const ref = db.collection('adminOperationLogs').doc();
  transaction.set(ref, {
    type: details.type || 'operation',
    category: details.category || 'autre',
    action: details.action || 'Opération',
    userId: details.userId || null,
    amountXAF: Number(details.amountXAF || 0),
    provider: details.provider || null,
    transactionId: details.transactionId || null,
    status: details.status || 'CONFIRMED',
    balanceBefore: details.balanceBefore == null ? null : Number(details.balanceBefore),
    balanceAfter: details.balanceAfter == null ? null : Number(details.balanceAfter),
    serviceName: details.serviceName || null,
    source: details.source || 'system',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

const SBH_WA_DISPLAY = '+1 (423) 675-2034';
const SBH_WA_LINK    = 'https://wa.me/14236752034';
const SBH_SITE_URL   = 'https://socialboosthorizon.com/';
const SBH_DASHBOARD  = 'https://socialboosthorizon.com/dashboard';

// ═══════════════════════════════════════════════════════════════
// ✅ FIX #1 : Champs de date connus par collection (codés en dur
// pour éviter toute détection hasardeuse)
// ═══════════════════════════════════════════════════════════════
const KNOWN_DATE_FIELD = {
  'commandes': 'date',               // EXO (order-exo.js)
  'autoOrders': 'createdAt',         // MTP, AfriqueBoost, SMMWiz
  'fapshiTransactions': 'createdAt', // Fapshi
  'paymentTransactions': 'createdAt',// NelsiusPay
  'ashtechpayTransactions': 'createdAt', // AshTech Pay
  'transactions': 'createdAt',       // Swychr (create-swychr.js)
  'orders': 'createdAt',
  'orders_automatique': 'createdAt',
  'orders_avancee': 'createdAt',
  'orders_standard_revendeur': 'createdAt',
  'welcomeGiftClaims': 'createdAt',
  'users': 'createdAt',
  'stores': 'createdAt',
  'payments': 'createdAt',
  'rechargements': 'createdAt',
  'recharges': 'createdAt',
  'partnerRequests': 'createdAt',
};

// ═══════════════════════════════════════════════════════════════
// ✅ FIX #2 : Fournisseur connu par collection (évite le bug
// du provider null qui empêchait de calculer la marge EXO)
// ═══════════════════════════════════════════════════════════════
const KNOWN_PROVIDER_BY_COLLECTION = {
  'commandes': 'EXO',                // order-exo.js
  'fapshiTransactions': 'Fapshi',
  'paymentTransactions': 'NelsiusPay',
  'ashtechpayTransactions': 'AshTech Pay',
  'transactions': 'Swychr',          // create-swychr.js
};

function giftNeedsLinkConfirmation(giftType) {
  return giftType === 'likes' || giftType === 'tiktok';
}
function giftPlainLabel(giftType) {
  if (giftType === 'money')  return '25 FCFA crédités sur votre solde';
  if (giftType === 'likes')  return '25 Likes offerts';
  if (giftType === 'tiktok') return '1000 Vues TikTok offertes';
  return 'cadeau de bienvenue';
}
function giftAgeInDays(createdAtValue) {
  const ms = getTimestampMs(createdAtValue);
  if (!ms) return null;
  return Math.max(0, Math.floor((Date.now() - ms) / (24 * 60 * 60 * 1000)));
}
function giftAgeLabel(createdAtValue) {
  const d = giftAgeInDays(createdAtValue);
  if (d === null) return 'récemment';
  if (d === 0) return "aujourd'hui";
  if (d === 1) return 'hier';
  return `il y a ${d} jours`;
}

function localDateKey(date = new Date()) {
  const shifted = new Date(date.getTime() + 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function checkAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'Token manquant' });
  try {
    req.user = await admin.auth().verifyIdToken(authHeader.split(' ')[1]);
    next();
  } catch (error) {
    return res.status(403).json({ success: false, error: 'Token invalide ou expiré' });
  }
}

// Historique utilisateur par requêtes d'égalité simples uniquement.
// Pas de orderBy Firestore et donc pas d'index composite requis.
const WALLET_OWNER_FIELDS = ['userId', 'uid', 'user_id', 'userID', 'customerUid', 'customerId', 'clientId', 'userUid'];
async function getOwnedWalletDocuments(collectionName, uid, perFieldLimit = 150) {
  const collection = db.collection(collectionName);
  const results = await Promise.all(WALLET_OWNER_FIELDS.map(async field => {
    try {
      const snapshot = await collection.where(field, '==', uid).limit(perFieldLimit).get();
      return { ok: true, docs: snapshot.docs };
    } catch (error) {
      console.warn('[Wallet history] ' + collectionName + '.' + field + ':', error.message);
      return { ok: false, docs: [] };
    }
  }));
  const documents = new Map();
  results.forEach(result => result.docs.forEach(doc => {
    const data = doc.data() || {};
    if (WALLET_OWNER_FIELDS.some(field => String(data[field] || '') === String(uid))) documents.set(doc.id, doc);
  }));
  if (documents.size === 0 && results.every(result => !result.ok)) {
    const snapshot = await collection.get();
    snapshot.docs.forEach(doc => {
      const data = doc.data() || {};
      if (WALLET_OWNER_FIELDS.some(field => String(data[field] || '') === String(uid))) documents.set(doc.id, doc);
    });
  }
  return [...documents.values()];
}

app.get('/api/wallet/profile', checkAuth, async (req, res) => {
  try {
    const userDoc = await db.collection('users').doc(req.user.uid).get();
    if (!userDoc.exists) return res.status(404).json({ success: false, error: 'Profil utilisateur introuvable.' });
    const data = userDoc.data() || {};
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ success: true, profile: {
      balance: data.balance == null ? 0 : data.balance,
      referralBalance: data.referralBalance == null ? 0 : data.referralBalance,
      withdrawalBalance: data.withdrawalBalance == null ? 0 : data.withdrawalBalance,
      paymentPhone: data.paymentPhone || '',
      phone: data.phone || '',
      country: data.country || '',
      countryIso: data.countryIso || '',
      countryCode: data.countryCode || '',
      settings: data.settings || {},
      username: data.username || data.name || data.displayName || '',
      email: data.email || req.user.email || ''
    }});
  } catch (error) {
    console.error('[Wallet profile] Lecture:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger votre portefeuille.' });
  }
});

app.put('/api/wallet/payment-phone', checkAuth, async (req, res) => {
  const phone = String(req.body?.paymentPhone || '').replace(/\D/g, '');
  if (!/^\d{9,13}$/.test(phone)) return res.status(400).json({ success: false, error: 'Numéro invalide (9 à 13 chiffres).' });
  try {
    await db.collection('users').doc(req.user.uid).set({ paymentPhone: phone, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    res.set('Cache-Control', 'no-store, private');
    return res.json({ success: true, paymentPhone: phone });
  } catch (error) {
    console.error('[Wallet profile] Enregistrement du numéro:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible d’enregistrer votre numéro de recharge.' });
  }
});

app.get('/api/wallet/payment-history', checkAuth, async (req, res) => {
  const sources = [
    { collection: 'fapshiTransactions', provider: 'fapshi' },
    { collection: 'transactions', provider: 'swychr' },
    { collection: 'paymentTransactions', provider: 'nelsiuspay' },
    { collection: 'ashtechpayTransactions', provider: 'ashtechpay' },
    { collection: 'recharges', provider: 'recharge' },
    { collection: 'rechargements', provider: 'recharge' },
    { collection: 'payments', provider: 'recharge' }
  ];
  try {
    const groups = await Promise.all(sources.map(async source => {
      const docs = await getOwnedWalletDocuments(source.collection, req.user.uid);
      return docs.map(doc => {
        const data = doc.data() || {};
        const createdAt = data.createdAt || data.dateInitiated || data.created_at || data.dateCreated || data.timestamp || data.date || data.paidAt || null;
        return { id: doc.id, collectionName: source.collection, providerKey: source.provider, ...data, createdAtMs: getTimestampMs(createdAt) };
      });
    }));
    const activities = groups.flat().sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ success: true, activities, total: activities.length });
  } catch (error) {
    console.error('[Wallet history] Lecture unifiée:', error.stack || error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger les activités récentes.' });
  }
});

app.get('/api/fapshi/history', checkAuth, async (req, res) => {
  try {
    const docs = await getOwnedWalletDocuments('fapshiTransactions', req.user.uid);
    const transactions = docs.map(doc => {
      const data = doc.data() || {};
      return { id: doc.id, ...data, createdAtMs: getTimestampMs(data.dateInitiated || data.createdAt || data.date) };
    }).sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ success: true, transactions, total: transactions.length });
  } catch (error) {
    console.error('[Fapshi] Historique utilisateur:', error.stack || error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger votre historique de paiement.' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

app.post('/api/wallet/transfer-referral', checkAuth, async (req, res) => {
  const uid = req.user.uid;
  const target = String(req.body?.target || '').trim();
  if (!['main', 'withdrawal'].includes(target)) {
    return res.status(400).json({ success: false, error: 'Destination de transfert invalide.' });
  }
  try {
    let transferredAmount = 0;
    let balanceAfter = 0;
    await db.runTransaction(async transaction => {
      const userRef = db.collection('users').doc(uid);
      const userDoc = await transaction.get(userRef);
      if (!userDoc.exists) throw new Error('Compte utilisateur introuvable.');
      const data = userDoc.data() || {};
      const referralBalance = Math.floor(Number(data.referralBalance || 0));
      if (!Number.isSafeInteger(referralBalance) || referralBalance <= 0) throw new Error('Aucun solde de parrainage à transférer.');
      transferredAmount = referralBalance;
      if (target === 'main') {
        const balanceBefore = Math.floor(Number(data.balance || 0));
        balanceAfter = balanceBefore + referralBalance;
        transaction.update(userRef, { balance: balanceAfter, referralBalance: 0 });
        addAdminOperationLog(transaction, {
          type: 'referral_transfer', category: 'parrainage',
          action: 'Transfert du solde de parrainage vers le solde principal',
          userId: uid, amountXAF: referralBalance, signedAmountXAF: referralBalance,
          balanceBefore, balanceAfter, status: 'CONFIRMED', source: 'wallet-api'
        });
      } else {
        balanceAfter = Math.floor(Number(data.withdrawalBalance || 0)) + referralBalance;
        transaction.update(userRef, { withdrawalBalance: balanceAfter, referralBalance: 0 });
      }
      const transactionRef = db.collection('fapshiTransactions').doc();
      transaction.set(transactionRef, {
        userId: uid,
        date: admin.firestore.FieldValue.serverTimestamp(),
        type: 'Transfert',
        label: target === 'main' ? 'Transfert vers solde principal' : 'Transfert vers solde de retrait',
        amount: transferredAmount,
        target,
        status: 'success',
        source: 'wallet-api',
      });
    });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ success: true, transferredAmount, target, balanceAfter });
  } catch (error) {
    const message = String(error?.message || 'Transfert impossible.');
    console.error('[Wallet transfer] Échec:', error);
    return res.status(400).json({ success: false, error: message });
  }
});

app.get('/api/user/favorites', checkAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const preferenceRef = db.collection('userPreferences').doc(uid);
    const [preferenceDoc, userDoc] = await Promise.all([preferenceRef.get(), db.collection('users').doc(uid).get()]);
    const stored = preferenceDoc.exists ? preferenceDoc.data()?.favoriteServices : (userDoc.exists ? userDoc.data()?.favoriteServices : []);
    const favoriteServices = Array.isArray(stored)
      ? [...new Set(stored.map(value => String(value || '').trim()).filter(Boolean))].slice(0, 1000)
      : [];
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ success: true, favoriteServices });
  } catch (error) {
    console.error('[Favorites] Lecture impossible:', error?.message || error);
    return res.status(500).json({ success: false, error: 'Impossible de charger vos favoris.' });
  }
});

app.put('/api/user/favorites', checkAuth, async (req, res) => {
  try {
    const incoming = req.body?.favoriteServices;
    if (!Array.isArray(incoming)) return res.status(400).json({ success: false, error: 'La liste des favoris est invalide.' });
    const favoriteServices = [...new Set(incoming.map(value => String(value || '').trim()).filter(value => value && value.length <= 120))].slice(0, 1000);
    await db.collection('userPreferences').doc(req.user.uid).set({
      favoriteServices, updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    return res.json({ success: true, favoriteServices });
  } catch (error) {
    console.error('[Favorites] Enregistrement impossible:', error?.message || error);
    return res.status(500).json({ success: false, error: 'Impossible d’enregistrer vos favoris pour le moment.' });
  }
});



const PUBLIC_STANDARD_HISTORY_COLLECTIONS = ['commandes', 'orders_standard_revendeur', 'orders'];
const PUBLIC_STANDARD_HISTORY_OWNER_FIELDS = [
  'userId', 'uid', 'user_id', 'userID', 'customerUid', 'customerId', 'clientId', 'userUid',
  'ownerId', 'ownerUid', 'buyerId', 'buyerUid', 'clientUid', 'creatorId', 'createdBy'
];

app.get('/api/user/standard-order-history', checkAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  try {
    const uid = String(req.user.uid || '');
    if (!uid) return res.status(401).json({ success: false, error: 'Session utilisateur invalide.' });

    const collectionResults = await Promise.all(PUBLIC_STANDARD_HISTORY_COLLECTIONS.map(async (collectionName) => {
      const fieldResults = await Promise.all(PUBLIC_STANDARD_HISTORY_OWNER_FIELDS.map(async (field) => {
        try {
          const snapshot = await db.collection(collectionName).where(field, '==', uid).limit(500).get();
          return { ok: true, docs: snapshot.docs };
        } catch (error) {
          console.warn('[Standard order history] ' + collectionName + '.' + field + ':', error.message);
          return { ok: false, docs: [] };
        }
      }));
      return { collectionName, fieldResults };
    }));

    const successfulQueries = collectionResults.reduce((total, item) =>
      total + item.fieldResults.filter(result => result.ok).length, 0);
    const failedQueries = collectionResults.reduce((total, item) =>
      total + item.fieldResults.filter(result => !result.ok).length, 0);
    if (!successfulQueries) {
      return res.status(503).json({ success: false, error: 'Impossible de consulter votre historique pour le moment.' });
    }

    const documents = [];
    collectionResults.forEach(({ collectionName, fieldResults }) => {
      const byId = new Map();
      fieldResults.forEach(result => result.docs.forEach(doc => byId.set(doc.id, doc)));
      byId.forEach(doc => documents.push({ collectionName, doc }));
    });

    // Ne jamais présenter un historique vide si des lectures Firestore ont échoué :
    // les filtres de compatibilité peuvent réussir alors que la requête canonique
    // (commandes.userId) ou une archive n'a pas pu être lue.
    if (failedQueries > 0 && documents.length === 0) {
      console.error('[Standard order history] Lecture incomplète sans résultat.', {
        successfulQueries,
        failedQueries,
        uidSuffix: uid.slice(-6),
      });
      return res.status(503).json({
        success: false,
        partial: true,
        error: 'Votre historique n’a pas pu être lu complètement. Aucun compteur n’a été remis à zéro. Veuillez réessayer.'
      });
    }

    const ordersByReference = new Map();
    for (const item of documents) {
      const raw = item.doc.data() || {};
      const belongsToUser = PUBLIC_STANDARD_HISTORY_OWNER_FIELDS.some(field =>
        String(raw[field] == null ? '' : raw[field]) === uid);
      if (!belongsToUser) continue;

      const reference = String(raw.orderId || raw.order_id || raw.reference || raw.numeroCommande ||
        (item.collectionName + ':' + item.doc.id));
      if (ordersByReference.has(reference)) continue;

      const dateValue = raw.createdAt || raw.date || raw.created_at || raw.timestamp || raw.dateCreated || raw.paidAt || null;
      const dateMs = getTimestampMs(dateValue);
      const quantity = Number(raw.quantity ?? raw.qty ?? raw.quantite ?? raw.orderQuantity ?? 0) || 0;
      const amount = Number(raw.totalCost ?? raw.finalCost ?? raw.cost ?? raw.originalPrice ??
        raw.amountPaid ?? raw.amount ?? raw.totalPrice ?? raw.priceXAF ?? raw.price ?? 0) || 0;

      ordersByReference.set(reference, {
        ...raw,
        id: item.collectionName === 'commandes' ? item.doc.id : item.collectionName + '__' + item.doc.id,
        orderId: raw.orderId || raw.order_id || raw.reference || null,
        serviceName: raw.serviceName || raw.service_name || raw.service || raw.nomService || raw.name || 'Service',
        platform: raw.platform || raw.socialNetwork || raw.network || '',
        link: raw.link || raw.url || raw.target || '',
        quantity,
        cost: amount,
        totalCost: raw.totalCost != null ? raw.totalCost : undefined,
        status: raw.status || raw.orderStatus || raw.state || 'En attente',
        createdAt: dateMs ? new Date(dateMs).toISOString() : null,
        exoOrderId: raw.exoOrderId || raw.providerOrderId || raw.provider_order_id || raw.apiOrderId || raw.supplierOrderId || null,
        exoRemains: raw.exoRemains ?? raw.providerRemains ?? raw.remains ?? raw.remaining ?? quantity,
        startCount: raw.startCount ?? raw.providerStartCount ?? raw.start_count ?? 0,
        contact: raw.contact || raw.contactInfo || raw.contact_info || '',
        comments: raw.comments || raw.customComments || raw.commentaires || raw.commentaires_personnalises || '',
        isRefunded: Boolean(raw.isRefunded ?? raw.refunded ?? false),
        refundAmount: Number(raw.refundAmount ?? raw.refundedAmount ?? 0) || 0,
        isResellerOrder: Boolean(raw.isResellerOrder ?? raw.isReseller ?? raw.resellerOrder ??
          /revendeur|reseller/i.test(String(raw.orderType || raw.type || raw.source || ''))),
        sourceCollection: item.collectionName,
      });
    }

    const orders = [...ordersByReference.values()].sort((a, b) =>
      getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt));
    return res.json({ success: true, orders, total: orders.length, partial: failedQueries > 0 });
  } catch (error) {
    console.error('[Standard order history] Lecture impossible:', error);
    return res.status(500).json({ success: false, error: 'Une erreur est survenue pendant le chargement de votre historique.' });
  }
});

let _publicPriceCatalogCache = null;
let _publicPriceCatalogCacheExpiresAt = 0;
let _publicPriceCatalogInFlight = null;

function getPublicCatalogArray(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value && value.services)) return value.services;
  return [];
}

function normalizePublicPriceService(service, mode, fxRate, multiplier) {
  const idValue = service && (service.service ?? service.id);
  const name = String(service && (service.name || service.service_name) || '').trim();
  const rate = Number(service && service.rate);
  if (idValue == null || !name || !Number.isFinite(rate) || rate <= 0) return null;

  const type = String(service.type || '').toLowerCase();
  const isPackage = type.includes('package');
  const isPerUnit = mode === 'standard' && (
    type.includes('per unit') || type.includes('per one') || type.includes('per 1')
  );
  let priceXAF;
  if (mode === 'standard') {
    priceXAF = Math.round(Math.round(rate * fxRate) * multiplier);
  } else {
    priceXAF = Math.round(rate * fxRate * multiplier);
  }
  if (!Number.isSafeInteger(priceXAF) || priceXAF <= 0) return null;

  const minimum = Math.max(1, Number.parseInt(service.min, 10) || 1);
  const maximumRaw = Number.parseInt(service.max, 10) || 1000000;
  const maximum = isPackage ? 1 : Math.max(minimum, maximumRaw);
  const id = mode === 'automatic' ? 'mtp:' + String(idValue) : String(idValue);
  return {
    id,
    name,
    platform: detectPlatformName(name, String(service.category || '')),
    category: String(service.category || ''),
    priceXAF,
    min: isPackage ? 1 : minimum,
    max: maximum,
    pricingMode: isPackage ? 'package' : (isPerUnit ? 'per_unit' : 'per_1000'),
    isCustomComments: type.includes('custom comments'),
  };
}

async function buildPublicPriceCatalog() {
  const exoFxRate = Number(process.env.EXO_USD_TO_XAF) || 650;
  const exoMultiplier = Number(process.env.EXO_PROFIT_MULTIPLIER) || 1.51;
  const [exoResult, mtpResult, advancedResult] = await Promise.allSettled([
    callExo({ action: 'services' }),
    callMTP({ action: 'services' }),
    callAfriqueBoost({ action: 'services' }),
  ]);

  const exoRaw = exoResult.status === 'fulfilled' ? getPublicCatalogArray(exoResult.value) : [];
  const mtpRaw = mtpResult.status === 'fulfilled' ? getPublicCatalogArray(mtpResult.value) : [];
  const advancedRaw = advancedResult.status === 'fulfilled' ? getPublicCatalogArray(advancedResult.value) : [];

  const standardServices = exoRaw.map(item =>
    normalizePublicPriceService(item, 'standard', exoFxRate, exoMultiplier)).filter(Boolean);
  const automaticServices = mtpRaw.map(item =>
    normalizePublicPriceService(item, 'automatic', 650, MTP_MULTIPLIER)).filter(Boolean);
  const advancedServices = advancedRaw.map(item =>
    normalizePublicPriceService(item, 'advanced', 1, AFB_MULTIPLIER)).filter(Boolean);

  const paths = {
    standard: standardServices,
    reseller: standardServices,
    automatic: automaticServices,
    advanced: advancedServices,
  };
  const unavailableModes = Object.keys(paths).filter(key => !paths[key].length);
  const totalServices = standardServices.length + automaticServices.length + advancedServices.length;
  if (!totalServices) throw new Error('Aucun catalogue de services n’est actuellement disponible.');

  return { paths, unavailableModes, updatedAt: new Date().toISOString() };
}

app.get('/api/price-simulator/catalog', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  try {
    let catalog;
    if (_publicPriceCatalogCache && Date.now() < _publicPriceCatalogCacheExpiresAt) {
      catalog = _publicPriceCatalogCache;
    } else {
      if (!_publicPriceCatalogInFlight) {
        _publicPriceCatalogInFlight = buildPublicPriceCatalog()
          .then(value => {
            _publicPriceCatalogCache = value;
            _publicPriceCatalogCacheExpiresAt = Date.now() + 60000;
            return value;
          })
          .finally(() => { _publicPriceCatalogInFlight = null; });
      }
      catalog = await _publicPriceCatalogInFlight;
    }

    let resellerDiscountRate = 0;
    let resellerOrderCount = 0;
    let resellerLevel = 'Initial';
    let personalizedDiscount = false;
    const authorization = String(req.headers.authorization || '');
    if (authorization.startsWith('Bearer ')) {
      try {
        const decoded = await admin.auth().verifyIdToken(authorization.slice(7));
        const userSnapshot = await db.collection('users').doc(decoded.uid).get();
        const userData = userSnapshot.exists ? userSnapshot.data() || {} : {};
        if (userData.isReseller === true) {
          const storedCount = Number(userData.resellerOrderCount);
          if (Number.isSafeInteger(storedCount) && storedCount >= 0) {
            resellerOrderCount = storedCount;
          } else {
            const history = await db.collection('commandes').where('userId', '==', decoded.uid).get();
            resellerOrderCount = history.docs.filter(doc => {
              const row = doc.data() || {};
              return row.isResellerOrder === true || /reseller|revendeur/i.test(String(row.orderType || row.type || ''));
            }).length;
          }
          const tier = getResellerTier(resellerOrderCount);
          resellerDiscountRate = tier.discountRate;
          resellerLevel = tier.level;
          personalizedDiscount = true;
        }
      } catch (authError) {
        console.warn('[Price simulator] Remise personnalisée non disponible:', authError.message);
      }
    }

    return res.json({
      success: true,
      ...catalog,
      resellerDiscountRate,
      resellerLevel,
      resellerOrderCount,
      personalizedDiscount,
    });
  } catch (error) {
    console.error('[Price simulator] Catalogue public indisponible:', error);
    return res.status(503).json({
      success: false,
      error: 'Le catalogue des tarifs est momentanément indisponible. Réessayez dans quelques instants.',
    });
  }
});


const AVAILABILITY_CATALOG = Object.freeze({
  payment_card: { type: 'payment', label: 'Carte bancaire / PayPal', page: 'paiement-carte.html', message: 'Le paiement par carte bancaire et PayPal est temporairement en maintenance.' },
  payment_cameroon: { type: 'payment', label: 'Mobile Money Cameroun', page: 'fonds.html', message: 'Le paiement Mobile Money au Cameroun est temporairement en maintenance.' },
  payment_africa: { type: 'payment', label: 'Mobile Money autres pays africains', page: 'paid.html', message: 'Le paiement Mobile Money international est temporairement en maintenance.' },
  payment_ashtech: { type: 'payment', label: 'Paiement Afrique & cryptomonnaie', page: 'ashtechpay.html', message: 'Le paiement Afrique & cryptomonnaie est temporairement en maintenance.' },
  order_standard: { type: 'order', label: 'Commande Standard', page: 'commander.html', message: 'Les commandes Standard sont temporairement en maintenance.' },
  order_automatic: { type: 'order', label: 'Commande Automatique', page: 'commande-automatique.html', message: 'Les commandes Automatiques sont temporairement en maintenance.' },
  order_reseller: { type: 'order', label: 'Commande Revendeur', page: 'commande-revendeur.html', message: 'Les commandes Revendeur sont temporairement en maintenance.' },
  order_advanced: { type: 'order', label: 'Commande Avancée', page: 'commande-avancee.html', message: 'Les commandes Avancées sont temporairement en maintenance.' },
});

const AVAILABILITY_SETTINGS_REF = () => db.collection('platformSettings').doc('availability');
function normalizeAvailabilitySettings(raw = {}) {
  const source = raw.items && typeof raw.items === 'object' ? raw.items : {};
  const items = {};
  for (const [key, definition] of Object.entries(AVAILABILITY_CATALOG)) {
    const saved = source[key] && typeof source[key] === 'object' ? source[key] : {};
    const customMessage = typeof saved.message === 'string' ? saved.message.trim().slice(0, 180) : '';
    items[key] = {
      key,
      type: definition.type,
      label: definition.label,
      page: definition.page,
      enabled: saved.enabled !== false,
      message: customMessage || definition.message,
      blockedCountries: Array.isArray(saved.blockedCountries) ? [...new Set(saved.blockedCountries.map(code => String(code || '').trim().toUpperCase()).filter(code => /^[A-Z]{2}$/.test(code)))] : [],
      blockedOperators: saved.blockedOperators && typeof saved.blockedOperators === 'object' ? saved.blockedOperators : {},
      countryMethods: saved.countryMethods && typeof saved.countryMethods === 'object' ? saved.countryMethods : {},
    };
  }
  return items;
}

async function readAvailabilitySettings() {
  const snap = await AVAILABILITY_SETTINGS_REF().get();
  return normalizeAvailabilitySettings(snap.exists ? snap.data() : {});
}

app.get('/api/availability', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  try {
    const items = await readAvailabilitySettings();
    return res.json({ success: true, items });
  } catch (error) {
    console.error('[Availability] Lecture publique impossible:', error.message);
    return res.status(503).json({ success: false, error: 'Les informations de disponibilité sont momentanément indisponibles.' });
  }
});



const AVAILABILITY_API_GATES = Object.freeze({
  '/api/create-fapshi-checkout': 'payment_cameroon',
  '/api/nelsiuspay/checkout': 'payment_card',
  '/api/ashtechpay/checkout': 'payment_ashtech',
  '/api/create-swychr': 'payment_africa',
  '/api/mtp/order': 'order_automatic',
  '/api/afriqueboost/order': 'order_advanced',
});

app.use(async (req, res, next) => {
  if (req.method !== 'POST') return next();
  const key = AVAILABILITY_API_GATES[req.path];
  if (!key) return next();
  try {
    const items = await readAvailabilitySettings();
    const item = items[key];
    if (!item) {
      return res.status(503).json({ success: false, unavailable: true, error: 'Impossible de vérifier la disponibilité de ce service pour le moment.' });
    }
    if (item.enabled === false) {
      return res.status(503).json({ success: false, unavailable: true, error: item.message || 'Ce service est temporairement en maintenance.' });
    }
    const countryCode = String(req.body?.countryCode || req.body?.country || req.body?.country_code || (key === 'payment_cameroon' ? 'CM' : '')).trim().toUpperCase();
    const operator = String(req.body?.operator || req.body?.paymentMethod || '').trim();
    if (countryCode && (item.blockedCountries || []).includes(countryCode)) {
      return res.status(503).json({ success: false, unavailable: true, countryUnavailable: true, error: 'Ce moyen de paiement est temporairement indisponible dans ce pays.' });
    }
    if (countryCode && operator && Array.isArray(item.blockedOperators?.[countryCode]) && item.blockedOperators[countryCode].includes(operator)) {
      return res.status(503).json({ success: false, unavailable: true, operatorUnavailable: true, error: 'Cet opérateur est temporairement indisponible dans votre pays.' });
    }
    if (countryCode && operator && Array.isArray(item.countryMethods?.[countryCode]) && !item.countryMethods[countryCode].includes(operator)) {
      return res.status(503).json({ success: false, unavailable: true, error: 'Ce moyen de paiement n’est pas activé dans votre pays.' });
    }
    if (countryCode && Array.isArray(item.countryMethods?.[countryCode]) && item.countryMethods[countryCode].length === 0) {
      return res.status(503).json({ success: false, unavailable: true, error: 'Aucun moyen de paiement n’est activé dans ce pays.' });
    }
  } catch (error) {
    console.error('[Availability] Vérification serveur impossible:', error?.message || error);
    return res.status(503).json({ success: false, unavailable: true, error: 'Impossible de vérifier la disponibilité du service. Réessayez dans quelques instants.' });
  }
  return next();
});

const MTP_API_URL    = 'https://morethanpanel.com/api/v2';
const MTP_USD_TO_XAF = 650;
const MTP_MULTIPLIER = 2.5;

const EXO_API_URL    = 'https://exosupplier.com/api/v2';
const EXO_USD_TO_XAF = 650;
const EXO_MULTIPLIER = 1.51;

const AFRIQUEBOOST_API_URL = 'https://afriqueboost.com/api/v2';
const AFB_MULTIPLIER       = 2.5;

function detectPlatformName(serviceName, link) {
  const n = ((serviceName || '') + ' ' + (link || '')).toLowerCase();
  if (n.includes('instagram')) return 'Instagram';
  if (n.includes('facebook') || n.includes('fb.com')) return 'Facebook';
  if (n.includes('tiktok')) return 'TikTok';
  if (n.includes('youtube') || n.includes('youtu.be')) return 'YouTube';
  if (n.includes('twitter') || n.includes('x.com')) return 'X (Twitter)';
  if (n.includes('telegram') || n.includes('t.me')) return 'Telegram';
  if (n.includes('whatsapp')) return 'WhatsApp';
  if (n.includes('linkedin')) return 'LinkedIn';
  if (n.includes('spotify')) return 'Spotify';
  if (n.includes('twitch')) return 'Twitch';
  if (n.includes('discord')) return 'Discord';
  if (n.includes('snapchat')) return 'Snapchat';
  if (n.includes('pinterest')) return 'Pinterest';
  if (n.includes('soundcloud')) return 'SoundCloud';
  if (n.includes('threads')) return 'Threads';
  if (n.includes('reddit')) return 'Reddit';
  if (n.includes('google')) return 'Google';
  if (n.includes('netflix')) return 'Netflix';
  if (n.includes('free fire') || n.includes('freefire')) return 'Free Fire';
  if (n.includes('kick')) return 'Kick';
  return 'Autre';
}

const MTP_STATUS_MAP = {
  'Pending':     'En attente',
  'In progress': 'En cours',
  'Processing':  'En cours',
  'Completed':   'Terminé',
  'Partial':     'Partiel',
  'Canceled':    'Annulé',
};

async function callMTP(params) {
  if (!process.env.MORETHANPANEL_API_KEY) throw new Error('MORETHANPANEL_API_KEY non définie.');
  const body = new URLSearchParams({ key: process.env.MORETHANPANEL_API_KEY, ...params });
  const res  = await fetch(MTP_API_URL, {
    method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  if (!res.ok) throw new Error(`MTP HTTP ${res.status}`);
  return res.json();
}

async function callExo(params) {
  if (!process.env.EXO_API_KEY) throw new Error('EXO_API_KEY manquante');
  const body = new URLSearchParams({ key: process.env.EXO_API_KEY, ...params });
  const res = await fetch(EXO_API_URL, {
    method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  if (!res.ok) throw new Error(`EXO HTTP ${res.status}`);
  return res.json();
}

async function callAfriqueBoost(params) {
  if (!process.env.ADVANCED_PROVIDER_API_KEY) throw new Error('ADVANCED_PROVIDER_API_KEY non définie.');
  const body = new URLSearchParams({ key: process.env.ADVANCED_PROVIDER_API_KEY, ...params });
  const res  = await fetch(AFRIQUEBOOST_API_URL, {
    method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  if (!res.ok) throw new Error(`AfriqueBoost HTTP ${res.status}`);
  return res.json();
}

let _mtpServicesCache     = null;
let _mtpServicesCacheTime = 0;
const MTP_CACHE_TTL = 60 * 1000;

app.get('/api/mtp/services', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  try {
    const now = Date.now();
    if (_mtpServicesCache && (now - _mtpServicesCacheTime) < MTP_CACHE_TTL) {
      return res.json({ success: true, services: _mtpServicesCache, cached: true });
    }
    const rawServices = await callMTP({ action: 'services' });
    if (!Array.isArray(rawServices)) return res.status(500).json({ success: false, error: 'Réponse MTP invalide' });
    const services = rawServices.map(s => {
      const rate    = parseFloat(s.rate) || 0;
      const priceXAF = Math.round(rate * MTP_USD_TO_XAF * MTP_MULTIPLIER);
      return {
        id: parseInt(s.service), name: s.name, category: s.category || '', type: s.type || '',
        min: parseInt(s.min), max: parseInt(s.max), rate, priceXAF,
        refill: s.refill === true || s.refill === 'true', cancel: s.cancel === true || s.cancel === 'true',
        desc: s.description || null,
      };
    });
    _mtpServicesCache = services; _mtpServicesCacheTime = now;
    res.json({ success: true, services });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/mtp/order', checkAuth, async (req, res) => {
  const { serviceId, link, quantity, comments } = req.body;
  const uid = req.user.uid;
  if (!serviceId || !link) return res.status(400).json({ success: false, error: 'serviceId et link sont requis.' });
  try {
    const hasFreshMtpCache = Array.isArray(_mtpServicesCache) && Date.now() - _mtpServicesCacheTime < MTP_CACHE_TTL;
    const allServices = hasFreshMtpCache ? _mtpServicesCache : await callMTP({ action: 'services' });
    if (!Array.isArray(allServices)) return res.status(503).json({ success: false, error: 'Le catalogue des services est momentanément indisponible. Réessayez.' });

    const service = allServices.find(s => parseInt(s.service || s.id, 10) === parseInt(serviceId, 10));
    if (!service) return res.status(400).json({ success: false, error: 'Service introuvable ou expiré. Actualisez la liste des services.' });
    const rate = Number.parseFloat(service.rate);
    if (!Number.isFinite(rate) || rate <= 0) return res.status(503).json({ success: false, error: 'Le tarif de ce service n’est pas disponible. Actualisez la liste des services.' });
    const pricingMode = normalizePricingMode(service.type || 'default');
    const isPackage = pricingMode === 'package';
    const qty = isPackage ? 1 : Number(quantity);
    const minQty = Math.max(1, Number.parseInt(service.min, 10) || 1);
    const maxQty = Number.parseInt(service.max, 10) || 0;
    if (pricingMode !== 'package' && (!Number.isSafeInteger(qty) || qty < minQty || (maxQty > 0 && qty > maxQty))) {
      const limitText = 'Quantité invalide. Minimum : ' + minQty + (maxQty > 0 ? ' — Maximum : ' + maxQty : '') + '.';
      return res.status(400).json({ success: false, error: limitText });
    }
    const orderFinancials = calculateOrderFinancials({
      rate, exchangeRate: MTP_USD_TO_XAF, multiplier: MTP_MULTIPLIER,
      quantity: qty, pricingMode, discountRate: 0,
    });
    const cost = orderFinancials.finalPriceXAF;
    const providerCostXAF = orderFinancials.providerCostXAF;
    const estimatedProfitXAF = orderFinancials.estimatedProfitXAF;

    const userDoc = await db.collection('users').doc(uid).get();
    if (!userDoc.exists) return res.status(404).json({ success: false, error: 'Utilisateur introuvable.' });

    const currentBalance = userDoc.data().balance || 0;
    if (currentBalance < cost) {
      return res.status(400).json({
        success: false, error: `Solde insuffisant. Requis : ${cost.toLocaleString('fr-FR')} FCFA — Disponible : ${currentBalance.toLocaleString('fr-FR')} FCFA`,
      });
    }

    const orderParams = { action: 'add', service: serviceId, link };
    if (!isPackage) orderParams.quantity = qty;
    if (comments) orderParams.comments = comments;
    const orderResult = await callMTP(orderParams);
    if (!orderResult || typeof orderResult !== 'object') return res.status(502).json({ success: false, error: 'Réponse invalide du fournisseur. Consultez votre historique avant de réessayer.' });
    if (orderResult.error) return res.status(502).json({ success: false, error: 'Le fournisseur a refusé cette commande : ' + String(orderResult.error).slice(0, 220) });
    if (orderResult.order === undefined || orderResult.order === null || orderResult.order === '') return res.status(502).json({ success: false, error: 'La commande n’a pas été confirmée. Consultez votre historique avant de réessayer.' });

    let finalOrderId, newBalance;
    await db.runTransaction(async (transaction) => {
      const counterRef = db.collection('counters').doc('autoOrders');
      const freshUserRef = db.collection('users').doc(uid);

      const counterDoc = await transaction.get(counterRef);
      const freshUserDoc = await transaction.get(freshUserRef);

      const freshBalance = freshUserDoc.exists ? Number(freshUserDoc.data()?.balance || 0) : 0;
      if (!freshUserDoc.exists || freshBalance < cost) throw new Error('Solde insuffisant (vérifié pendant le traitement).');

      const nextId = ((counterDoc.exists ? counterDoc.data().lastId : 0) || 0) + 1;
      finalOrderId = `SBH-AUTO-${nextId}`;
      newBalance = freshBalance - cost;
      const platform = detectPlatformName(service.name || '', link);

      transaction.set(counterRef, { lastId: nextId }, { merge: true });
      transaction.update(freshUserRef, {
        balance: newBalance,
        totalOrders: admin.firestore.FieldValue.increment(1),
        totalSpent: admin.firestore.FieldValue.increment(cost),
        adminOrderCount: admin.firestore.FieldValue.increment(1),
        adminTotalSpent: admin.firestore.FieldValue.increment(cost),
        adminTotalProfit: admin.firestore.FieldValue.increment(estimatedProfitXAF),
        adminLastOrderAt: admin.firestore.FieldValue.serverTimestamp(),
        adminLastOrderAtMs: Date.now(),
      });

      const orderRef = db.collection('autoOrders').doc();
      transaction.set(orderRef, {
        orderId: finalOrderId, userId: uid, provider: 'mtp', providerOrderId: orderResult.order,
        serviceId: parseInt(serviceId), serviceName: service.name, platform, link,
        priceXAF: cost, ...orderFinancials, comments: comments || '',
        status: 'En attente', createdAt: admin.firestore.FieldValue.serverTimestamp(),
        providerStartCount: 0, providerRemains: qty, refunded: false, refundedAmount: 0,
      });
      addAdminOperationLog(transaction, { type: 'order_debit', category: 'commande', action: 'Commande passée', userId: uid, amountXAF: cost, provider: 'MTP', transactionId: finalOrderId, status: 'CONFIRMED', balanceBefore: freshBalance, balanceAfter: newBalance, serviceName: service.name, source: 'order-api' });
    });
    res.json({ success: true, orderId: finalOrderId, newBalance });
  } catch (error) {
    const message = String(error?.message || '');
    console.error('[MTP order] Erreur de traitement:', error);
    if (message.toLowerCase().includes('insuffisant')) return res.status(400).json({ success: false, error: message });
    return res.status(500).json({ success: false, error: 'Impossible de confirmer la commande. Consultez d’abord « Mes commandes auto » avant de réessayer.' });
  }
});

app.get('/api/mtp/user-orders', checkAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const uid = req.user.uid;
    const snapshot = await db.collection('autoOrders').where('userId', '==', uid).get();
    let orders = snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id, orderId: data.orderId, provider: data.provider || 'mtp', providerOrderId: data.providerOrderId,
        serviceId: data.serviceId, serviceName: data.serviceName || 'Service automatique', platform: data.platform || '',
        link: data.link || '', quantity: data.quantity || 0, comments: data.comments || '', priceXAF: data.priceXAF || 0, status: data.status || 'En attente',
        createdAt: data.createdAt, providerStartCount: data.providerStartCount || 0,
        providerRemains: data.providerRemains !== undefined ? data.providerRemains : (data.quantity || 0),
        refunded: data.refunded || false, refundedAmount: data.refundedAmount || 0, lastChecked: data.lastChecked || null,
      };
    });
    orders.sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt));
    if (orders.length > 50) orders = orders.slice(0, 50);
    res.json({ success: true, orders });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/mtp/order-status/:orderId', checkAuth, async (req, res) => {
  const { orderId } = req.params;
  const uid = req.user.uid;
  try {
    const snapshot = await db.collection('autoOrders').where('orderId', '==', orderId).limit(1).get();
    if (snapshot.empty) return res.status(404).json({ success: false, error: 'Commande introuvable.' });

    const orderDoc = snapshot.docs[0];
    const orderData = orderDoc.data();
    if (orderData.userId !== uid) return res.status(403).json({ success: false, error: 'Accès refusé.' });

    const statusResult = await callMTP({ action: 'status', order: orderData.providerOrderId });

    if (statusResult.error) return res.status(400).json({ success: false, error: 'Erreur: ' + statusResult.error });

    const newStatus = MTP_STATUS_MAP[statusResult.status] || statusResult.status || 'En attente';
    const startCount = parseInt(statusResult.start_count) || 0;
    const remains = parseInt(statusResult.remains) || 0;

    let refundAmount = 0;
    let isRefunded = orderData.refunded || false;

    if (!isRefunded && (newStatus === 'Annulé' || newStatus === 'Canceled' || newStatus === 'Partiel' || newStatus === 'Partial')) {
      let totalCost = orderData.priceXAF || 0;
      if (newStatus === 'Partiel' || newStatus === 'Partial') {
        const qty = orderData.quantity || 1;
        const rem = remains !== undefined ? remains : qty;
        refundAmount = Math.round((rem / qty) * totalCost);
      } else {
        refundAmount = totalCost;
      }

      if (refundAmount > 0) {
        await db.runTransaction(async (t) => {
          const freshOrder = await t.get(orderDoc.ref);
          if (freshOrder.data().refunded) return;

          const userRef = db.collection('users').doc(uid);
          const userDoc = await t.get(userRef);
          const bal = userDoc.exists ? (userDoc.data().balance || 0) : 0;

          t.update(userRef, { balance: bal + refundAmount });
          addAdminOperationLog(t, { type: 'order_refund', category: 'remboursement', action: 'Remboursement de commande', userId: uid, amountXAF: refundAmount, provider: 'MTP', transactionId: orderData.orderId || orderId, status: 'CONFIRMED', balanceBefore: bal, balanceAfter: bal + refundAmount, source: 'order-status' });
          t.update(orderDoc.ref, {
            status: newStatus, providerStartCount: startCount, providerRemains: remains,
            refunded: true, refundedAmount: refundAmount, lastChecked: admin.firestore.FieldValue.serverTimestamp()
          });
        });
        isRefunded = true;
      }
    } else {
      await orderDoc.ref.update({
        status: newStatus, providerStartCount: startCount, providerRemains: remains,
        lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    res.json({ success: true, status: newStatus, providerStatus: statusResult.status, startCount, remains, refunded: isRefunded, refundAmount });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/mtp/refill', checkAuth, async (req, res) => {
  const { orderId } = req.body;
  const uid = req.user.uid;
  if (!orderId) return res.status(400).json({ success: false, error: 'orderId requis.' });
  try {
    const snapshot = await db.collection('autoOrders').where('orderId', '==', orderId).limit(1).get();
    if (snapshot.empty) return res.status(404).json({ success: false, error: 'Commande introuvable.' });

    const orderDoc = snapshot.docs[0];
    const orderData = orderDoc.data();
    if (orderData.userId !== uid) return res.status(403).json({ success: false, error: 'Accès refusé.' });
    if (!orderData.refill && orderData.refill !== undefined) return res.status(400).json({ success: false, error: 'Ce service ne supporte pas le refill.' });

    const result = await callMTP({ action: 'refill', order: orderData.providerOrderId });
    if (result.error) return res.status(400).json({ success: false, error: 'Erreur: ' + result.error });

    await orderDoc.ref.update({ lastRefill: admin.firestore.FieldValue.serverTimestamp(), refillId: result.refill || null });
    res.json({ success: true, refillId: result.refill });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/mtp/cancel', checkAuth, async (req, res) => {
  const { orderId } = req.body;
  const uid = req.user.uid;
  if (!orderId) return res.status(400).json({ success: false, error: 'orderId requis.' });
  try {
    const snapshot = await db.collection('autoOrders').where('orderId', '==', orderId).limit(1).get();
    if (snapshot.empty) return res.status(404).json({ success: false, error: 'Commande introuvable.' });

    const orderDoc = snapshot.docs[0];
    const orderData = orderDoc.data();
    if (orderData.userId !== uid) return res.status(403).json({ success: false, error: 'Accès refusé.' });

    const currentStatus = (orderData.status || '').toLowerCase();

    if (orderData.refunded) return res.status(400).json({ success: false, error: 'Cette commande a déjà été remboursée.' });
    if (!['en attente', 'pending', 'en cours', 'in progress', 'processing'].includes(currentStatus)) {
        return res.status(400).json({ success: false, error: 'Cette commande ne peut plus être annulée, son statut ne le permet pas.' });
    }

    try { await callMTP({ action: 'cancel', orders: orderData.providerOrderId }); }
    catch (mtpErr) { console.error("MTP Cancel Error:", mtpErr); }

    res.json({
        success: true,
        message: "Demande d'annulation transmise au fournisseur. Le remboursement sera effectué automatiquement dès que le fournisseur confirmera l'annulation."
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/exo/cancel', checkAuth, async (req, res) => {
    try {
        const uid = req.user.uid;
        const { orderId } = req.body;

        if (!orderId) return res.status(400).json({ success: false, error: 'ID de commande manquant.' });

        const orderRef = db.collection('commandes').doc(orderId);
        const orderDoc = await orderRef.get();

        if (!orderDoc.exists) return res.status(404).json({ success: false, error: 'Commande introuvable.' });

        const orderData = orderDoc.data();
        if (orderData.userId !== uid) return res.status(403).json({ success: false, error: 'Accès refusé.' });
        if (orderData.isRefunded) return res.status(400).json({ success: false, error: 'Cette commande a déjà été remboursée.' });

        const currentStatus = (orderData.status || '').toLowerCase();
        if (!['en attente', 'pending', 'en cours', 'in progress', 'processing'].includes(currentStatus)) {
            return res.status(400).json({ success: false, error: 'Action impossible : la commande est déjà terminée ou annulée.' });
        }

        let exoData = await callExo({ action: 'cancel', order: orderData.exoOrderId });

        if (exoData.error && exoData.error.toLowerCase().includes('incorrect action')) {
            return res.status(400).json({ success: false, error: "Le fournisseur n'autorise pas l'annulation de cette commande en cours." });
        }

        return res.status(200).json({
            success: true,
            message: "La demande d'annulation a bien été transmise au fournisseur."
        });
    } catch (error) {
        console.error("Erreur annulation:", error);
        return res.status(500).json({ success: false, error: error.message || 'Erreur technique serveur.' });
    }
});

app.post('/api/exo/refill', checkAuth, async (req, res) => {
  const { orderId } = req.body;
  const uid = req.user.uid;

  if (!orderId) {
    return res.status(400).json({ success: false, error: 'ID de commande (orderId) requis.' });
  }

  try {
    const orderRef = db.collection('commandes').doc(orderId);
    const orderDoc = await orderRef.get();

    if (!orderDoc.exists) {
      return res.status(404).json({ success: false, error: 'Commande introuvable.' });
    }

    const orderData = orderDoc.data();

    if (orderData.userId !== uid) {
      return res.status(403).json({ success: false, error: 'Accès refusé. Cette commande ne vous appartient pas.' });
    }

    if (!orderData.exoOrderId) {
      return res.status(400).json({ success: false, error: 'Impossible de traiter la demande : identifiant fournisseur manquant pour cette commande.' });
    }

    const exoResult = await callExo({
      action: 'refill',
      order: orderData.exoOrderId
    });

    if (exoResult.error) {
      return res.status(400).json({
        success: false,
        error: `Erreur du fournisseur: ${exoResult.error}`
      });
    }

    if (!exoResult.refill) {
      return res.status(500).json({ success: false, error: 'Réponse inattendue du fournisseur (aucun ID de refill retourné).' });
    }

    await orderRef.update({
      lastRefill: admin.firestore.FieldValue.serverTimestamp(),
      refillId: exoResult.refill,
      refillStatus: 'En attente',
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.json({
      success: true,
      message: 'Demande de refill transmise avec succès au fournisseur.',
      refillId: exoResult.refill
    });

  } catch (error) {
    console.error("Erreur lors de la demande de refill EXO:", error);
    res.status(500).json({
      success: false,
      error: error.message || 'Erreur technique lors de la demande de refill.'
    });
  }
});

app.post('/api/exo/refill-status', checkAuth, async (req, res) => {
  const { refillId, orderId } = req.body;
  const uid = req.user.uid;

  if (!refillId) {
    return res.status(400).json({ success: false, error: 'ID de refill (refillId) requis.' });
  }

  try {
    if (orderId) {
      const orderRef = db.collection('commandes').doc(orderId);
      const orderDoc = await orderRef.get();
      if (orderDoc.exists && orderDoc.data().userId !== uid) {
        return res.status(403).json({ success: false, error: 'Accès refusé.' });
      }
    }

    const exoResult = await callExo({
      action: 'refill_status',
      refill: refillId
    });

    if (exoResult.error) {
      return res.status(400).json({ success: false, error: `Erreur fournisseur: ${exoResult.error}` });
    }

    if (orderId && exoResult.status) {
      await db.collection('commandes').doc(orderId).update({
        refillStatus: exoResult.status,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
    }

    res.json({
      success: true,
      status: exoResult.status,
      refillId: refillId
    });

  } catch (error) {
    console.error("Erreur lors de la vérification du statut de refill:", error);
    res.status(500).json({ success: false, error: 'Erreur technique lors de la vérification du statut.' });
  }
});

app.post('/api/exo-status', checkAuth, async (req, res) => {
    const { orderId } = req.body;
    const uid = req.user.uid;
    try {
        const orderRef = db.collection('commandes').doc(orderId);
        const orderDoc = await orderRef.get();

        if (!orderDoc.exists || orderDoc.data().userId !== uid) return res.status(404).json({ success: false, error: 'Commande introuvable.' });

        const orderData = orderDoc.data();
        if (!orderData.exoOrderId) return res.status(400).json({ success: false, error: 'Pas de numéro de suivi fournisseur.' });

        const exoData = await callExo({ action: 'status', order: orderData.exoOrderId });
        if (exoData.error) return res.status(400).json({ success: false, error: exoData.error });

        const statusMap = { 'Pending': 'En attente', 'In progress': 'En cours', 'Processing': 'En cours', 'Completed': 'Terminée', 'Partial': 'Partiel', 'Canceled': 'Annulée' };
        let mappedStatus = statusMap[exoData.status] || exoData.status || 'En attente';
        const remains = parseInt(exoData.remains) || 0;

        let refundAmount = 0;
        let isRefunded = orderData.isRefunded || false;

        if (!isRefunded && (mappedStatus === 'Annulée' || mappedStatus === 'Partiel')) {
            const totalCost = orderData.totalCost || orderData.finalCost || orderData.cost || 0;
            if (mappedStatus === 'Partiel') {
                const qty = orderData.quantity || 1;
                refundAmount = Math.round((remains / qty) * totalCost);
            } else {
                refundAmount = totalCost;
            }

            if (refundAmount > 0) {
                await db.runTransaction(async (t) => {
                    const freshOrder = await t.get(orderRef);
                    if (freshOrder.data().isRefunded) return;

                    const userRef = db.collection('users').doc(uid);
                    const userDoc = await t.get(userRef);
                    const bal = userDoc.exists ? (userDoc.data().balance || 0) : 0;

                    t.update(userRef, { balance: bal + refundAmount });
                    addAdminOperationLog(t, { type: 'order_refund', category: 'remboursement', action: 'Remboursement de commande', userId: uid, amountXAF: refundAmount, provider: 'EXO', transactionId: orderData.orderId || orderData.exoOrderId || orderId, status: 'CONFIRMED', balanceBefore: bal, balanceAfter: bal + refundAmount, source: 'order-status' });
                    t.update(orderRef, {
                        status: mappedStatus, exoRemains: remains, isRefunded: true,
                        refundAmount: refundAmount, updatedAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                });
                isRefunded = true;
            }
        } else {
            await orderRef.update({ status: mappedStatus, exoRemains: remains, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
        }
        res.json({ success: true, status: mappedStatus, remains, refunded: isRefunded, refundAmount });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

let _afbServicesCache     = null;
let _afbServicesCacheTime = 0;

app.get('/api/afriqueboost/services', async (req, res) => {
  try {
    const now = Date.now();
    if (_afbServicesCache && (now - _afbServicesCacheTime) < MTP_CACHE_TTL) {
      return res.json({ success: true, services: _afbServicesCache, cached: true });
    }
    const rawServices = await callAfriqueBoost({ action: 'services' });
    if (!Array.isArray(rawServices)) return res.status(500).json({ success: false, error: 'Réponse AfriqueBoost invalide' });

    const services = rawServices.map(s => {
      const rateXAF  = parseFloat(s.rate) || 0;
      const priceXAF = Math.round(rateXAF * AFB_MULTIPLIER);
      return {
        id: parseInt(s.service), name: s.name, category: s.category || '', type: s.type || '',
        min: parseInt(s.min), max: parseInt(s.max), rate: rateXAF, priceXAF,
        refill: s.refill === true || s.refill === 'true' || s.refill === 1,
        cancel: s.cancel === true || s.cancel === 'true' || s.cancel === 1,
        desc: s.description || null, provider: 'afriqueboost'
      };
    });

    _afbServicesCache = services; _afbServicesCacheTime = now;
    res.json({ success: true, services });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/afriqueboost/order', checkAuth, async (req, res) => {
  const { serviceId, link, quantity, comments } = req.body;
  const uid = req.user.uid;
  if (!serviceId || !link) return res.status(400).json({ success: false, error: 'serviceId et link sont requis.' });
  try {
    const allServices = _afbServicesCache || (await callAfriqueBoost({ action: 'services' }));
    const service = allServices.find(s => parseInt(s.service || s.id) === parseInt(serviceId));
    if (!service) return res.status(400).json({ success: false, error: 'Service AfriqueBoost introuvable.' });

    const rateXAF = Number.parseFloat(service.rate);
    if (!Number.isFinite(rateXAF) || rateXAF <= 0) return res.status(503).json({ success: false, error: 'Tarif AfriqueBoost invalide.' });
    const pricingMode = normalizePricingMode(service.type || 'default');
    const qty = pricingMode === 'package' ? 1 : Number(quantity);
    const minQty = Math.max(1, Number.parseInt(service.min, 10) || 1);
    const maxQty = Number.parseInt(service.max, 10) || 0;
    if (pricingMode !== 'package' && (!Number.isSafeInteger(qty) || qty < minQty || (maxQty > 0 && qty > maxQty))) {
      return res.status(400).json({ success: false, error: 'Quantité invalide. Minimum : ' + minQty + (maxQty > 0 ? ' — Maximum : ' + maxQty : '') + '.' });
    }
    const orderFinancials = calculateOrderFinancials({
      rate: rateXAF, exchangeRate: 1, multiplier: AFB_MULTIPLIER,
      quantity: qty, pricingMode, discountRate: 0,
    });
    const cost = orderFinancials.finalPriceXAF;
    const providerCostXAF = orderFinancials.providerCostXAF;
    const estimatedProfitXAF = orderFinancials.estimatedProfitXAF;

    const userDoc = await db.collection('users').doc(uid).get();
    if (!userDoc.exists) return res.status(404).json({ success: false, error: 'Utilisateur introuvable.' });

    const currentBalance = userDoc.data().balance || 0;
    if (currentBalance < cost) {
      return res.status(400).json({
        success: false, error: `Solde insuffisant. Requis : ${cost.toLocaleString('fr-FR')} FCFA`,
      });
    }

    const orderParams = { action: 'add', service: serviceId, link };
    if (pricingMode !== 'package') orderParams.quantity = qty;
    if (comments) orderParams.comments = comments;
    const orderResult = await callAfriqueBoost(orderParams);

    if (orderResult.error) return res.status(400).json({ success: false, error: 'Erreur AfriqueBoost: ' + orderResult.error });
    if (!orderResult.order) return res.status(400).json({ success: false, error: 'Commande non confirmée.' });

    let finalOrderId, newBalance;
    await db.runTransaction(async (transaction) => {
      const counterRef = db.collection('counters').doc('autoOrders');
      const freshUserRef = db.collection('users').doc(uid);

      const counterDoc = await transaction.get(counterRef);
      const freshUserDoc = await transaction.get(freshUserRef);

      const freshBalance = freshUserDoc.exists ? Number(freshUserDoc.data()?.balance || 0) : 0;
      if (!freshUserDoc.exists || freshBalance < cost) throw new Error('Solde insuffisant (vérifié pendant le traitement).');

      const nextId = ((counterDoc.exists ? counterDoc.data().lastId : 0) || 0) + 1;
      finalOrderId = `SBH-AUTO-${nextId}`;
      newBalance = freshBalance - cost;
      const platform = detectPlatformName(service.name || '', link);

      transaction.set(counterRef, { lastId: nextId }, { merge: true });
      transaction.update(freshUserRef, {
        balance: newBalance,
        totalOrders: admin.firestore.FieldValue.increment(1),
        totalSpent: admin.firestore.FieldValue.increment(cost),
        adminOrderCount: admin.firestore.FieldValue.increment(1),
        adminTotalSpent: admin.firestore.FieldValue.increment(cost),
        adminTotalProfit: admin.firestore.FieldValue.increment(estimatedProfitXAF),
        adminLastOrderAt: admin.firestore.FieldValue.serverTimestamp(),
        adminLastOrderAtMs: Date.now(),
      });

      const orderRef = db.collection('autoOrders').doc();
      transaction.set(orderRef, {
        orderId: finalOrderId, userId: uid, provider: 'afriqueboost', providerOrderId: orderResult.order,
        serviceId: parseInt(serviceId), serviceName: service.name, platform, link,
        priceXAF: cost, ...orderFinancials, comments: comments || '',
        status: 'En attente', createdAt: admin.firestore.FieldValue.serverTimestamp(),
        providerStartCount: 0, providerRemains: qty, refunded: false, refundedAmount: 0,
      });
      addAdminOperationLog(transaction, { type: 'order_debit', category: 'commande', action: 'Commande passée', userId: uid, amountXAF: cost, provider: 'AFRIQUEBOOST', transactionId: finalOrderId, status: 'CONFIRMED', balanceBefore: freshBalance, balanceAfter: newBalance, serviceName: service.name, source: 'order-api' });
    });

    res.json({ success: true, orderId: finalOrderId, newBalance });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Erreur technique. Veuillez réessayer.' });
  }
});

app.get('/api/afriqueboost/status/:orderId', checkAuth, async (req, res) => {
  const { orderId } = req.params;
  const uid = req.user.uid;
  try {
    const snapshot = await db.collection('autoOrders').where('orderId', '==', orderId).limit(1).get();
    if (snapshot.empty) return res.status(404).json({ success: false, error: 'Commande introuvable.' });

    const orderDoc = snapshot.docs[0];
    const orderData = orderDoc.data();
    if (orderData.userId !== uid) return res.status(403).json({ success: false, error: 'Accès refusé.' });

    const statusResult = await callAfriqueBoost({ action: 'status', order: orderData.providerOrderId });

    if (statusResult.error) return res.status(400).json({ success: false, error: 'Erreur AfriqueBoost: ' + statusResult.error });

    const newStatus = MTP_STATUS_MAP[statusResult.status] || statusResult.status || 'En attente';
    const startCount = parseInt(statusResult.start_count) || 0;
    const remains = parseInt(statusResult.remains) || 0;

    let refundAmount = 0;
    let isRefunded = orderData.refunded || false;

    if (!isRefunded && (newStatus === 'Annulé' || newStatus === 'Canceled' || newStatus === 'Partiel' || newStatus === 'Partial')) {
      let totalCost = orderData.priceXAF || 0;
      if (newStatus === 'Partiel' || newStatus === 'Partial') {
        const qty = orderData.quantity || 1;
        const rem = remains !== undefined ? remains : qty;
        refundAmount = Math.round((rem / qty) * totalCost);
      } else {
        refundAmount = totalCost;
      }

      if (refundAmount > 0) {
        await db.runTransaction(async (t) => {
          const freshOrder = await t.get(orderDoc.ref);
          if (freshOrder.data().refunded) return;

          const userRef = db.collection('users').doc(uid);
          const userDoc = await t.get(userRef);
          const bal = userDoc.exists ? (userDoc.data().balance || 0) : 0;

          t.update(userRef, { balance: bal + refundAmount });
          addAdminOperationLog(t, { type: 'order_refund', category: 'remboursement', action: 'Remboursement de commande', userId: uid, amountXAF: refundAmount, provider: 'AFRIQUEBOOST', transactionId: orderData.orderId || orderId, status: 'CONFIRMED', balanceBefore: bal, balanceAfter: bal + refundAmount, source: 'order-status' });
          t.update(orderDoc.ref, {
            status: newStatus, providerStartCount: startCount, providerRemains: remains,
            refunded: true, refundedAmount: refundAmount, lastChecked: admin.firestore.FieldValue.serverTimestamp()
          });
        });
        isRefunded = true;
      }
    } else {
      await orderDoc.ref.update({ status: newStatus, providerStartCount: startCount, providerRemains: remains, lastChecked: admin.firestore.FieldValue.serverTimestamp() });
    }
    res.json({ success: true, status: newStatus, providerStatus: statusResult.status, startCount, remains, refunded: isRefunded, refundAmount });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/afriqueboost/refill', checkAuth, async (req, res) => {
  const { orderId } = req.body;
  const uid = req.user.uid;
  if (!orderId) return res.status(400).json({ success: false, error: 'orderId requis.' });
  try {
    const snapshot = await db.collection('autoOrders').where('orderId', '==', orderId).limit(1).get();
    if (snapshot.empty) return res.status(404).json({ success: false, error: 'Commande introuvable.' });

    const orderDoc = snapshot.docs[0];
    const orderData = orderDoc.data();
    if (orderData.userId !== uid) return res.status(403).json({ success: false, error: 'Accès refusé.' });

    const result = await callAfriqueBoost({ action: 'refill', order: orderData.providerOrderId });
    if (result.error) return res.status(400).json({ success: false, error: 'Erreur AfriqueBoost: ' + result.error });

    await orderDoc.ref.update({ lastRefill: admin.firestore.FieldValue.serverTimestamp(), refillId: result.refill || null });
    res.json({ success: true, refillId: result.refill });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/register', checkAuth, async (req, res) => {
  try {
    const { displayName, username, email, country } = req.body;
    const nameForEmail = displayName || req.user.name || (email || req.user.email || '').split('@')[0] || 'Nouveau Membre';
    const userEmail = email || req.user.email;
    if (!userEmail) return res.status(400).json({ success: false, error: 'Email manquant.' });

    let emailSent = false;
    try {
      await sendWelcomeEmail({ email: userEmail, username: nameForEmail, country: country || 'Non spécifié' });
      emailSent = true;
    } catch (emailErr) {}

    res.status(200).json({ success: true, emailSent });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Erreur interne.' });
  }
});

app.get('/api/user/profile', checkAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const uid = req.user.uid;
    const userDoc = await db.collection('users').doc(uid).get();

    if (!userDoc.exists) {
      return res.json({
        success: true,
        profile: {
          displayName: req.user.name || '', email: req.user.email || '', photoURL: req.user.picture || null,
          phone: '', country: '', balance: 0, totalOrders: 0, createdAt: new Date().toISOString(), settings: {}, resellerLevel: 'bronze',
          memberBadge: 'Nouveau membre'
        }
      });
    }
    const data = userDoc.data();

    const createdAtMs = data.createdAt ? getTimestampMs(data.createdAt) : Date.now();
    const diffMonths = Math.floor((Date.now() - createdAtMs) / (1000 * 60 * 60 * 24 * 30.44));

    let memberBadge = "Nouveau membre";
    if (diffMonths > 0) {
      memberBadge = `Membre depuis ${diffMonths} mois`;
    }

    res.json({
      success: true,
      profile: {
        displayName: data.displayName || data.username || req.user.name || '', email: data.email || req.user.email || '',
        photoURL: data.photoURL || req.user.picture || null, phone: data.phone || '', country: data.country || '',
        balance: data.balance || 0, totalOrders: data.totalOrders || 0, createdAt: data.createdAt || new Date().toISOString(),
        settings: data.settings || {}, resellerLevel: data.resellerLevel || 'bronze', lastSignIn: data.lastSignIn || null,
        memberBadge
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/update-profile', checkAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { displayName, phone, country, settings, photoURL } = req.body;

    const updateData = {};
    if (displayName !== undefined) updateData.displayName = displayName;
    if (phone !== undefined) updateData.phone = phone;
    if (country !== undefined) updateData.country = country;
    if (settings !== undefined) updateData.settings = settings;
    if (photoURL !== undefined) updateData.photoURL = photoURL;

    updateData.updatedAt = admin.firestore.FieldValue.serverTimestamp();

    await db.collection('users').doc(uid).set(updateData, { merge: true });

    res.json({ success: true, message: 'Profil mis à jour avec succès.' });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour du profil.' });
  }
});

app.post('/api/user/settings', checkAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const body = req.body || {};
    const newSettings = (body.settings && typeof body.settings === 'object')
      ? body.settings
      : body;

    if (!newSettings || typeof newSettings !== 'object' || Object.keys(newSettings).length === 0) {
      return res.status(400).json({ success: false, error: 'Aucun paramètre fourni.' });
    }

    const ALLOWED_SETTINGS = [
      'emailNotifications', 'whatsappNotifications', 'promoNotifications',
      'profileVisible', 'hideBalance', 'privateHistory',
      'defaultSpeed', 'confirmOrder', 'soundsAnimations'
    ];

    const updatePayload = {};
    for (const [key, value] of Object.entries(newSettings)) {
      if (ALLOWED_SETTINGS.includes(key)) {
        updatePayload[`settings.${key}`] = Boolean(value);
      }
    }

    if (Object.keys(updatePayload).length === 0) {
      return res.status(400).json({ success: false, error: 'Aucun paramètre valide fourni.' });
    }

    updatePayload.updatedAt = admin.firestore.FieldValue.serverTimestamp();

    const userRef = db.collection('users').doc(uid);
    await userRef.set(updatePayload, { merge: true });

    const freshDoc = await userRef.get();
    const savedSettings = freshDoc.exists ? (freshDoc.data().settings || {}) : {};

    res.json({
      success: true,
      settings: savedSettings,
      message: 'Paramètres mis à jour avec succès.'
    });
  } catch (error) {
    console.error('Erreur /api/user/settings:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour des paramètres.' });
  }
});

app.get('/api/user/api-key-info', checkAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const uid = req.user.uid;
    const userDoc = await db.collection('users').doc(uid).get();

    if (!userDoc.exists) return res.status(404).json({ success: false, error: 'Utilisateur introuvable.' });

    const data = userDoc.data();
    if (data.apiKey) {
      let prefix = data.apiKeyPrefix;
      if (!prefix && typeof data.apiKey === 'string') {
        prefix = data.apiKey.substring(0, 20);
      }
      res.json({
        success: true,
        hasApiKey: true,
        hasKey: true,
        prefix: prefix,
        createdAt: data.apiKeyCreatedAt
      });
    } else {
      res.json({ success: true, hasApiKey: false, hasKey: false });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/user/generate-api-key', checkAuth, async (req, res) => {
  try {
    const uid = req.user.uid;

    const newApiKey = 'sbh_live_' + crypto.randomBytes(24).toString('hex');
    const prefix = newApiKey.substring(0, 20);

    await db.collection('users').doc(uid).set({
      apiKey: newApiKey,
      apiKeyPrefix: prefix,
      apiKeyCreatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    const freshDoc = await db.collection('users').doc(uid).get();
    const createdAt = freshDoc.exists ? freshDoc.data().apiKeyCreatedAt : null;

    res.json({
      success: true,
      apiKey: newApiKey,
      prefix: prefix,
      createdAt: createdAt
    });
  } catch (error) {
    console.error('Erreur /api/user/generate-api-key:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la génération de la clé API.' });
  }
});

app.post('/api/user/revoke-api-key', checkAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const userRef = db.collection('users').doc(uid);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.json({ success: true, message: 'Aucune clé à révoquer.' });
    }

    await userRef.update({
      apiKey: admin.firestore.FieldValue.delete(),
      apiKeyPrefix: admin.firestore.FieldValue.delete(),
      apiKeyCreatedAt: admin.firestore.FieldValue.delete(),
    });

    res.json({ success: true, message: 'Clé API révoquée avec succès.' });
  } catch (error) {
    console.error('Erreur /api/user/revoke-api-key:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la révocation de la clé API.' });
  }
});
app.get('/api/user/reveal-api-key', checkAuth, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const uid = req.user.uid;
    const userDoc = await db.collection('users').doc(uid).get();

    if (!userDoc.exists || !userDoc.data().apiKey) {
      return res.status(404).json({ success: false, error: 'Aucune clé API active.' });
    }

    res.json({ success: true, apiKey: userDoc.data().apiKey });
  } catch (error) {
    console.error('Erreur /api/user/reveal-api-key:', error);
    res.status(500).json({ success: false, error: 'Erreur interne.' });
  }
});

async function bumpDailyCounter(field, date = new Date()) {
  try {
    await db.collection('dailyCounters').doc(localDateKey(date)).set({
      [field]: admin.firestore.FieldValue.increment(1),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  } catch (e) { console.warn('bumpDailyCounter error:', e.message); }
}

app.post('/api/create-fapshi-checkout', checkAuth, async (req, res) => {
  const uid = req.user.uid;
  const { amount, currency, description, redirectUrl, phone } = req.body;

  if (!amount || !redirectUrl) return res.status(400).json({ success: false, error: 'amount et redirectUrl requis.' });
  const amountNum = Math.round(Number(amount));
  if (isNaN(amountNum) || amountNum < 100) return res.status(400).json({ success: false, error: 'Montant invalide.' });

  const API_USER   = process.env.FAPSHI_API_USER;
  const SECRET_KEY = process.env.FAPSHI_SECRET_KEY;

  if (!API_USER || !SECRET_KEY) return res.status(500).json({ success: false, error: 'Configuration Fapshi incomplète.' });

  const webhookBase = process.env.FAPSHI_WEBHOOK_URL || `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  const webhookUrl = `${webhookBase}/api/fapshi-webhook`;

  let finalEmail = req.user.email || '';
  let finalName  = req.user.name || 'Client';

  try {
    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists) {
      const uData = userDoc.data();
      finalEmail = uData.email || finalEmail; finalName = uData.displayName || uData.username || finalName;
    }
  } catch (e) {}

  const payload = {
    amount: amountNum, currency: currency || 'XAF', description: description || 'Recharge',
    redirect_url: redirectUrl, webhook_url: webhookUrl, phone: phone || '', email: finalEmail, name: finalName
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    const fapshiRes = await fetch('https://live.fapshi.com/initiate-pay', {
      method:  'POST', headers: { 'Content-Type': 'application/json', 'apiuser': API_USER, 'apikey':  SECRET_KEY },
      body: JSON.stringify(payload), signal: controller.signal,
    });
    clearTimeout(timer);

    const rawText = await fapshiRes.text();
    let respJson;
    try { respJson = JSON.parse(rawText); } catch { return res.status(502).json({ success: false, error: 'Réponse Fapshi non-JSON' }); }

    if (!fapshiRes.ok) return res.status(fapshiRes.status).json({ success: false, error: respJson.message || respJson.error });

    const checkoutUrl = respJson.data?.url || respJson.link || respJson.url;
    const fapshiTransId = respJson.transId || respJson.data?.transId || null;

    if (!checkoutUrl) return res.status(502).json({ success: false, error: 'URL manquante.' });

    const transDocId = fapshiTransId || db.collection('fapshiTransactions').doc().id;
    await db.collection('fapshiTransactions').doc(transDocId).set({
      fapshiTransId: fapshiTransId, userId: uid, amount: amountNum, currency: currency || 'XAF',
      description: payload.description, phone: phone || null, status: 'PENDING',
      dateInitiated: admin.firestore.FieldValue.serverTimestamp(), checkoutUrl,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    await upsertDepositOperationLog({ provider: 'Fapshi', transactionId: transDocId, userId: uid, amountXAF: amountNum, status: 'PENDING', action: 'Recharge initiée', source: 'fapshi-init' });

    return res.json({ success: true, checkoutUrl });
  } catch (err) {
    clearTimeout(timer);
    return res.status(500).json({ success: false, error: 'Erreur communication avec Fapshi.' });
  }
});

app.post('/api/fapshi-webhook', async (req, res) => {
 const { status, amount, transId } = req.body || {};
 const incomingStatus=String(status||'').toUpperCase();
 if(!transId)return res.status(200).json({message:'Webhook reçu.'});
 const transRef=db.collection('fapshiTransactions').doc(String(transId));
 const failedStatuses=new Set(['FAILED','EXPIRED','CANCELLED','CANCELED','REVERSED']);
 try{
  if(incomingStatus!=='SUCCESSFUL'){
   if(failedStatuses.has(incomingStatus)){
    let failedData=null;
    await db.runTransaction(async transaction=>{
     const txDoc=await transaction.get(transRef);
     if(!txDoc.exists)return;
     const tx=txDoc.data()||{};
     if(String(tx.status||'').toUpperCase()==='CONFIRMED'||tx.creditedAt)return;
     transaction.update(transRef,{status:'FAILED',failureReason:incomingStatus,lastChecked:admin.firestore.FieldValue.serverTimestamp()});
     failedData=tx;
    });
    if(failedData)await upsertDepositOperationLog({provider:'Fapshi',transactionId:transId,userId:failedData.userId,
     amountXAF:Number(failedData.amount||amount||0),status:'FAILED',action:'Recharge échouée',source:'fapshi-webhook'});
   }
   return res.status(200).json({message:'Statut non confirmé reçu.'});
  }
  let creditedAudit=null;
  await db.runTransaction(async transaction=>{
   const txDoc=await transaction.get(transRef);
   if(!txDoc.exists)return;
   const data=txDoc.data()||{};
   if(String(data.status||'').toUpperCase()==='CONFIRMED'||data.creditedAt)return;
   const amountToCredit=Number(data.amount||amount||0);
   if(!Number.isSafeInteger(amountToCredit)||amountToCredit<=0||!data.userId)throw new Error('Montant ou utilisateur Fapshi invalide.');
   const userRef=db.collection('users').doc(String(data.userId));
   const userDoc=await transaction.get(userRef);
   const balanceBefore=userDoc.exists?Number(userDoc.data().balance||0):0;
   const balanceAfter=balanceBefore+amountToCredit;
   if(!Number.isSafeInteger(balanceAfter)||balanceAfter<0)throw new Error('Solde utilisateur invalide.');
   if(userDoc.exists)transaction.update(userRef,{balance:balanceAfter});
   else transaction.set(userRef,{balance:balanceAfter},{merge:true});
   transaction.update(transRef,{
    status:'CONFIRMED',amountConfirmed:Number(amount||amountToCredit),
    dateConfirmed:admin.firestore.FieldValue.serverTimestamp(),creditedAt:admin.firestore.FieldValue.serverTimestamp(),
    balanceBeforeCredit:balanceBefore,balanceAfterCredit:balanceAfter
   });
   creditedAudit={userId:data.userId,amount:amountToCredit,balanceBefore,balanceAfter};
  });
  if(creditedAudit){
   await recordDailyDepositCredit(creditedAudit.userId,creditedAudit.amount,'Fapshi',transId,creditedAudit.balanceBefore,creditedAudit.balanceAfter);
   await bumpDailyCounter('deposits');
  }
  return res.status(200).json({message:creditedAudit?'Webhook traité.':'Transaction déjà traitée.'});
 }catch(err){
  console.error('[Fapshi webhook] Erreur:',err.message);
  return res.status(500).json({error:'Erreur webhook.'});
 }
});

app.post('/api/fapshi-check-status', checkAuth, async (req, res) => {
  const { transId } = req.body;
  const uid = req.user.uid;

  if (!transId) {
    return res.status(400).json({ success: false, error: 'transId requis.' });
  }

  try {
    const transRef = db.collection('fapshiTransactions').doc(transId);
    const transDoc = await transRef.get();

    if (!transDoc.exists) {
      return res.status(404).json({ success: false, error: 'Transaction introuvable.' });
    }

    const transData = transDoc.data();

    if (transData.userId !== uid) {
      return res.status(403).json({ success: false, error: 'Accès non autorisé.' });
    }

    if (transData.status === 'CONFIRMED') {
      return res.json({ success: true, status: 'CONFIRMED', alreadyCredited: true });
    }

    const fapshiTransId = transData.fapshiTransId || transId;
    const API_USER = process.env.FAPSHI_API_USER;
    const SECRET_KEY = process.env.FAPSHI_SECRET_KEY;

    if (!API_USER || !SECRET_KEY) {
      throw new Error('Configuration Fapshi incomplète.');
    }

    const fapshiRes = await fetch(`https://live.fapshi.com/payment-status/${fapshiTransId}`, {
      headers: {
        'apiuser': API_USER,
        'apikey': SECRET_KEY,
        'Content-Type': 'application/json'
      }
    });

    if (!fapshiRes.ok) {
      const errorText = await fapshiRes.text();
      throw new Error(`Fapshi API error: ${fapshiRes.status} - ${errorText}`);
    }

    const fapshiData = await fapshiRes.json();

    let status = fapshiData.status || 'PENDING';
    const statusUpper = status.toUpperCase();

    let updatedStatus = statusUpper;
    let credited = false;

    if (statusUpper === 'SUCCESSFUL') {
      if (transData.status === 'CONFIRMED') {
        credited = true;
      } else {
        const amountToCredit = transData.amount || 0;
        if (amountToCredit > 0) {
          const userRef = db.collection('users').doc(uid);
          let balanceBefore = 0, balanceAfter = amountToCredit;
          let creditedNow = false;
          await db.runTransaction(async (t) => {
            const freshTransDoc = await t.get(transRef);
            if (!freshTransDoc.exists) throw new Error('Transaction introuvable.');
            const freshTrans = freshTransDoc.data() || {};
            if (String(freshTrans.status || '').toUpperCase() === 'CONFIRMED' || freshTrans.creditedAt) return;
            const freshAmount = Number(freshTrans.amount || amountToCredit);
            if (!Number.isSafeInteger(freshAmount) || freshAmount <= 0) throw new Error('Montant de recharge invalide.');
            const userDoc = await t.get(userRef);
            balanceBefore = userDoc.exists ? Number(userDoc.data().balance || 0) : 0;
            balanceAfter = balanceBefore + freshAmount;
            if (userDoc.exists) t.update(userRef, { balance: balanceAfter });
            else t.set(userRef, { balance: balanceAfter }, { merge: true });
            t.update(transRef, {
              status: 'CONFIRMED',
              dateConfirmed: admin.firestore.FieldValue.serverTimestamp(),
              creditedAt: admin.firestore.FieldValue.serverTimestamp(),
              balanceBeforeCredit: balanceBefore,
              balanceAfterCredit: balanceAfter
            });
            creditedNow = true;
          });
          if (creditedNow) {
            await recordDailyDepositCredit(uid, amountToCredit, 'Fapshi', transId, balanceBefore, balanceAfter);
            await bumpDailyCounter('deposits');
          }
          credited = true;
          updatedStatus = 'CONFIRMED';
        } else {
          await transRef.update({ status: 'FAILED' });
          updatedStatus = 'FAILED';
        }
      }
    } else if (statusUpper === 'PENDING' || statusUpper === 'WAITING' || statusUpper === 'INITIATED') {
      await transRef.update({ lastChecked: admin.firestore.FieldValue.serverTimestamp() });
      updatedStatus = 'PENDING';
    } else if (statusUpper === 'FAILED' || statusUpper === 'EXPIRED' || statusUpper === 'CANCELED' || statusUpper === 'REVERSED') {
      await transRef.update({ status: 'FAILED' });
      updatedStatus = 'FAILED';
    } else {
      await transRef.update({ status: statusUpper });
      updatedStatus = statusUpper;
    }

    if (updatedStatus !== 'CONFIRMED') {
      await upsertDepositOperationLog({
        provider: 'Fapshi', transactionId: transId, userId: uid,
        amountXAF: Number(transData.amount || 0), status: updatedStatus,
        action: updatedStatus === 'FAILED' ? 'Recharge échouée' : 'Recharge en attente',
        source: 'fapshi-status',
      });
    }

    return res.json({
      success: true,
      status: updatedStatus,
      credited: credited,
      fapshiStatus: status
    });

  } catch (error) {
    console.error('Erreur /api/fapshi-check-status:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erreur lors de la vérification du statut.'
    });
  }
});

const NELSIUSPAY_API_URL          = 'https://api.nelsiuspay.com/api/v1';

const NELSIUSPAY_PAYMENT_CONFIG_TTL_MS = 10 * 60 * 1000;
let nelsiusPaymentConfigCache = { expiresAt: 0, payload: null };

function normalizeNelsiusPaymentConfig(payload) {
  const root = payload?.data && typeof payload.data === 'object' ? payload.data : (payload || {});
  const rows = [root.countries, root.payment_config?.countries, root.paymentConfig?.countries, root.data?.countries, payload?.countries, Array.isArray(root) ? root : null].find(Array.isArray) || [];
  const countries = rows.map(row => ({
    code: String(row.code || row.country_code || row.iso2 || row.iso || '').trim().toUpperCase(),
    name: String(row.name || row.country_name || row.label || row.code || '').trim(),
    currency: String(row.currency || row.currency_code || '').trim().toUpperCase(),
    operators: Array.isArray(row.operators) ? row.operators.map(op => String(typeof op === 'string' ? op : (op.name || op.label || op.code || '')).trim()).filter(Boolean) : [],
    methods: Array.isArray(row.payment_methods) ? row.payment_methods.map(value => String(typeof value === 'string' ? value : (value.code || value.id || value.name || '')).trim()).filter(Boolean) : [],
  })).filter(row => row.code && row.name);
  const rawMethods = [root.payment_methods, root.methods, root.available_methods, root.data?.payment_methods].find(Array.isArray) || [];
  const methods = [...new Set(rawMethods.map(value => String(typeof value === 'string' ? value : (value.code || value.id || value.name || '')).trim()).filter(Boolean))];
  return { countries, methods: methods.length ? methods : [...new Set(countries.flatMap(country => country.methods))] };
}

async function getNelsiusPaymentConfig(forceRefresh = false) {
  if (!forceRefresh && nelsiusPaymentConfigCache.payload && nelsiusPaymentConfigCache.expiresAt > Date.now()) return nelsiusPaymentConfigCache.payload;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const response = await fetch('https://api.nelsiuspay.com/api/v1/public/payment-config', {
      method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' }, signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.message || payload.error || 'Catalogue NelsiusPay indisponible.');
    const normalized = normalizeNelsiusPaymentConfig(payload);
    if (!normalized.countries.length) throw new Error('NelsiusPay n’a retourné aucun pays exploitable.');
    nelsiusPaymentConfigCache = { payload: normalized, expiresAt: Date.now() + NELSIUSPAY_PAYMENT_CONFIG_TTL_MS };
    return normalized;
  } finally { clearTimeout(timer); }
}

app.get('/api/nelsiuspay/payment-config', checkAuth, async (req, res) => {
  try {
    const [catalog, settings] = await Promise.all([getNelsiusPaymentConfig(), readAvailabilitySettings()]);
    const rule = settings.payment_card || {};
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      methods: catalog.methods,
      countries: catalog.countries.map(country => {
        const configuredMethods = rule.countryMethods?.[country.code];
        const availableMethods = Array.isArray(configuredMethods) ? configuredMethods : (country.methods.length ? country.methods : catalog.methods);
        const available = rule.enabled !== false && !(rule.blockedCountries || []).includes(country.code) && availableMethods.length > 0;
        return { ...country, available, availableMethods: available ? availableMethods : [] };
      }),
    });
  } catch (error) {
    console.error('[NelsiusPay] Catalogue des pays:', error.message);
    return res.status(503).json({ success: false, error: 'Impossible de synchroniser les pays avec NelsiusPay.' });
  }
});

const NELSIUSPAY_MIN_AMOUNT_XAF   = 1380;
const NELSIUSPAY_MAX_AMOUNT_XAF   = 10000000;
const NELSIUSPAY_FEE_BEARER       = 'customer';
const NELSIUSPAY_MIN_PROVIDER_AMT = 100;

const SBH_CURRENCY_RATES = {
  'XAF': 1, 'XOF': 1, 'USD': 590, 'EUR': 690, 'GBP': 771.60, 'CAD': 408.95, 'CHF': 703.08,
  'JPY': 3.6921, 'CNY': 86.92, 'INR': 6.0616, 'AED': 158.68, 'SAR': 155.20, 'TRY': 11.86,
  'RUB': 6.9466, 'ZAR': 35.01, 'MAD': 58.68, 'GHS': 49.67, 'NGN': 0.4346, 'KES': 4.4919,
  'UGX': 0.1577, 'TZS': 0.2260, 'RWF': 0.4200, 'ZMW': 24.39, 'CDF': 0.2344, 'AOA': 0.6400,
  'MZN': 9.1200, 'BRL': 103.50, 'MXN': 29.60, 'AUD': 375.40, 'NZD': 340.20, 'KRW': 0.4233,
  'SGD': 432.10, 'THB': 16.90, 'MYR': 130.20, 'IDR': 0.0373, 'PHP': 10.35, 'VND': 0.0230,
  'PLN': 147.80, 'SEK': 54.20, 'NOK': 52.80, 'DKK': 92.60, 'CZK': 25.10, 'HUF': 1.5900,
  'RON': 138.70, 'BGN': 352.80, 'HRK': 91.50, 'UAH': 14.05, 'ILS': 158.30, 'EGP': 11.90,
  'TND': 187.60, 'DZD': 4.3500, 'LYD': 120.50, 'QAR': 159.80, 'KWD': 1898.00, 'BHD': 1545.00,
  'OMR': 1514.00, 'JOD': 822.00, 'LBP': 0.0065, 'PKR': 2.0800, 'BDT': 4.8300, 'LKR': 1.9800,
  'NPR': 3.7800, 'MUR': 12.60, 'SCR': 42.30, 'MGA': 0.1300, 'MVR': 37.80, 'AFN': 7.8000,
  'IRR': 0.0138, 'IQD': 0.4450, 'SYP': 0.0440, 'YER': 2.3800, 'ETB': 4.1500, 'GMD': 8.2000,
  'GNF': 0.0670, 'LRD': 3.0200, 'SLL': 0.0270, 'SOS': 1.0100, 'SDG': 0.9700, 'SSP': 0.4500,
  'DJF': 3.2800, 'KMF': 1.3800, 'CVE': 6.3100, 'STN': 28.20, 'BIF': 0.2000, 'ERN': 38.80,
  'LSL': 35.10, 'SZL': 35.10, 'NAD': 35.10, 'BWP': 44.50, 'MWK': 0.3350, 'ZWG': 22.10,
  'ZWL': 0.0020, 'ALL': 6.30, 'XCD': 215.80, 'AMD': 1.50, 'AZN': 347.00, 'BSD': 582.82,
  'BBD': 291.41, 'BZD': 291.41, 'BTN': 6.06, 'BYN': 178.00, 'MMK': 0.28, 'BOB': 84.50,
  'BAM': 352.80, 'BND': 432.10, 'KHR': 0.14, 'KPW': 0.65, 'CRC': 1.13, 'CUP': 24.28,
  'ANG': 325.60, 'GIP': 771.60, 'GTQ': 75.10, 'GYD': 2.79, 'HTG': 4.42, 'HNL': 23.50,
  'ISK': 4.20, 'JMD': 3.75, 'KZT': 1.20, 'KGS': 6.67, 'LAK': 0.027, 'MKD': 10.20,
  'MDL': 32.80, 'MNT': 0.17, 'NIO': 16.00, 'XPF': 5.78, 'UZS': 0.046, 'PAB': 582.82,
  'PGK': 155.00, 'PYG': 0.079, 'HKD': 74.60, 'RSD': 5.88, 'SRD': 16.50, 'TJS': 53.50,
  'TWD': 18.30, 'TOP': 245.00, 'TTD': 86.00, 'TMT': 166.50, 'WST': 210.00, 'SBD': 71.00,
  'MRU': 14.68, 'PEN': 155.00, 'CLP': 0.61, 'COP': 0.14, 'ARS': 1.40, 'UYU': 14.60,
  'VES': 16.00, 'GEL': 216.00, 'FJD': 258.00, 'VUV': 4.90,
};

function convertToXAF(amount, currency) {
  const cur = (currency || '').toUpperCase();
  const rate = SBH_CURRENCY_RATES[cur];
  if (rate === undefined) throw new Error(`Devise non supportée : ${currency}`);
  if (rate <= 0) throw new Error(`Taux invalide pour ${currency}`);
  return Math.round(Number(amount) * rate);
}

async function generatePaymentReference() {
  const counterRef = db.collection('counters').doc('paymentReferences');
  let nextId;

  await db.runTransaction(async (t) => {
    const doc = await t.get(counterRef);
    const lastId = (doc.exists ? doc.data().lastId : 0) || 0;
    nextId = lastId + 1;
    t.set(counterRef, {
      lastId: nextId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });

  const padded = String(nextId).padStart(4, '0');
  return `SBH-PAY-INT-${padded}`;
}

async function callNelsiusPay(endpoint, method = 'GET', body = null) {
  const apiKey = process.env.NELSIUSPAY_API_KEY;
  if (!apiKey) {
    throw new Error('NELSIUSPAY_API_KEY non définie. Configurez la variable d\'environnement.');
  }

  const url = `${NELSIUSPAY_API_URL}${endpoint}`;
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-Api-Key': apiKey,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const options = { method, headers, signal: controller.signal };
    if (body) options.body = JSON.stringify(body);

    const response = await fetch(url, options);
    clearTimeout(timer);

    const rawText = await response.text();
    let data;
    try { data = JSON.parse(rawText); } catch { data = { raw: rawText }; }

    return { status: response.status, ok: response.ok, data };
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw new Error('Timeout de la requête NelsiusPay.');
    throw err;
  }
}

function normalizeNelsiusStatus(providerStatus) {
  const s = (providerStatus || '').toLowerCase();
  switch (s) {
    case 'completed': return 'CONFIRMED';
    case 'pending':   return 'PENDING';
    case 'failed':    return 'FAILED';
    default:          return 'PENDING';
  }
}

app.post('/api/nelsiuspay/checkout', checkAuth, async (req, res) => {
  const uid = req.user.uid;
  const { amount, currency } = req.body;
  const checkoutCountry=String(req.body?.country||req.body?.countryCode||'CM').trim().toUpperCase();
  let availabilitySettings;
  try {
    availabilitySettings = await readAvailabilitySettings();
  } catch (availabilityError) {
    console.error('[NelsiusPay] Vérification de disponibilité impossible:', availabilityError?.message || availabilityError);
    return res.status(503).json({ success: false, unavailable: true, error: 'Impossible de vérifier la disponibilité du paiement. Réessayez dans quelques instants.' });
  }
  const paymentRule = availabilitySettings.payment_card || {};
  if (paymentRule.enabled === false || (paymentRule.blockedCountries || []).includes(checkoutCountry)) {
    return res.status(503).json({ success: false, unavailable: true, countryUnavailable: true, error: 'Le paiement par carte / PayPal est momentanément indisponible dans ce pays.' });
  }
  const requestedMethods=paymentRule.countryMethods?.[checkoutCountry];
  if(Array.isArray(requestedMethods)&&!requestedMethods.length)return res.status(503).json({success:false,unavailable:true,error:'Aucun moyen de paiement n’est activé dans ce pays.'});

  const requestedAmount = Number(amount);
  if (!amount || isNaN(requestedAmount) || requestedAmount <= 0) {
    return res.status(400).json({ success: false, error: 'Montant invalide. Veuillez fournir un montant positif.' });
  }
  if (!Number.isInteger(requestedAmount)) {
    return res.status(400).json({ success: false, error: 'Le montant doit être un entier.' });
  }

  const requestedCurrency = (currency || 'XAF').toUpperCase();
  if (!SBH_CURRENCY_RATES[requestedCurrency]) {
    return res.status(400).json({ success: false, error: `Devise non supportée : ${requestedCurrency}` });
  }

  let creditedAmountXAF;
  try {
    creditedAmountXAF = convertToXAF(requestedAmount, requestedCurrency);
  } catch (convErr) {
    return res.status(400).json({ success: false, error: convErr.message });
  }

  if (creditedAmountXAF < NELSIUSPAY_MIN_AMOUNT_XAF) {
    return res.status(400).json({ success: false, error: `Le montant minimum de recharge est de ${NELSIUSPAY_MIN_AMOUNT_XAF.toLocaleString('fr-FR')} FCFA (≈ 2 €).` });
  }
  if (creditedAmountXAF > NELSIUSPAY_MAX_AMOUNT_XAF) {
    return res.status(400).json({ success: false, error: `Le montant maximum de recharge est de ${NELSIUSPAY_MAX_AMOUNT_XAF.toLocaleString('fr-FR')} FCFA.` });
  }

  if (!process.env.NELSIUSPAY_API_KEY) {
    console.error('[NelsiusPay] NELSIUSPAY_API_KEY non définie.');
    return res.status(500).json({ success: false, error: 'Configuration de paiement incomplète. Contactez le support.' });
  }

  let providerAmount   = requestedAmount;
  let providerCurrency = requestedCurrency;

  if (requestedAmount < NELSIUSPAY_MIN_PROVIDER_AMT) {
    providerAmount   = creditedAmountXAF;
    providerCurrency = 'XAF';
    console.log(`[NelsiusPay] Montant local ${requestedAmount} ${requestedCurrency} < ${NELSIUSPAY_MIN_PROVIDER_AMT} → envoi en XAF : ${providerAmount} XAF`);
  }

  let customerEmail = req.user.email || '';
  let customerPhone = '';
  let customerName = '';
  try {
    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists) {
      const uData = userDoc.data();
      customerEmail = uData.email || customerEmail;
      customerPhone = uData.phone || '';
      customerName = uData.displayName || uData.username || '';
    }
  } catch (e) {
    console.warn('[NelsiusPay] Impossible de récupérer le profil utilisateur:', e.message);
  }

  if (req.body.customer_name) customerName = req.body.customer_name;
  if (req.body.customer_email) customerEmail = req.body.customer_email;
  if (req.body.customer_phone) customerPhone = req.body.customer_phone;

  const reference = await generatePaymentReference();

  const host = req.headers['x-forwarded-host'] || req.headers.host || 'socialboosthorizon.com';
  const protocol = req.headers['x-forwarded-proto'] || 'https';
  const baseUrl = `${protocol}://${host}`;
  const returnUrl  = `${baseUrl}/paiement-carte.html?status=return&ref=${encodeURIComponent(reference)}`;
  const cancelUrl  = `${baseUrl}/paiement-carte.html?status=cancel&ref=${encodeURIComponent(reference)}`;

  const checkoutPayload = {
    amount: providerAmount,
    currency: providerCurrency,
    customer_email: customerEmail || undefined,
    customer_phone: customerPhone || undefined,
    customer_name: customerName || undefined,
    reference: reference,
    return_url: returnUrl,
    cancel_url: cancelUrl,
    fee_bearer: NELSIUSPAY_FEE_BEARER,
    default_country: checkoutCountry,
    ...(Array.isArray(requestedMethods)?{payment_methods:requestedMethods}:{}),
    metadata: {
      product_name: 'Recharge Social Boost Horizon',
      userId: uid,
      country: req.body.country || 'CM',
      creditedAmountXAF: String(creditedAmountXAF),
      originalAmount: String(requestedAmount),
      originalCurrency: requestedCurrency,
    },
  };

  Object.keys(checkoutPayload).forEach(k => {
    if (checkoutPayload[k] === undefined) delete checkoutPayload[k];
  });

  let nelsiusResponse;
  try {
    console.log(`[NelsiusPay] Initiation checkout — ref=${reference} user=${uid} amount=${providerAmount} ${providerCurrency} → ${creditedAmountXAF} XAF`);
    nelsiusResponse = await callNelsiusPay('/checkout/initiate', 'POST', checkoutPayload);
  } catch (callErr) {
    console.error('[NelsiusPay] Erreur appel checkout:', callErr.message);
    return res.status(502).json({ success: false, error: 'Impossible de contacter le service de paiement. Veuillez réessayer.' });
  }

  if (!nelsiusResponse.ok) {
    const errMsg = nelsiusResponse.data?.message || nelsiusResponse.data?.error || `Erreur de paiement (HTTP ${nelsiusResponse.status})`;
    console.error('[NelsiusPay] Réponse erreur checkout:', nelsiusResponse.status, errMsg);
    return res.status(nelsiusResponse.status >= 500 ? 502 : 400).json({ success: false, error: errMsg });
  }

  const respData = nelsiusResponse.data;
  const checkoutUrl = respData?.data?.checkout_url
    || respData?.checkout_url
    || respData?.url
    || respData?.data?.url
    || null;

  if (!checkoutUrl) {
    console.error('[NelsiusPay] URL de checkout manquante dans la réponse:', JSON.stringify(respData));
    return res.status(502).json({ success: false, error: 'URL de paiement manquante dans la réponse du fournisseur.' });
  }

  const transactionCode = respData?.data?.transaction_code || respData?.transaction_code || null;

  try {
    await db.collection('paymentTransactions').doc(reference).set({
      reference,
      userId: uid,
      provider: 'nelsiuspay',
      requestedAmount,
      requestedCurrency,
      providerAmount,
      providerCurrency,
      creditedAmountXAF,
      conversionRate: SBH_CURRENCY_RATES[requestedCurrency],
      status: 'PENDING',
      checkoutUrl,
      transactionCode,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      completedAt: null,
      failureReason: null,
      providerResponse: JSON.stringify(respData).substring(0, 2000),
    });
    console.log(`[NelsiusPay] Transaction Firestore créée: ${reference}`);
    await upsertDepositOperationLog({ provider: 'NelsiusPay', transactionId: reference, userId: uid, amountXAF: creditedAmountXAF, status: 'PENDING', action: 'Recharge initiée', source: 'nelsiuspay-init' });
  } catch (dbErr) {
    console.error('[NelsiusPay] Erreur écriture Firestore:', dbErr.message);
  }

  return res.json({
    success: true,
    checkoutUrl,
    reference,
    creditedAmountXAF,
    requestedAmount,
    requestedCurrency,
  });
});

app.post('/api/nelsiuspay/status', checkAuth, async (req, res) => {
  const uid = req.user.uid;
  const reference = req.body?.reference || req.query?.reference;

  if (!reference) {
    return res.status(400).json({ success: false, error: 'Référence de transaction requise.' });
  }

  try {
    const transRef = db.collection('paymentTransactions').doc(reference);
    const transDoc = await transRef.get();

    if (!transDoc.exists) {
      return res.status(404).json({ success: false, error: 'Transaction introuvable.' });
    }

    const transData = transDoc.data();

    if (transData.userId !== uid) {
      return res.status(403).json({ success: false, error: 'Accès refusé.' });
    }

    if (transData.status === 'CONFIRMED') {
      const userDoc = await db.collection('users').doc(uid).get();
      const currentBalance = userDoc.exists ? (userDoc.data().balance || 0) : 0;
      return res.json({
        success: true,
        status: 'CONFIRMED',
        creditedAmountXAF: transData.creditedAmountXAF || 0,
        newBalance: currentBalance,
        reference,
      });
    }

    if (!process.env.NELSIUSPAY_API_KEY) {
      return res.status(500).json({ success: false, error: 'Configuration de paiement incomplète.' });
    }

    let nelsiusStatusResp;
    try {
      nelsiusStatusResp = await callNelsiusPay(`/payments/${encodeURIComponent(reference)}`, 'GET');
    } catch (callErr) {
      console.error('[NelsiusPay] Erreur appel status:', callErr.message);
      return res.status(502).json({ success: false, error: 'Impossible de vérifier le statut. Veuillez réessayer.' });
    }

    if (!nelsiusStatusResp.ok) {
      if (nelsiusStatusResp.status === 404) {
        return res.status(404).json({ success: false, error: 'Transaction non trouvée chez le fournisseur.' });
      }
      return res.status(400).json({
        success: false,
        error: nelsiusStatusResp.data?.message || `Erreur de vérification (HTTP ${nelsiusStatusResp.status})`,
      });
    }

    const nelsiusData = nelsiusStatusResp.data?.data || nelsiusStatusResp.data;
    const providerStatus = nelsiusData?.status || 'pending';
    const internalStatus = normalizeNelsiusStatus(providerStatus);
    const providerAmount = Number(nelsiusData?.amount) || transData.providerAmount;
    const providerCurrency = (nelsiusData?.currency || transData.providerCurrency || 'XAF').toUpperCase();
    const transactionCode = nelsiusData?.transaction_code || transData.transactionCode || null;

    if (internalStatus !== transData.status || transactionCode !== transData.transactionCode) {
      await transRef.update({
        status: internalStatus,
        transactionCode,
        providerAmount,
        providerCurrency,
        lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    if (internalStatus !== transData.status) {
      await upsertDepositOperationLog({ provider: 'NelsiusPay', transactionId: reference, userId: uid, amountXAF: Number(transData.creditedAmountXAF || 0), status: internalStatus, action: internalStatus === 'CONFIRMED' ? 'Recharge confirmée' : (internalStatus === 'FAILED' ? 'Recharge échouée' : 'Recharge en attente'), source: 'nelsiuspay-status' });
    }

    if (internalStatus === 'CONFIRMED') {
      const wasCredited = await creditUserIfNeeded(reference, uid, transData);
      if (wasCredited) await bumpDailyCounter('deposits');
      const userDoc = await db.collection('users').doc(uid).get();
      const newBalance = userDoc.exists ? (userDoc.data().balance || 0) : 0;
      return res.json({
        success: true,
        status: 'CONFIRMED',
        creditedAmountXAF: transData.creditedAmountXAF || 0,
        newBalance,
        reference,
      });
    }

    return res.json({
      success: true,
      status: internalStatus,
      providerStatus,
      creditedAmountXAF: transData.creditedAmountXAF || 0,
      reference,
    });

  } catch (error) {
    console.error('[NelsiusPay] Erreur /status:', error);
    return res.status(500).json({ success: false, error: 'Erreur technique lors de la vérification.' });
  }
});

app.get('/api/nelsiuspay/history', checkAuth, async (req, res) => {
  const uid = req.user.uid;
  try {
    const collection = db.collection('paymentTransactions');
    let snapshot;
    try {
      snapshot = await collection.where('userId', '==', uid).orderBy('createdAt', 'desc').limit(100).get();
    } catch (orderedQueryError) {
      console.warn('[NelsiusPay] Historique sans tri Firestore:', orderedQueryError.message);
      snapshot = await collection.where('userId', '==', uid).limit(100).get();
    }
    const transactions = snapshot.docs.map(doc => {
      const data = doc.data() || {};
      return { id: doc.id, ...data, createdAtMs: getTimestampMs(data.createdAt || data.dateInitiated) };
    }).sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));
    res.set('Cache-Control', 'no-store, private');
    return res.json({ success: true, transactions });
  } catch (error) {
    console.error('[NelsiusPay] Historique utilisateur:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger les recharges internationales.' });
  }
});

app.post('/api/nelsiuspay/webhook', async (req, res) => {
  const event = req.body?.event;
  const data  = req.body?.data;

  console.log(`[NelsiusPay Webhook] Événement reçu: ${event}`);

  if (!event || !data) {
    return res.status(200).json({ received: true });
  }

  if (event !== 'payment.success' && event !== 'payment.failed') {
    return res.status(200).json({ received: true, ignored: true });
  }

  const reference = data.reference;
  if (!reference) {
    console.warn('[NelsiusPay Webhook] Référence manquante dans le payload.');
    return res.status(200).json({ received: true });
  }

  try {
    const transRef = db.collection('paymentTransactions').doc(reference);
    const transDoc = await transRef.get();

    if (!transDoc.exists) {
      console.warn(`[NelsiusPay Webhook] Transaction introuvable: ${reference}`);
      return res.status(200).json({ received: true });
    }

    const transData = transDoc.data();

    if (transData.status === 'CONFIRMED') {
      console.log(`[NelsiusPay Webhook] Transaction déjà confirmée, ignorée: ${reference}`);
      return res.status(200).json({ received: true, alreadyConfirmed: true });
    }

    let providerVerifiedStatus = null;
    if (process.env.NELSIUSPAY_API_KEY) {
      try {
        const verifyResp = await callNelsiusPay(`/payments/${encodeURIComponent(reference)}`, 'GET');
        if (verifyResp.ok) {
          const vData = verifyResp.data?.data || verifyResp.data;
          providerVerifiedStatus = (vData?.status || '').toLowerCase();
        }
      } catch (vErr) {
        console.warn('[NelsiusPay Webhook] Vérification serveur impossible, on utilise le payload webhook:', vErr.message);
      }
    }

    let finalStatus;
    if (event === 'payment.success') {
      if (providerVerifiedStatus && providerVerifiedStatus !== 'completed') {
        console.log(`[NelsiusPay Webhook] Vérification serveur contradictoire (${providerVerifiedStatus}), on attend.`);
        return res.status(200).json({ received: true, deferred: true });
      }
      finalStatus = 'CONFIRMED';
    } else if (event === 'payment.failed') {
      finalStatus = 'FAILED';
    } else {
      return res.status(200).json({ received: true });
    }

    const webhookAmount = Number(data.amount);
    const webhookCurrency = (data.currency || '').toUpperCase();
    const storedAmount = Number(transData.providerAmount);
    const storedCurrency = (transData.providerCurrency || '').toUpperCase();

    if (webhookAmount && storedAmount && webhookAmount !== storedAmount) {
      console.error(`[NelsiusPay Webhook] Incohérence de montant: webhook=${webhookAmount} stocké=${storedAmount}`);
      return res.status(200).json({ received: true, error: 'amount_mismatch' });
    }
    if (webhookCurrency && storedCurrency && webhookCurrency !== storedCurrency) {
      console.error(`[NelsiusPay Webhook] Incohérence de devise: webhook=${webhookCurrency} stocké=${storedCurrency}`);
      return res.status(200).json({ received: true, error: 'currency_mismatch' });
    }

    await transRef.update({
      status: finalStatus,
      transactionCode: data.transaction_code || transData.transactionCode || null,
      completedAt: finalStatus === 'CONFIRMED' ? admin.firestore.FieldValue.serverTimestamp() : null,
      failureReason: finalStatus === 'FAILED' ? (data.reason || 'Paiement refusé') : null,
      providerResponse: JSON.stringify(data).substring(0, 2000),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
    });

    await upsertDepositOperationLog({ provider: 'NelsiusPay', transactionId: reference, userId: transData.userId, amountXAF: Number(transData.creditedAmountXAF || 0), status: finalStatus, action: finalStatus === 'CONFIRMED' ? 'Recharge confirmée' : (finalStatus === 'FAILED' ? 'Recharge échouée' : 'Recharge en attente'), source: 'nelsiuspay-webhook' });

    if (finalStatus === 'CONFIRMED') {
      const wasCredited = await creditUserIfNeeded(reference, transData.userId, transData);
      if (wasCredited) await bumpDailyCounter('deposits');
    }

    console.log(`[NelsiusPay Webhook] Traité: ${reference} → ${finalStatus}`);
    return res.status(200).json({ received: true, status: finalStatus });

  } catch (error) {
    console.error('[NelsiusPay Webhook] Erreur traitement:', error);
    return res.status(200).json({ received: true });
  }
});

async function creditUserIfNeeded(reference, userId, transData) {
  const transRef = db.collection('paymentTransactions').doc(reference);
  const userRef = db.collection('users').doc(userId);
  let creditedNow = false;
  let audit = null;

  await db.runTransaction(async (t) => {
    const freshTrans = await t.get(transRef);
    if (!freshTrans.exists) {
      throw new Error(`Transaction ${reference} introuvable dans la transaction Firestore.`);
    }

    const freshData = freshTrans.data();
    if (freshData.status === 'CONFIRMED' && freshData.creditedAt) {
      return;
    }

    const amountToCredit = freshData.creditedAmountXAF || 0;
    if (amountToCredit <= 0) {
      throw new Error(`Montant à créditer invalide pour ${reference}: ${amountToCredit}`);
    }

    const freshUser = await t.get(userRef);
    const currentBalance = freshUser.exists ? (freshUser.data().balance || 0) : 0;
    const newBalance = currentBalance + amountToCredit;

    if (freshUser.exists) {
      t.update(userRef, { balance: newBalance });
    } else {
      t.set(userRef, { balance: newBalance }, { merge: true });
    }

    t.update(transRef, {
      status: 'CONFIRMED',
      creditedAt: admin.firestore.FieldValue.serverTimestamp(),
      newBalanceAfterCredit: newBalance,
    });

    creditedNow = true;
    audit = { amount: amountToCredit, balanceBefore: currentBalance, balanceAfter: newBalance };
    console.log(`[NelsiusPay] Crédit effectué: +${amountToCredit} XAF → ${userId} (solde: ${currentBalance} → ${newBalance})`);
  });

  if (creditedNow && audit) {
    await recordDailyDepositCredit(userId, audit.amount, 'NelsiusPay', reference, audit.balanceBefore, audit.balanceAfter);
  }
  return creditedNow;
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) {
    return forwarded.split(',')[0].trim();
  }
  return (req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || 'unknown').toString();
}

function sha256Short(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex').slice(0, 32);
}


/* ─────────────────────────────────────────────────────────────
 * AshTech Pay — Direct API
 * Le solde SBH reste en XAF. Le montant net réellement confirmé
 * par AshTech est converti après déduction des frais du partenaire.
 * ───────────────────────────────────────────────────────────── */
const ASHTECH_API_BASE_URL = String(process.env.ASHTECH_API_BASE_URL || 'https://www.ashtechpay.com').trim().replace(/\/+$/, '');
const ASHTECH_MERCHANT_USER_ID = String(process.env.ASHTECH_MERCHANT_USER_ID || 'ASHTECH63564017').trim();
const ASHTECH_XAF_DESTINATION_COUNTRY = 'CM';
const ASHTECH_COUNTRIES_CACHE_TTL_MS = 10 * 60 * 1000;
const ASHTECH_COUNTRIES_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ASHTECH_COUNTRIES_CACHE_REF = () => db.collection('platformSettings').doc('ashtechCountries');
let ashtechCountriesCache = { expiresAt: 0, countries: [], stale: false };

// Catalogue documenté de 16 pays, utilisé seulement pour afficher le formulaire
// quand aucun cache vérifié n'est encore disponible. Le checkout revalide en direct.
const ASHTECH_COUNTRIES_BOOTSTRAP = Object.freeze([
  { code: 'BJ', name: 'Bénin', currency: 'XOF', operators: ['Moov Money', 'MTN Mobile Money'] },
  { code: 'BF', name: 'Burkina Faso', currency: 'XOF', operators: ['Moov Money', 'Orange Money'] },
  { code: 'CM', name: 'Cameroun', currency: 'XAF', operators: ['MTN Mobile Money', 'Orange Money'] },
  { code: 'CF', name: 'Centrafrique', currency: 'XAF', operators: ['Orange Money'] },
  { code: 'CG', name: 'Congo', currency: 'XAF', operators: ['Airtel Money', 'MTN Mobile Money'] },
  { code: 'CI', name: "Côte d'Ivoire", currency: 'XOF', operators: ['Moov Money', 'MTN Mobile Money', 'Orange Money', 'Wave'] },
  { code: 'GA', name: 'Gabon', currency: 'XAF', operators: ['Airtel Money', 'Moov Money'] },
  { code: 'GN', name: 'Guinée Conakry', currency: 'GNF', operators: ['MTN Mobile Money', 'Orange Money'] },
  { code: 'GQ', name: 'Guinée équatoriale', currency: 'XAF', operators: ['Orange Money'] },
  { code: 'GW', name: 'Guinée-Bissau', currency: 'XOF', operators: ['Orange Money'] },
  { code: 'ML', name: 'Mali', currency: 'XOF', operators: ['Moov Money', 'Orange Money'] },
  { code: 'NE', name: 'Niger', currency: 'XOF', operators: ['Airtel Money'] },
  { code: 'CD', name: 'République démocratique du Congo', currency: 'CDF', operators: ['Afrimoney', 'Airtel', 'Orange Money', 'Vodacom M-Pesa'] },
  { code: 'SN', name: 'Sénégal', currency: 'XOF', operators: ['Free Money', 'Orange Money', 'Wave'] },
  { code: 'TD', name: 'Tchad', currency: 'XAF', operators: ['Airtel Money', 'Moov Money'] },
  { code: 'TG', name: 'Togo', currency: 'XOF', operators: ['Flooz (Moov)', 'T-Money'] },
]);

function getAshtechApiKey() {
  const key = String(process.env.ASTECH_API || process.env.ASHTECH_API_KEY || '').trim();
  if (!key) throw new Error('La clé Direct API AshTech est absente. Configurez ASTECH_API dans Vercel.');
  if (!key.startsWith('ak_')) {
    throw new Error('ASTECH_API doit contenir une clé Direct API AshTech de type ak_… (et non une clé Hosted Checkout hp_live_…).');
  }
  return key;
}

function ashtechWebhookSignatureMatches(req) {
  const secret = String(process.env.ASHTECH_WEBHOOK_SECRET || '').trim();
  const rawBody = Buffer.isBuffer(req.rawBody)
    ? req.rawBody.toString('utf8')
    : (typeof req.rawBody === 'string' ? req.rawBody : '');
  const timestamp = String(req.headers['x-ashtech-timestamp'] || '').trim();
  const signature = String(req.headers['x-ashtech-signature'] || '').trim();
  const timestampSeconds = Number(timestamp);

  if (!secret || !rawBody || !timestamp || !signature || !Number.isFinite(timestampSeconds)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) > 300) return false;

  const expected = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(timestamp + '.' + rawBody, 'utf8')
    .digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const suppliedBuffer = Buffer.from(signature, 'utf8');
  return expectedBuffer.length === suppliedBuffer.length
    && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

async function callAshtechPay(endpoint, method = 'GET', body = null, extraHeaders = {}) {
  const controller = new AbortController();
  // Rester sous le délai d'exécution Vercel observé en production.
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const options = {
      method,
      headers: {
        Authorization: 'Bearer ' + getAshtechApiKey(),
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
      },
      signal: controller.signal,
    };
    if (body) options.body = JSON.stringify(body);
    const response = await fetch(ASHTECH_API_BASE_URL + endpoint, options);
    const raw = await response.text();
    let data;
    try { data = raw ? JSON.parse(raw) : {}; } catch (_) { data = { message: raw || 'Réponse AshTech invalide.' }; }
    return { ok: response.ok, status: response.status, data };
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Le service de paiement ne répond pas pour le moment. Réessayez dans quelques instants.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function unwrapAshtechData(payload) {
  if (payload && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) return payload.data;
  return payload || {};
}

function normalizeAshtechCountries(payload) {
  const raw = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.countries) ? payload.countries : []));
  return raw.map(row => ({
    code: String(row.code || row.country_code || '').trim().toUpperCase(),
    name: String(row.name || row.country_name || row.code || '').trim(),
    currency: String(row.currency || '').trim().toUpperCase(),
    operators: Array.isArray(row.operators)
      ? row.operators.map(op => String(typeof op === 'string' ? op : (op.name || op.operator || '')).trim()).filter(Boolean)
      : [],
  })).filter(row => row.code && row.name && row.currency && row.operators.length);
}

async function readAshtechCountriesPersistentCache() {
  try {
    const snapshot = await ASHTECH_COUNTRIES_CACHE_REF().get();
    if (!snapshot.exists) return null;
    const data = snapshot.data() || {};
    const countries = normalizeAshtechCountries(data.countries);
    const updatedAtMs = Number(data.updatedAtMs || getTimestampMs(data.updatedAt) || 0);
    return countries.length && updatedAtMs ? { countries, updatedAtMs } : null;
  } catch (error) {
    console.warn('[Payment countries] Cache Firestore indisponible:', error.message);
    return null;
  }
}

async function getAshtechCountries(forceRefresh = false, allowStale = true) {
  const now = Date.now();
  if (!forceRefresh && ashtechCountriesCache.expiresAt > now && ashtechCountriesCache.countries.length) {
    return ashtechCountriesCache.countries;
  }
  const persisted = await readAshtechCountriesPersistentCache();
  const persistedAge = persisted ? Math.max(0, now - persisted.updatedAtMs) : Number.POSITIVE_INFINITY;

  if (!forceRefresh && persisted && persistedAge <= ASHTECH_COUNTRIES_CACHE_TTL_MS) {
    ashtechCountriesCache = {
      countries: persisted.countries,
      expiresAt: now + ASHTECH_COUNTRIES_CACHE_TTL_MS,
      stale: false,
    };
    return persisted.countries;
  }

  try {
    const response = await callAshtechPay('/v1/countries', 'GET');
    if (!response.ok) {
      throw new Error(response.data?.message || response.data?.error || 'Le catalogue de paiement est momentanément indisponible.');
    }
    const countries = normalizeAshtechCountries(response.data);
    if (!countries.length) throw new Error('Le catalogue ne contient aucun pays ou opérateur exploitable.');

    const updatedAtMs = Date.now();
    ashtechCountriesCache = {
      countries,
      expiresAt: updatedAtMs + ASHTECH_COUNTRIES_CACHE_TTL_MS,
      stale: false,
    };
    try {
      await ASHTECH_COUNTRIES_CACHE_REF().set({
        countries,
        updatedAtMs,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    } catch (cacheError) {
      console.warn("[Payment countries] Impossible d'enregistrer le cache partagé:", cacheError.message);
    }
    return countries;
  } catch (error) {
    if (!allowStale) throw error;

    if (persisted && persistedAge <= ASHTECH_COUNTRIES_STALE_TTL_MS) {
      ashtechCountriesCache = {
        countries: persisted.countries,
        expiresAt: Date.now() + 60 * 1000,
        stale: true,
      };
      console.warn('[Payment countries] Utilisation du cache Firestore:', error.message);
      return persisted.countries;
    }

    ashtechCountriesCache = {
      countries: ASHTECH_COUNTRIES_BOOTSTRAP,
      expiresAt: Date.now() + 30 * 1000,
      stale: true,
    };
    console.warn('[Payment countries] Utilisation du catalogue de secours:', error.message);
    return ASHTECH_COUNTRIES_BOOTSTRAP;
  }
}

function normalizeAshtechStatus(value) {
  const status = String(value || '').toLowerCase().trim();
  if (status === 'success' || status === 'completed' || status === 'successful') return 'CONFIRMED';
  if (status === 'failed' || status === 'expired' || status === 'cancelled' || status === 'canceled' || status === 'rejected') return 'FAILED';
  if (status === 'pending' || status === 'processing' || status === 'initiated' || status === 'waiting') return 'PENDING';
  return 'PENDING';
}


async function setAshtechPendingUnlessFinal(transRef, updateData) {
  let saved = null;
  await db.runTransaction(async transaction => {
    const snap = await transaction.get(transRef);
    if (!snap.exists) throw new Error('Recharge AshTech introuvable.');
    const current = snap.data() || {};
    if (current.status === 'CONFIRMED' || current.status === 'FAILED' || current.creditedAt) {
      saved = current;
      return;
    }
    transaction.update(transRef, updateData);
    saved = { ...current, ...updateData };
  });
  return saved;
}

async function setAshtechFailedUnlessCredited(transRef, userId, reason, source = 'ashtechpay-status', providerResponse = null) {
  let changed = false;
  let finalStatus = 'FAILED';
  let amountXAF = 0;
  await db.runTransaction(async transaction => {
    const snap = await transaction.get(transRef);
    if (!snap.exists) throw new Error('Recharge AshTech introuvable.');
    const current = snap.data() || {};
    if (current.status === 'CONFIRMED' || current.creditedAt) {
      finalStatus = 'CONFIRMED';
      return;
    }
    amountXAF = Number(current.creditedAmountXAF || 0);
    transaction.update(transRef, {
      status: 'FAILED',
      failureReason: reason || 'Paiement refusé ou expiré chez AshTech Pay.',
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      ...(providerResponse ? { providerResponse: JSON.stringify(providerResponse).substring(0, 2000) } : {}),
    });
    changed = true;
  });
  if (changed) {
    await upsertDepositOperationLog({
      provider: 'AshTech Pay', transactionId: transRef.id, userId,
      amountXAF, status: 'FAILED', action: 'Recharge échouée', source,
    });
  }
  return finalStatus;
}

function ashtechRequestBaseUrl(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'socialboosthorizon.com').split(',')[0].trim();
  return 'https://' + host;
}

async function findAshtechTransaction(reference, transactionId) {
  if (reference) {
    const direct = await db.collection('ashtechpayTransactions').doc(String(reference)).get();
    if (direct.exists) return direct;
    const byProviderReference = await db.collection('ashtechpayTransactions').where('providerReference', '==', String(reference)).limit(1).get();
    if (!byProviderReference.empty) return byProviderReference.docs[0];
  }
  if (transactionId) {
    const byTransactionId = await db.collection('ashtechpayTransactions').where('ashtechTransactionId', '==', String(transactionId)).limit(1).get();
    if (!byTransactionId.empty) return byTransactionId.docs[0];
  }
  return null;
}

function normalizeAshtechConversionStatus(value) {
  const status = String(value || '').toLowerCase().trim();
  if (status === 'completed' || status === 'success' || status === 'successful') return 'COMPLETED';
  if (status === 'failed' || status === 'cancelled' || status === 'canceled' || status === 'rejected') return 'FAILED';
  return 'PENDING';
}

function ashtechResponseRows(payload, key) {
  const roots = [payload, payload?.data, unwrapAshtechData(payload)];
  for (const root of roots) {
    if (Array.isArray(root)) return root;
    if (root && Array.isArray(root[key])) return root[key];
    if (root && Array.isArray(root.data)) return root.data;
  }
  return [];
}

async function getAshtechWalletRouting(countryCode, paymentCurrency) {
  const userQuery = '?user_id=' + encodeURIComponent(ASHTECH_MERCHANT_USER_ID);
  const [payoutCountriesResponse, walletsResponse] = await Promise.all([
    callAshtechPay('/v1/countries?operation=payout', 'GET'),
    callAshtechPay('/v1/wallets' + userQuery, 'GET'),
  ]);

  if (!payoutCountriesResponse.ok) {
    throw new Error(payoutCountriesResponse.data?.message || 'AshTech ne permet pas de résoudre le wallet source pour ce pays.');
  }
  if (!walletsResponse.ok) {
    throw new Error(walletsResponse.data?.message || 'AshTech ne permet pas de consulter les wallets du marchand.');
  }

  const countries = ashtechResponseRows(payoutCountriesResponse.data, 'countries');
  const wallets = ashtechResponseRows(walletsResponse.data, 'wallets');
  const sourceCountry = countries.find(row => String(row.code || row.country_code || '').toUpperCase() === String(countryCode || '').toUpperCase());
  const targetCountry = countries.find(row => String(row.code || row.country_code || '').toUpperCase() === ASHTECH_XAF_DESTINATION_COUNTRY);

  if (!targetCountry || String(targetCountry.currency || '').toUpperCase() !== 'XAF') {
    throw new Error('AshTech ne confirme pas le wallet de destination XAF du Cameroun.');
  }

  let sourceWalletCurrency = String(sourceCountry?.wallet_currency || '').trim().toUpperCase();
  if (!sourceWalletCurrency) {
    const candidates = wallets.filter(wallet => String(wallet.currency || '').toUpperCase() === String(paymentCurrency || '').toUpperCase());
    if (candidates.length === 1) {
      sourceWalletCurrency = String(candidates[0].wallet_currency || '').trim().toUpperCase();
    }
  }

  if (!sourceWalletCurrency) {
    throw new Error('AshTech ne fournit pas de code de wallet source non ambigu pour ce pays.');
  }

  const sourceWallet = wallets.find(wallet => String(wallet.wallet_currency || '').toUpperCase() === sourceWalletCurrency);
  if (!sourceWallet) {
    throw new Error('Le wallet source ' + sourceWalletCurrency + ' n’apparaît pas dans les wallets du compte AshTech.');
  }

  const sourceIsoCurrency = String(sourceWallet.currency || sourceCountry?.currency || '').toUpperCase();
  if (sourceIsoCurrency && sourceIsoCurrency !== String(paymentCurrency || '').toUpperCase()) {
    throw new Error('La devise du wallet AshTech source ne correspond pas à celle du paiement confirmé.');
  }

  const targetWalletCurrency = String(targetCountry.wallet_currency || '').trim().toUpperCase();
  if (!targetWalletCurrency) {
    throw new Error('AshTech ne fournit pas le code exact du wallet XAF de destination.');
  }

  return {
    fromWalletCurrency: sourceWalletCurrency,
    toWalletCurrency: targetWalletCurrency,
    destinationCountryCode: ASHTECH_XAF_DESTINATION_COUNTRY,
    destinationCurrency: 'XAF',
  };
}

async function creditAshtechTransactionToXAF(
  transRef,
  transData,
  providerData,
  remoteId,
  netAmount,
  sourceCurrency,
  creditedAmountXAF,
  conversionData = null,
  walletRouting = null
) {
  const amountToCredit = Math.round(Number(creditedAmountXAF));
  if (!Number.isSafeInteger(amountToCredit) || amountToCredit <= 0) {
    throw new Error('Le montant XAF confirmé par AshTech est invalide.');
  }

  let creditedNow = false;
  let audit = null;
  let balanceAfter = null;

  await db.runTransaction(async transaction => {
    const freshTrans = await transaction.get(transRef);
    if (!freshTrans.exists) throw new Error('Recharge AshTech introuvable dans Firestore.');
    const freshData = freshTrans.data() || {};
    if (freshData.status === 'CONFIRMED' || freshData.creditedAt) {
      balanceAfter = Number(freshData.newBalanceAfterCredit || 0);
      return;
    }
    // Un FAILED antérieur est réconciliable si AshTech confirme ensuite ce paiement.
    if (freshData.userId !== transData.userId) throw new Error('Le propriétaire de la recharge AshTech ne correspond pas.');

    const isStoreRecharge = freshData.isStoreRecharge === true && !!freshData.storeId && !!freshData.email;
    if (isStoreRecharge) {
      if (String(transData.storeId || '') !== String(freshData.storeId || '') ||
          String(transData.email || '').toLowerCase() !== String(freshData.email || '').toLowerCase()) {
        throw new Error('Les informations de la recharge boutique ne correspondent pas.');
      }
      const storeRef = db.collection('stores').doc(String(freshData.storeId));
      const customerRef = storeRef.collection('customers').doc(String(freshData.email).toLowerCase());
      const [storeDoc, customerDoc] = await Promise.all([transaction.get(storeRef), transaction.get(customerRef)]);
      if (!storeDoc.exists) throw new Error('La boutique liée à cette recharge est introuvable.');
      const storeData = storeDoc.data() || {};
      const storeOwnerId = String(storeData.ownerId || storeData.userId || storeData.uid || storeData.createdBy || '');
      if (storeOwnerId && storeOwnerId !== String(freshData.userId || '')) {
        throw new Error('Le propriétaire de la boutique ne correspond pas à la recharge.');
      }
      const customerData = customerDoc.exists ? customerDoc.data() || {} : {};
      const balanceBefore = Number(customerData.balance || 0);
      balanceAfter = balanceBefore + amountToCredit;
      transaction.set(customerRef, {
        email: String(freshData.email).toLowerCase(),
        balance: balanceAfter,
        lastRechargeAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      transaction.update(storeRef, {
        'analytics.totalRechargesXAF': admin.firestore.FieldValue.increment(amountToCredit),
        'analytics.rechargeCount': admin.firestore.FieldValue.increment(1),
        'analytics.lastRechargeAt': admin.firestore.FieldValue.serverTimestamp(),
      });
      audit = {
        balanceBefore, balanceAfter, isStoreRecharge: true,
        storeId: freshData.storeId, storeName: freshData.storeName || storeData.name || storeData.storeName || 'Boutique',
        storeOwnerId: freshData.userId, customerEmail: freshData.email,
      };
    } else {
      const userRef = db.collection('users').doc(transData.userId);
      const userDoc = await transaction.get(userRef);
      const balanceBefore = userDoc.exists ? Number(userDoc.data().balance || 0) : 0;
      balanceAfter = balanceBefore + amountToCredit;
      if (userDoc.exists) transaction.update(userRef, { balance: balanceAfter });
      else transaction.set(userRef, { balance: balanceAfter }, { merge: true });
      audit = { balanceBefore, balanceAfter, isStoreRecharge: false };
    }

    const updateData = {
      status: 'CONFIRMED',
      ashtechTransactionId: remoteId,
      providerNetAmount: Number(netAmount),
      providerGrossAmount: providerData?.total_amount == null
        ? Number(transData.requestedAmount)
        : Number(providerData.total_amount),
      providerCurrency: sourceCurrency,
      creditedAmountXAF: amountToCredit,
      creditedSourceAmount: Number(providerData?.total_amount ?? transData.requestedAmount),
      creditedSourceCurrency: String(sourceCurrency || '').toUpperCase(),
      exchangeRateToXAF: admin.firestore.FieldValue.delete(),
      feeAmount: providerData?.fee_amount == null ? null : Number(providerData.fee_amount),
      dateConfirmed: admin.firestore.FieldValue.serverTimestamp(),
      creditedAt: admin.firestore.FieldValue.serverTimestamp(),
      newBalanceAfterCredit: balanceAfter,
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      providerResponse: JSON.stringify(providerData || {}).substring(0, 2000),
    };

    if (conversionData) {
      updateData.ashtechConversionStatus = 'completed';
      updateData.ashtechConversionId = String(conversionData.conversion_id || conversionData.id || conversionData.transaction_id || freshData.ashtechConversionId || '');
      updateData.ashtechConversionReference = freshData.ashtechConversionReference || null;
      updateData.providerConversionAmount = Number(conversionData.to_amount);
      updateData.providerConversionCurrency = String(conversionData.to_currency || '').toUpperCase();
      updateData.providerConversionFeeAmount = conversionData.fee_amount == null ? null : Number(conversionData.fee_amount);
      updateData.providerConversionFeeCurrency = conversionData.fee_currency || null;
      updateData.providerConversionResponse = JSON.stringify(conversionData || {}).substring(0, 2000);
    } else {
      updateData.ashtechConversionStatus = 'not_required';
    }

    if (walletRouting) {
      updateData.ashtechSourceWalletCurrency = walletRouting.fromWalletCurrency;
      updateData.ashtechTargetWalletCurrency = walletRouting.toWalletCurrency;
    }

    if (!audit) audit = { balanceBefore: null, balanceAfter, isStoreRecharge: false };
    updateData.balanceBeforeCredit = audit.balanceBefore;
    updateData.balanceAfterCredit = audit.balanceAfter;
    updateData.creditedWalletType = audit.isStoreRecharge ? 'store_customer' : 'platform';
    transaction.update(transRef, updateData);
    creditedNow = true;
  });

  if (creditedNow && audit) {
    if (audit.isStoreRecharge) {
      await upsertDepositOperationLog({
        provider: 'AshTech Pay', transactionId: transRef.id, userId: audit.storeOwnerId,
        amountXAF: amountToCredit, status: 'CONFIRMED', action: 'Recharge boutique créditée',
        source: 'ashtechpay-store-credit', balanceBefore: audit.balanceBefore, balanceAfter: audit.balanceAfter,
        isStoreRecharge: true, storeId: audit.storeId, storeName: audit.storeName,
        storeOwnerId: audit.storeOwnerId, customerEmail: audit.customerEmail,
      });
      await bumpDailyCounter('deposits');
    } else {
      await recordDailyDepositCredit(transData.userId, amountToCredit, 'AshTech Pay', transRef.id, audit.balanceBefore, audit.balanceAfter);
      await bumpDailyCounter('deposits');
    }
  }

  return {
    status: 'CONFIRMED',
    credited: creditedNow,
    creditedAmountXAF: amountToCredit,
    providerNetAmount: Number(netAmount),
    providerCurrency: sourceCurrency,
    newBalance: balanceAfter,
  };
}

async function applyAshtechConversionProviderStatus(transRef, transData, providerData) {
  const conversionStatus = normalizeAshtechConversionStatus(providerData?.status);
  const conversionId = String(
    providerData?.conversion_id || providerData?.id || providerData?.transaction_id || transData.ashtechConversionId || ''
  ).trim();

  if (conversionStatus === 'PENDING') {
    const saved = await setAshtechPendingUnlessFinal(transRef, {
      status: 'CONVERTING',
      ashtechConversionStatus: 'pending',
      ...(conversionId ? { ashtechConversionId: conversionId } : {}),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      providerConversionResponse: JSON.stringify(providerData || {}).substring(0, 2000),
    });
    return { status: saved.status === 'CONFIRMED' ? 'CONFIRMED' : 'CONVERTING', credited: false };
  }

  if (conversionStatus === 'FAILED') {
    await setAshtechPendingUnlessFinal(transRef, {
      status: 'CONVERSION_FAILED',
      ashtechConversionStatus: String(providerData?.status || 'cancelled').toLowerCase(),
      conversionFailureReason: providerData?.message || providerData?.reason || 'La conversion AshTech a été annulée ou refusée. Aucun solde SBH n’a été crédité.',
      ...(conversionId ? { ashtechConversionId: conversionId } : {}),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      providerConversionResponse: JSON.stringify(providerData || {}).substring(0, 2000),
    });
    return { status: 'CONVERSION_FAILED', credited: false };
  }

  const targetCurrency = String(providerData?.to_currency || '').trim().toUpperCase();
  const targetAmount = Number(providerData?.to_amount);
  if (targetCurrency !== 'XAF' || !Number.isFinite(targetAmount) || targetAmount <= 0) {
    throw new Error('AshTech indique une conversion terminée sans montant cible XAF vérifiable.');
  }

  const expectedTargetWallet = String(transData.ashtechTargetWalletCurrency || '').toUpperCase();
  const actualTargetWallet = String(providerData?.to_wallet_currency || '').toUpperCase();
  if (expectedTargetWallet && actualTargetWallet && expectedTargetWallet !== actualTargetWallet) {
    throw new Error('Le wallet cible confirmé par AshTech ne correspond pas au wallet XAF demandé.');
  }

  const paymentCurrency = String(transData.currency || transData.requestedCurrency || '').toUpperCase();
  return creditAshtechTransactionToXAF(
    transRef,
    transData,
    transData.providerResponse
      ? (() => { try { return JSON.parse(transData.providerResponse); } catch (_) { return {}; } })()
      : {},
    String(transData.ashtechTransactionId || ''),
    Number(transData.providerNetAmount || 0),
    paymentCurrency,
    targetAmount,
    { ...providerData, conversion_id: conversionId },
    {
      fromWalletCurrency: String(transData.ashtechSourceWalletCurrency || providerData?.from_wallet_currency || ''),
      toWalletCurrency: String(transData.ashtechTargetWalletCurrency || providerData?.to_wallet_currency || ''),
    }
  );
}

async function refreshAshtechConversionStatus(transRef, transData, conversionId) {
  const url = '/v1/conversions/' + encodeURIComponent(conversionId)
    + '?user_id=' + encodeURIComponent(ASHTECH_MERCHANT_USER_ID);
  const response = await callAshtechPay(url, 'GET');
  if (!response.ok) {
    await setAshtechPendingUnlessFinal(transRef, {
      status: 'CONVERTING',
      ashtechConversionStatusCheckError: response.data?.message || 'Le statut de conversion est temporairement indisponible.',
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { status: 'CONVERTING', credited: false };
  }
  return applyAshtechConversionProviderStatus(transRef, {
    ...transData,
    ashtechConversionId: conversionId,
  }, unwrapAshtechData(response.data));
}

async function startAshtechXAFConversion(transRef, transData, providerData, remoteId, netAmount, currency) {
  const freshSnapshot = await transRef.get();
  if (!freshSnapshot.exists) throw new Error('Recharge AshTech introuvable.');
  const current = freshSnapshot.data() || {};

  if (current.status === 'CONFIRMED' || current.creditedAt) {
    return { status: 'CONFIRMED', credited: false, creditedAmountXAF: Number(current.creditedAmountXAF || 0) };
  }

  if (current.ashtechConversionId) {
    return refreshAshtechConversionStatus(transRef, { ...transData, ...current }, current.ashtechConversionId);
  }

  const conversionReference = String(current.ashtechConversionReference || (transRef.id + '-FX')).slice(0, 180);
  let shouldCreateConversion = false;
  let claimedData = null;

  await db.runTransaction(async transaction => {
    const snap = await transaction.get(transRef);
    if (!snap.exists) throw new Error('Recharge AshTech introuvable.');
    const fresh = snap.data() || {};
    claimedData = fresh;

    if (fresh.status === 'CONFIRMED' || fresh.creditedAt || fresh.ashtechConversionId) return;

    const startedAt = getTimestampMs(fresh.conversionRequestStartedAt);
    if (fresh.status === 'CONVERSION_INITIATING' && startedAt && Date.now() - startedAt < 45000) return;

    transaction.update(transRef, {
      status: 'CONVERSION_INITIATING',
      ashtechConversionReference: conversionReference,
      providerNetAmount: Number(netAmount),
      providerCurrency: currency,
      conversionRequestStartedAt: admin.firestore.FieldValue.serverTimestamp(),
      conversionFailureReason: admin.firestore.FieldValue.delete(),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
    });
    shouldCreateConversion = true;
  });

  if (claimedData?.ashtechConversionId) {
    return refreshAshtechConversionStatus(transRef, { ...transData, ...claimedData }, claimedData.ashtechConversionId);
  }
  if (!shouldCreateConversion) {
    return { status: claimedData?.status || 'CONVERSION_INITIATING', credited: false };
  }

  try {
    const walletRouting = await getAshtechWalletRouting(transData.countryCode, currency);

    // Si le dépôt est déjà arrivé dans le wallet XAF de destination,
    // il n'y a aucun change à effectuer auprès du prestataire.
    if (walletRouting.fromWalletCurrency === walletRouting.toWalletCurrency) {
      return creditAshtechTransactionToXAF(
        transRef,
        { ...transData, ...current },
        providerData,
        remoteId,
        netAmount,
        currency,
        netAmount,
        null,
        walletRouting
      );
    }

    const transactionPin = String(process.env.ASHTECH_TRANSACTION_PIN || '').trim();
    if (!/^\d{4}$/.test(transactionPin)) {
      await setAshtechPendingUnlessFinal(transRef, {
        status: 'CONVERSION_REQUIRED',
        providerNetAmount: Number(netAmount),
        providerCurrency: currency,
        ashtechSourceWalletCurrency: walletRouting.fromWalletCurrency,
        ashtechTargetWalletCurrency: walletRouting.toWalletCurrency,
        conversionFailureReason: 'Configurez ASHTECH_TRANSACTION_PIN dans Vercel avec le PIN à 4 chiffres défini dans le tableau de bord AshTech Pay. Aucun taux de change local ne sera appliqué.',
        lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      });
      return { status: 'CONVERSION_REQUIRED', credited: false };
    }

    await setAshtechPendingUnlessFinal(transRef, {
      status: 'CONVERSION_INITIATING',
      ashtechSourceWalletCurrency: walletRouting.fromWalletCurrency,
      ashtechTargetWalletCurrency: walletRouting.toWalletCurrency,
      ashtechConversionReference: conversionReference,
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
    });

    const conversionResponse = await callAshtechPay('/v1/conversions', 'POST', {
      user_id: ASHTECH_MERCHANT_USER_ID,
      from_currency: walletRouting.fromWalletCurrency,
      destination_country_code: walletRouting.destinationCountryCode,
      amount: String(netAmount),
      reference: conversionReference,
      ...(transData.notifyUrl ? { notify_url: transData.notifyUrl } : {}),
    }, {
      'X-Transaction-PIN': transactionPin,
    });

    if (!conversionResponse.ok) {
      const message = conversionResponse.data?.message || conversionResponse.data?.error || 'AshTech a refusé la conversion vers le wallet XAF.';
      await setAshtechPendingUnlessFinal(transRef, {
        status: 'CONVERSION_REQUIRED',
        conversionFailureReason: String(message).slice(0, 500),
        lastChecked: admin.firestore.FieldValue.serverTimestamp(),
        providerConversionResponse: JSON.stringify(conversionResponse.data || {}).substring(0, 2000),
      });
      return { status: 'CONVERSION_REQUIRED', credited: false, message };
    }

    const conversionData = unwrapAshtechData(conversionResponse.data);
    const conversionId = String(
      conversionData.conversion_id || conversionData.id || conversionData.transaction_id || ''
    ).trim();

    if (!conversionId) {
      await setAshtechPendingUnlessFinal(transRef, {
        status: 'CONVERSION_REQUIRED',
        conversionFailureReason: 'AshTech a accepté la demande de conversion sans retourner de conversion_id vérifiable.',
        lastChecked: admin.firestore.FieldValue.serverTimestamp(),
        providerConversionResponse: JSON.stringify(conversionData || {}).substring(0, 2000),
      });
      return { status: 'CONVERSION_REQUIRED', credited: false };
    }

    await setAshtechPendingUnlessFinal(transRef, {
      status: 'CONVERTING',
      ashtechConversionId: conversionId,
      ashtechConversionReference: conversionReference,
      ashtechConversionProviderReference: conversionData.reference || null,
      ashtechConversionStatus: String(conversionData.status || 'pending').toLowerCase(),
      ashtechSourceWalletCurrency: walletRouting.fromWalletCurrency,
      ashtechTargetWalletCurrency: walletRouting.toWalletCurrency,
      providerConversionEstimatedSeconds: conversionData.estimated_seconds == null ? null : Number(conversionData.estimated_seconds),
      providerConversionResponse: JSON.stringify(conversionData || {}).substring(0, 2000),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (normalizeAshtechConversionStatus(conversionData.status) === 'COMPLETED') {
      return applyAshtechConversionProviderStatus(
        transRef,
        {
          ...transData,
          ...current,
          ashtechConversionId: conversionId,
          ashtechConversionReference: conversionReference,
          ashtechSourceWalletCurrency: walletRouting.fromWalletCurrency,
          ashtechTargetWalletCurrency: walletRouting.toWalletCurrency,
          providerNetAmount: Number(netAmount),
          providerCurrency: currency,
          providerResponse: JSON.stringify(providerData || {}),
        },
        conversionData
      );
    }

    return { status: 'CONVERTING', credited: false, conversionId };
  } catch (error) {
    console.error('[AshTech Pay] Conversion vers XAF:', error.message);
    await setAshtechPendingUnlessFinal(transRef, {
      status: 'CONVERSION_REQUIRED',
      conversionFailureReason: String(error.message || 'Impossible de lancer la conversion AshTech.').slice(0, 500),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
    }).catch(() => {});
    return { status: 'CONVERSION_REQUIRED', credited: false, message: error.message };
  }
}

async function findAshtechConversionTransaction(reference, conversionId) {
  if (conversionId) {
    const byId = await db.collection('ashtechpayTransactions')
      .where('ashtechConversionId', '==', String(conversionId)).limit(1).get();
    if (!byId.empty) return byId.docs[0];
  }
  if (reference) {
    const byReference = await db.collection('ashtechpayTransactions')
      .where('ashtechConversionReference', '==', String(reference)).limit(1).get();
    if (!byReference.empty) return byReference.docs[0];
    const byProviderReference = await db.collection('ashtechpayTransactions')
      .where('ashtechConversionProviderReference', '==', String(reference)).limit(1).get();
    if (!byProviderReference.empty) return byProviderReference.docs[0];
  }
  return null;
}

async function applyAshtechProviderStatus(transRef, transData, providerData, fallbackNetAmount = null) {
  const providerStatus = normalizeAshtechStatus(providerData?.status);
  const reference = transRef.id;
  const userId = transData.userId;

  if (providerStatus === 'FAILED') {
    const finalStatus = await setAshtechFailedUnlessCredited(
      transRef, userId,
      providerData?.message || providerData?.reason || 'Paiement refusé ou expiré chez AshTech Pay.',
      'ashtechpay-status',
      providerData || null
    );
    return { status: finalStatus, credited: false };
  }

  if (providerStatus !== 'CONFIRMED') {
    const pendingStatus = transData.status === 'OTP_REQUIRED' ? 'OTP_REQUIRED' : 'PENDING';
    const saved = await setAshtechPendingUnlessFinal(transRef, {
      status: pendingStatus,
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { status: saved.status === 'CONFIRMED' || saved.status === 'FAILED' ? saved.status : pendingStatus, credited: false };
  }

  const remoteId = String(providerData?.transaction_id || providerData?.id || transData.ashtechTransactionId || '').trim();
  if (!remoteId) throw new Error('AshTech n’a pas fourni d’identifiant de transaction vérifiable.');
  if (transData.ashtechTransactionId && String(transData.ashtechTransactionId) !== remoteId) {
    throw new Error('L’identifiant de transaction AshTech ne correspond pas à la recharge enregistrée.');
  }

  const currency = String(providerData?.currency || transData.currency || '').toUpperCase();
  if (!currency || currency !== String(transData.currency || '').toUpperCase()) {
    throw new Error('La devise confirmée par AshTech ne correspond pas à la devise de la recharge.');
  }

  const grossRaw = providerData?.total_amount;
  if (grossRaw !== undefined && grossRaw !== null && Number.isFinite(Number(grossRaw))) {
    if (Math.round(Number(grossRaw)) !== Math.round(Number(transData.requestedAmount))) {
      throw new Error('Le montant brut confirmé par AshTech ne correspond pas au montant demandé.');
    }
  }

  // Les réponses de collecte indiquent credited_amount; la route de statut
  // Direct API documente amount comme montant net après frais.
  const netRaw = providerData?.credited_amount !== undefined && providerData?.credited_amount !== null
    ? providerData.credited_amount
    : (providerData?.amount !== undefined && providerData?.amount !== null
      ? providerData.amount
      : fallbackNetAmount);
  const netAmount = Number(netRaw);
  if (!Number.isFinite(netAmount) || netAmount <= 0) {
    throw new Error('Le montant net après frais est absent de la confirmation AshTech.');
  }

  // Créditer le montant brut réellement payé et confirmé par AshTech.
  // Aucune conversion locale ni seconde opération sur le wallet marchand n'est requise.
  const confirmedPaidAmount = Number(
    providerData?.total_amount !== undefined && providerData?.total_amount !== null
      ? providerData.total_amount
      : transData.requestedAmount
  );
  // Le solde interne SBH est conservé en XAF. On utilise exclusivement le
  // référentiel de conversion déjà défini par la plateforme, pas le wallet AshTech.
  const sourceToXafRate = Number(SBH_CURRENCY_RATES[currency]);
  if (!Number.isFinite(confirmedPaidAmount) || confirmedPaidAmount <= 0 ||
      !Number.isFinite(sourceToXafRate) || sourceToXafRate <= 0) {
    throw new Error('Montant confirmé ou taux interne XAF indisponible pour la devise ' + currency + '.');
  }
  const amountToCredit = Math.round(confirmedPaidAmount * sourceToXafRate);
  if (!Number.isSafeInteger(amountToCredit) || amountToCredit <= 0) {
    throw new Error('Le montant confirmé converti en XAF est invalide.');
  }
  return creditAshtechTransactionToXAF(
    transRef, transData, providerData, remoteId, netAmount, currency, amountToCredit
  );
}

app.get('/api/ashtechpay/store/countries', async (req, res) => {
  try {
    const [countries, settings] = await Promise.all([getAshtechCountries(false, true), readAvailabilitySettings()]);
    const rule = settings.payment_ashtech || {};
    const enabled = rule.enabled !== false;
    const decorated = countries.map(country => {
      const blocked = Array.isArray(rule.blockedOperators?.[country.code]) ? rule.blockedOperators[country.code] : [];
      const selected = Array.isArray(rule.countryMethods?.[country.code]) ? rule.countryMethods[country.code] : null;
      const countryAllowed = enabled && !(rule.blockedCountries || []).includes(country.code);
      const availableOperators = countryAllowed ? country.operators.filter(op => !blocked.includes(op) && (!selected || selected.includes(op))) : [];
      return { code: country.code, name: country.name, currency: country.currency, operators: availableOperators, available: availableOperators.length > 0 };
    });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({ success: true, countries: decorated });
  } catch (error) {
    console.error('[Store payment countries]:', error.message);
    return res.status(503).json({ success: false, error: 'Les moyens de paiement ne sont pas disponibles actuellement.' });
  }
});

app.post('/api/ashtechpay/store/checkout', async (req, res) => {
  const storeId = String(req.body?.storeId || '').trim();
  const customerEmail = String(req.body?.email || '').trim();
  const amount = Number(req.body?.amount);
  const countryCode = String(req.body?.countryCode || '').trim().toUpperCase();
  const currency = String(req.body?.currency || '').trim().toUpperCase();
  const operator = String(req.body?.operator || '').trim();
  const phone = String(req.body?.phone || '').replace(/[^0-9]/g, '');
  if (!storeId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    return res.status(400).json({ success: false, error: 'Boutique et adresse e-mail client requises.' });
  }
  if (!Number.isSafeInteger(amount) || amount <= 0 || !countryCode || !currency || !operator || phone.length < 7 || phone.length > 15) {
    return res.status(400).json({ success: false, error: 'Montant, pays, opérateur et numéro valides requis.' });
  }
  const webhookSecret = String(process.env.ASHTECH_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret.startsWith('whsec_')) return res.status(503).json({ success: false, unavailable: true, error: 'Le paiement sécurisé est temporairement indisponible.' });
  try { getAshtechApiKey(); } catch (error) { return res.status(503).json({ success: false, unavailable: true, error: error.message }); }

  try {
    const storeRef = db.collection('stores').doc(storeId);
    const storeDoc = await storeRef.get();
    if (!storeDoc.exists) return res.status(404).json({ success: false, error: 'Boutique introuvable.' });
    const storeData = storeDoc.data() || {};
    if (String(storeData.status || '').toLowerCase() !== 'published') return res.status(403).json({ success: false, error: 'Cette boutique n’est pas publiée.' });
    const ownerId = String(storeData.ownerId || storeData.userId || storeData.uid || storeData.createdBy || storeData.ownerUid || '').trim();
    if (!ownerId) return res.status(409).json({ success: false, error: 'Propriétaire de boutique introuvable.' });

    const countries = await getAshtechCountries(false, true);
    const country = countries.find(row => row.code === countryCode);
    if (!country) return res.status(400).json({ success: false, error: 'Pays non pris en charge.' });
    const settings = await readAvailabilitySettings();
    const rule = settings.payment_ashtech || {};
    if (rule.enabled === false || (rule.blockedCountries || []).includes(countryCode) ||
        (Array.isArray(rule.blockedOperators?.[countryCode]) && rule.blockedOperators[countryCode].includes(operator)) ||
        (Array.isArray(rule.countryMethods?.[countryCode]) && !rule.countryMethods[countryCode].includes(operator))) {
      return res.status(503).json({ success: false, unavailable: true, error: 'Ce moyen de paiement est temporairement indisponible.' });
    }
    if (country.currency !== currency || !country.operators.includes(operator)) {
      return res.status(400).json({ success: false, error: 'La devise ou l’opérateur ne correspond pas au pays.' });
    }

    const reference = 'SBH-STORE-AST-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    const transRef = db.collection('ashtechpayTransactions').doc(reference);
    const notifyUrl = ashtechRequestBaseUrl(req) + '/api/ashtechpay/webhook';
    const txData = {
      reference, userId: ownerId, storeOwnerId: ownerId, isStoreRecharge: true,
      storeId, storeName: String(storeData.name || storeData.storeName || 'Boutique'),
      email: customerEmail, customerEmail, merchantUserId: ASHTECH_MERCHANT_USER_ID,
      provider: 'AshTech Pay', requestedAmount: amount, requestedCurrency: currency,
      amount, currency, countryCode, countryName: country.name, phone, operator,
      notifyUrl, status: 'INITIATING',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      dateInitiated: admin.firestore.FieldValue.serverTimestamp(),
      creditedAmountXAF: null,
    };
    await transRef.set(txData);
    const response = await callAshtechPay('/v1/collect', 'POST', {
      user_id: ASHTECH_MERCHANT_USER_ID, amount, currency, phone, operator,
      country_code: countryCode, reference, notify_url: notifyUrl,
    });
    if (response.status === 400 && String(response.data?.error || '').toLowerCase() === 'otp_required') {
      const providerReference = String(response.data?.reference || reference);
      const saved = await setAshtechPendingUnlessFinal(transRef, {
        status: 'OTP_REQUIRED', providerReference,
        ussdCode: response.data?.ussd_code || null,
        providerMessage: response.data?.message || 'Code de validation requis.',
        lastChecked: admin.firestore.FieldValue.serverTimestamp(),
        providerResponse: JSON.stringify(response.data).substring(0, 2000),
      });
      await upsertDepositOperationLog({
        provider: 'AshTech Pay', transactionId: reference, userId: ownerId, amountXAF: 0,
        status: 'PENDING', action: 'Validation de recharge boutique requise',
        source: 'ashtechpay-store-init', isStoreRecharge: true, storeId,
        storeName: txData.storeName, storeOwnerId: ownerId, customerEmail,
      });
      return res.json({ success: true, status: saved.status || 'OTP_REQUIRED', reference, ussdCode: response.data?.ussd_code || null, message: 'Un code de validation est requis.' });
    }
    if (!response.ok) {
      const message = response.data?.message || response.data?.error || 'Paiement refusé.';
      await setAshtechFailedUnlessCredited(transRef, ownerId, message, 'ashtechpay-store-init', response.data || null);
      return res.status(response.status >= 500 ? 502 : 400).json({ success: false, error: message });
    }
    const data = unwrapAshtechData(response.data);
    const transactionId = String(data.transaction_id || data.id || '').trim();
    if (!transactionId) throw new Error('Référence de paiement absente.');
    const flow = String(data.flow || '').toLowerCase() === 'wave' ? 'wave' : 'ussd_push';
    const saved = await setAshtechPendingUnlessFinal(transRef, {
      status: 'PENDING', ashtechTransactionId: transactionId,
      providerReference: data.reference || reference, flow,
      waveUrl: data.wave_url || null,
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      providerResponse: JSON.stringify(data).substring(0, 2000),
    });
    await upsertDepositOperationLog({
      provider: 'AshTech Pay', transactionId: reference, userId: ownerId, amountXAF: 0,
      status: 'PENDING', action: 'Recharge boutique initiée',
      source: 'ashtechpay-store-init', isStoreRecharge: true, storeId,
      storeName: txData.storeName, storeOwnerId: ownerId, customerEmail,
    });
    return res.json({
      success: true, status: saved.status || 'PENDING', reference, transactionId,
      flow, waveUrl: data.wave_url || null,
      message: flow === 'wave' ? 'Ouvrez le lien de paiement pour terminer.' : 'Validez la demande sur votre téléphone.',
    });
  } catch (error) {
    console.error('[AshTech Store checkout]:', error.message);
    return res.status(502).json({ success: false, error: error.message || 'Impossible d’initier le paiement.' });
  }
});

app.post('/api/ashtechpay/store/otp', async (req, res) => {
  const reference = String(req.body?.reference || '').trim();
  const storeId = String(req.body?.storeId || '').trim();
  const customerEmail = String(req.body?.email || '').trim();
  const otp = String(req.body?.otp || '').trim();
  if (!reference || !storeId || !customerEmail || !/^[0-9]{3,10}$/.test(otp)) return res.status(400).json({ success: false, error: 'Référence, boutique, e-mail et code valide requis.' });
  try {
    const transRef = db.collection('ashtechpayTransactions').doc(reference);
    const snap = await transRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Paiement introuvable.' });
    const tx = snap.data() || {};
    if (tx.isStoreRecharge !== true || tx.storeId !== storeId || String(tx.email || '').toLowerCase() !== customerEmail.toLowerCase()) return res.status(403).json({ success: false, error: 'Accès à cette recharge refusé.' });
    if (tx.status !== 'OTP_REQUIRED') return res.status(409).json({ success: false, error: 'Aucun code OTP attendu pour ce paiement.' });
    const response = await callAshtechPay('/v1/collect', 'POST', {
      user_id: ASHTECH_MERCHANT_USER_ID, amount: Number(tx.requestedAmount),
      currency: tx.currency, phone: tx.phone, operator: tx.operator,
      country_code: tx.countryCode, otp, reference: tx.providerReference,
      notify_url: tx.notifyUrl || (ashtechRequestBaseUrl(req) + '/api/ashtechpay/webhook'),
    });
    if (!response.ok) {
      const message = response.data?.message || response.data?.error || 'Code OTP refusé.';
      if (String(response.data?.error || '').toLowerCase() === 'otp_required') return res.status(400).json({ success: false, status: 'OTP_REQUIRED', error: message });
      await setAshtechFailedUnlessCredited(transRef, tx.userId, message, 'ashtechpay-store-otp', response.data || null);
      return res.status(response.status >= 500 ? 502 : 400).json({ success: false, error: message });
    }
    const data = unwrapAshtechData(response.data);
    const transactionId = String(data.transaction_id || data.id || '').trim();
    if (!transactionId) throw new Error('Référence de paiement absente après validation.');
    const flow = String(data.flow || '').toLowerCase() === 'wave' ? 'wave' : 'ussd_push';
    await setAshtechPendingUnlessFinal(transRef, {
      status: 'PENDING', ashtechTransactionId: transactionId,
      providerReference: data.reference || tx.providerReference,
      flow, waveUrl: data.wave_url || null,
      otpSubmittedAt: admin.firestore.FieldValue.serverTimestamp(),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      providerResponse: JSON.stringify(data).substring(0, 2000),
    });
    return res.json({ success: true, status: 'PENDING', reference, transactionId, flow, waveUrl: data.wave_url || null });
  } catch (error) {
    console.error('[AshTech Store OTP]:', error.message);
    return res.status(502).json({ success: false, error: error.message || 'Erreur de validation OTP.' });
  }
});

app.post('/api/ashtechpay/store/status', async (req, res) => {
  const reference = String(req.body?.reference || req.query?.reference || '').trim();
  const storeId = String(req.body?.storeId || req.query?.storeId || '').trim();
  const customerEmail = String(req.body?.email || req.query?.email || '').trim().toLowerCase();
  if (!reference || !storeId || !customerEmail) return res.status(400).json({ success: false, error: 'Référence, boutique et e-mail requis.' });
  try {
    const transRef = db.collection('ashtechpayTransactions').doc(reference);
    const snap = await transRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Paiement introuvable.' });
    const tx = snap.data() || {};
    if (tx.isStoreRecharge !== true || tx.storeId !== storeId || String(tx.email || '').toLowerCase() !== customerEmail.toLowerCase()) return res.status(403).json({ success: false, error: 'Accès à cette recharge refusé.' });
    if (tx.status === 'CONFIRMED') {
      const customerDoc = await db.collection('stores').doc(storeId).collection('customers').doc(String(tx.email || '').trim()).get();
      return res.json({ success: true, status: 'CONFIRMED', creditedAmountXAF: Number(tx.creditedAmountXAF || 0), newBalance: customerDoc.exists ? Number(customerDoc.data().balance || 0) : 0, reference });
    }
    if (!tx.ashtechTransactionId) return res.json({ success: true, status: tx.status || 'PENDING', reference, ussdCode: tx.ussdCode || null, waveUrl: tx.waveUrl || null, message: tx.failureReason || tx.providerMessage || null });
    const response = await callAshtechPay('/v1/transaction/' + encodeURIComponent(tx.ashtechTransactionId) + '?user_id=' + encodeURIComponent(ASHTECH_MERCHANT_USER_ID), 'GET');
    if (!response.ok) return res.status(502).json({ success: false, error: 'Impossible de vérifier le paiement auprès du prestataire.' });
    const providerData = unwrapAshtechData(response.data);
    const result = await applyAshtechProviderStatus(transRef, tx, providerData);
    if (result.status === 'CONFIRMED') {
      const customerDoc = await db.collection('stores').doc(storeId).collection('customers').doc(String(tx.email || '').trim()).get();
      const fresh = await transRef.get();
      return res.json({ success: true, status: 'CONFIRMED', creditedAmountXAF: Number(fresh.data()?.creditedAmountXAF || result.creditedAmountXAF || 0), newBalance: customerDoc.exists ? Number(customerDoc.data().balance || 0) : 0, reference });
    }
    return res.json({ success: true, status: result.status || 'PENDING', reference, providerStatus: providerData.status || null, message: result.message || null });
  } catch (error) {
    console.error('[AshTech Store status]:', error.message);
    return res.status(502).json({ success: false, error: error.message || 'Erreur de vérification du paiement.' });
  }
});

app.get('/api/ashtechpay/countries', checkAuth, async (req, res) => {
  try {
    const [countries,settings]=await Promise.all([getAshtechCountries(false,true),readAvailabilitySettings()]);
    const rule = settings.payment_ashtech || {};
    const sourceEnabled = rule.enabled !== false;
    const decorated = countries.map(country => {
      const blockedOperators = Array.isArray(rule.blockedOperators?.[country.code]) ? rule.blockedOperators[country.code] : [];
      const selectedOperators = Array.isArray(rule.countryMethods?.[country.code]) ? rule.countryMethods[country.code] : null;
      const countryAllowed = sourceEnabled && !(rule.blockedCountries || []).includes(country.code);
      const availableOperators = countryAllowed ? country.operators.filter(operator =>
        !blockedOperators.includes(operator) && (!selectedOperators || selectedOperators.includes(operator))) : [];
      return { ...country, available: countryAllowed && availableOperators.length > 0, blockedOperators, availableOperators };
    });
    res.set('Cache-Control','no-store, no-cache, must-revalidate, private');
    return res.json({success:true,countries:decorated,stale:!!ashtechCountriesCache.stale});
  } catch (error) {
    console.error('[Payment countries] Chargement impossible:', error.message);
    return res.status(503).json({ success: false, error: error.message || 'Liste des pays momentanément indisponible.' });
  }
});

app.post('/api/ashtechpay/checkout', checkAuth, async (req, res) => {
  const userId = req.user.uid;
  const amount = Number(req.body?.amount);
  const countryCode = String(req.body?.countryCode || '').trim().toUpperCase();
  const currency = String(req.body?.currency || '').trim().toUpperCase();
  const operator = String(req.body?.operator || '').trim();
  const phone = String(req.body?.phone || '').replace(/[^0-9]/g, '');

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return res.status(400).json({ success: false, error: 'Saisissez un montant entier supérieur à zéro.' });
  }
  if (!countryCode || !currency || !operator || phone.length < 7 || phone.length > 15) {
    return res.status(400).json({ success: false, error: 'Pays, opérateur, numéro et montant sont requis.' });
  }
  const webhookSecret = String(process.env.ASHTECH_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret.startsWith('whsec_')) {
    return res.status(503).json({
      success: false,
      unavailable: true,
      error: 'Le secret webhook Direct API AshTech doit être le secret whsec_… actif du tableau de bord. Aucune collecte ne sera lancée avant sa configuration.',
    });
  }

  try {
    getAshtechApiKey();
  } catch (error) {
    return res.status(503).json({ success: false, unavailable: true, error: error.message });
  }

  let country;
  try {
    // Réutiliser un catalogue récent, puis le cache vérifié ou le catalogue
    // de secours si le endpoint /countries est momentanément indisponible.
    // Le endpoint /v1/collect reste l'autorité finale pour valider le pays,
    // la devise et l'opérateur avant d'accepter la transaction.
    const countries = await getAshtechCountries(false, true);
    country = countries.find(row => row.code === countryCode);
  } catch (error) {
    return res.status(503).json({ success: false, error: 'Le service de paiement ne peut pas confirmer ce pays actuellement. Réessayez dans quelques instants.' });
  }
  if (!country) return res.status(400).json({ success: false, error: 'Ce pays n’est pas actuellement pris en charge.' });

  // Le crédit suit le montant du paiement confirmé par AshTech, sans conversion secondaire.

  const ashtechSettings=await readAvailabilitySettings();
  const ashtechRule=ashtechSettings.payment_ashtech||{};
  if(ashtechRule.enabled===false||ashtechRule.blockedCountries?.includes(countryCode))return res.status(503).json({success:false,unavailable:true,error:'Ce paiement est temporairement indisponible dans votre pays.'});
  if(Array.isArray(ashtechRule.blockedOperators?.[countryCode])&&ashtechRule.blockedOperators[countryCode].includes(operator))return res.status(503).json({success:false,unavailable:true,error:'Cet opérateur est temporairement indisponible.'});
  if(Array.isArray(ashtechRule.countryMethods?.[countryCode])&&!ashtechRule.countryMethods[countryCode].includes(operator))return res.status(503).json({success:false,unavailable:true,error:'Cet opérateur n’est pas activé pour ce pays.'});
  if (country.currency !== currency) {
    return res.status(400).json({ success: false, error: 'La devise ne correspond pas au pays sélectionné.' });
  }
  if (!country.operators.includes(operator)) {
    return res.status(400).json({ success: false, error: 'Cet opérateur n’est plus disponible pour le pays sélectionné.' });
  }

  const reference = 'SBH-AST-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(5).toString('hex').toUpperCase();
  const transRef = db.collection('ashtechpayTransactions').doc(reference);
  const notifyUrl = ashtechRequestBaseUrl(req) + '/api/ashtechpay/webhook';

  const transactionData = {
    reference,
    userId,
    merchantUserId: ASHTECH_MERCHANT_USER_ID,
    provider: 'AshTech Pay',
    requestedAmount: amount,
    requestedCurrency: currency,
    amount: amount,
    currency,
    countryCode,
    countryName: country.name,
    phone,
    operator,
    notifyUrl,
    status: 'INITIATING',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    dateInitiated: admin.firestore.FieldValue.serverTimestamp(),
    creditedAmountXAF: null,
  };

  try {
    await transRef.set(transactionData);
    const response = await callAshtechPay('/v1/collect', 'POST', {
      user_id: ASHTECH_MERCHANT_USER_ID,
      amount,
      currency,
      phone,
      operator,
      country_code: countryCode,
      reference,
      notify_url: notifyUrl,
    });

    if (response.status === 400 && String(response.data?.error || '').toLowerCase() === 'otp_required') {
      // La documentation précise que certains flux OTP ne renvoient pas de référence de session :
      // dans ce cas, il faut conserver la référence marchand déjà envoyée à la première collecte.
      const providerReference = String(response.data?.reference || reference).trim();
      const otpSaved = await setAshtechPendingUnlessFinal(transRef, {
        status: 'OTP_REQUIRED',
        providerReference,
        ussdCode: response.data?.ussd_code || null,
        providerMessage: response.data?.message || 'Code de validation requis.',
        lastChecked: admin.firestore.FieldValue.serverTimestamp(),
        providerResponse: JSON.stringify(response.data).substring(0, 2000),
      });
      if (otpSaved.status === 'CONFIRMED') {
        return res.json({ success: true, status: 'CONFIRMED', reference, creditedAmountXAF: otpSaved.creditedAmountXAF || 0 });
      }
      if (otpSaved.status === 'FAILED') {
        return res.json({ success: true, status: 'FAILED', reference, message: otpSaved.failureReason || 'Paiement échoué.' });
      }
      await upsertDepositOperationLog({ provider: 'AshTech Pay', transactionId: reference, userId, amountXAF: 0, status: 'PENDING', action: 'Validation OTP requise', source: 'ashtechpay-init' });
      return res.json({
        success: true,
        status: 'OTP_REQUIRED',
        reference,
        providerReference,
        ussdCode: response.data?.ussd_code || null,
        message: response.data?.message || 'Un code de validation est requis.',
      });
    }

    if (!response.ok) {
      const message = response.data?.message || response.data?.error || 'AshTech Pay a refusé la demande de paiement.';
      const finalStatus = await setAshtechFailedUnlessCredited(transRef, userId, message, 'ashtechpay-init', response.data || null);
      if (finalStatus === 'CONFIRMED') {
        const fresh = await transRef.get();
        return res.json({ success: true, status: 'CONFIRMED', reference, creditedAmountXAF: fresh.data()?.creditedAmountXAF || 0 });
      }
      return res.status(response.status >= 500 ? 502 : 400).json({ success: false, error: message });
    }

    const data = unwrapAshtechData(response.data);
    const transactionId = String(data.transaction_id || data.id || '').trim();
    if (!transactionId) throw new Error('AshTech n’a pas retourné d’identifiant de transaction.');
    const flow = String(data.flow || '').toLowerCase() === 'wave' ? 'wave' : 'ussd_push';

    const saved = await setAshtechPendingUnlessFinal(transRef, {
      status: 'PENDING',
      ashtechTransactionId: transactionId,
      providerReference: data.reference || reference,
      flow,
      waveUrl: data.wave_url || null,
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      providerResponse: JSON.stringify(data).substring(0, 2000),
    });
    if (saved.status === 'CONFIRMED') {
      return res.json({ success: true, status: 'CONFIRMED', reference, creditedAmountXAF: saved.creditedAmountXAF || 0 });
    }
    if (saved.status === 'FAILED') {
      return res.json({ success: true, status: 'FAILED', reference, message: saved.failureReason || 'Paiement échoué.' });
    }
    await upsertDepositOperationLog({ provider: 'AshTech Pay', transactionId: reference, userId, amountXAF: 0, status: 'PENDING', action: 'Recharge initiée', source: 'ashtechpay-init' });

    return res.json({
      success: true,
      status: 'PENDING',
      reference,
      transactionId,
      flow,
      waveUrl: data.wave_url || null,
      message: flow === 'wave'
        ? 'Ouvrez le lien Wave pour terminer le paiement.'
        : 'Validez la demande de paiement sur votre téléphone.',
    });
  } catch (error) {
    console.error('[AshTech Pay] Initiation:', error.message);
    await setAshtechFailedUnlessCredited(
      transRef, userId,
      error.message || 'Erreur lors de la création du paiement.',
      'ashtechpay-init'
    ).catch(() => {});
    return res.status(502).json({ success: false, error: error.message || 'Impossible d’initier le paiement AshTech.' });
  }
});

app.post('/api/ashtechpay/otp', checkAuth, async (req, res) => {
  const userId = req.user.uid;
  const reference = String(req.body?.reference || '').trim();
  const otp = String(req.body?.otp || '').trim();
  if (!reference || !/^[0-9]{3,10}$/.test(otp)) {
    return res.status(400).json({ success: false, error: 'Référence et code OTP valide requis.' });
  }

  const transRef = db.collection('ashtechpayTransactions').doc(reference);
  try {
    const transDoc = await transRef.get();
    if (!transDoc.exists) return res.status(404).json({ success: false, error: 'Recharge introuvable.' });
    const transData = transDoc.data() || {};
    if (transData.userId !== userId) return res.status(403).json({ success: false, error: 'Accès non autorisé.' });
    if (transData.status !== 'OTP_REQUIRED') return res.status(409).json({ success: false, error: 'Cette recharge n’attend pas de code OTP.' });

    const response = await callAshtechPay('/v1/collect', 'POST', {
      user_id: ASHTECH_MERCHANT_USER_ID,
      amount: Number(transData.requestedAmount),
      currency: transData.currency,
      phone: transData.phone,
      operator: transData.operator,
      country_code: transData.countryCode,
      otp,
      reference: transData.providerReference,
      notify_url: transData.notifyUrl || (ashtechRequestBaseUrl(req) + '/api/ashtechpay/webhook'),
    });

    if (!response.ok) {
      const message = response.data?.message || response.data?.error || 'Le code OTP a été refusé.';
      if (String(response.data?.error || '').toLowerCase() === 'otp_required') {
        const otpSaved = await setAshtechPendingUnlessFinal(transRef, {
          status: 'OTP_REQUIRED',
          ussdCode: response.data?.ussd_code || transData.ussdCode || null,
          providerMessage: message,
          lastChecked: admin.firestore.FieldValue.serverTimestamp(),
        });
        if (otpSaved.status === 'CONFIRMED') {
          return res.json({ success: true, status: 'CONFIRMED', reference, creditedAmountXAF: otpSaved.creditedAmountXAF || 0 });
        }
        if (otpSaved.status === 'FAILED') {
          return res.json({ success: true, status: 'FAILED', reference, message: otpSaved.failureReason || 'Paiement échoué.' });
        }
        return res.status(400).json({ success: false, status: 'OTP_REQUIRED', error: message, ussdCode: response.data?.ussd_code || transData.ussdCode || null });
      }
      const finalStatus = await setAshtechFailedUnlessCredited(transRef, userId, message, 'ashtechpay-otp', response.data || null);
      if (finalStatus === 'CONFIRMED') {
        const fresh = await transRef.get();
        return res.json({ success: true, status: 'CONFIRMED', reference, creditedAmountXAF: fresh.data()?.creditedAmountXAF || 0 });
      }
      return res.status(response.status >= 500 ? 502 : 400).json({ success: false, error: message });
    }

    const data = unwrapAshtechData(response.data);
    const transactionId = String(data.transaction_id || data.id || '').trim();
    if (!transactionId) throw new Error('AshTech n’a pas retourné d’identifiant après validation OTP.');
    const flow = String(data.flow || '').toLowerCase() === 'wave' ? 'wave' : 'ussd_push';
    const saved = await setAshtechPendingUnlessFinal(transRef, {
      status: 'PENDING',
      ashtechTransactionId: transactionId,
      providerReference: data.reference || transData.providerReference,
      flow,
      waveUrl: data.wave_url || null,
      otpSubmittedAt: admin.firestore.FieldValue.serverTimestamp(),
      lastChecked: admin.firestore.FieldValue.serverTimestamp(),
      providerResponse: JSON.stringify(data).substring(0, 2000),
    });
    if (saved.status === 'CONFIRMED') {
      return res.json({ success: true, status: 'CONFIRMED', reference, creditedAmountXAF: saved.creditedAmountXAF || 0 });
    }
    if (saved.status === 'FAILED') {
      return res.json({ success: true, status: 'FAILED', reference, message: saved.failureReason || 'Paiement échoué.' });
    }
    await upsertDepositOperationLog({ provider: 'AshTech Pay', transactionId: reference, userId, amountXAF: 0, status: 'PENDING', action: 'OTP validé, paiement en cours', source: 'ashtechpay-otp' });
    return res.json({
      success: true,
      status: 'PENDING',
      reference,
      transactionId,
      flow,
      waveUrl: data.wave_url || null,
      message: flow === 'wave' ? 'Ouvrez le lien Wave pour terminer le paiement.' : 'Code reçu. Validez la demande de paiement sur votre téléphone.',
    });
  } catch (error) {
    console.error('[AshTech Pay] Validation OTP:', error.message);
    return res.status(502).json({ success: false, error: error.message || 'Erreur pendant la validation OTP.' });
  }
});

app.get('/api/ashtechpay/history', checkAuth, async (req, res) => {
  try {
    const snapshot = await db.collection('ashtechpayTransactions')
      .where('userId', '==', req.user.uid)
      .limit(100)
      .get();
    const transactions = snapshot.docs.map(doc => {
      const data = doc.data() || {};
      return {
        id: doc.id,
        reference: data.reference || doc.id,
        provider: 'AshTech Pay',
        status: data.status || 'PENDING',
        requestedAmount: Number(data.requestedAmount || 0),
        requestedCurrency: data.requestedCurrency || data.currency || '',
        creditedAmountXAF: data.creditedAmountXAF == null ? null : Number(data.creditedAmountXAF),
        countryCode: data.countryCode || null,
        countryName: data.countryName || null,
        createdAtMs: getTimestampMs(data.createdAt || data.dateInitiated),
      };
    }).sort((a, b) => b.createdAtMs - a.createdAtMs);
    return res.json({ success: true, transactions });
  } catch (error) {
    console.error('[AshTech Pay] Historique:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger votre historique AshTech.' });
  }
});


app.get('/api/ashtechpay/claims', checkAuth, async (req, res) => {
  try {
    const collection = db.collection('ashtechpayRechargeClaims');
    const uid = String(req.user.uid || '').trim();
    // Les anciennes versions utilisaient plusieurs noms de champ pour le propriétaire.
    const snapshots = await Promise.all([
      collection.where('userId', '==', uid).limit(100).get(),
      collection.where('uid', '==', uid).limit(100).get(),
      collection.where('customerId', '==', uid).limit(100).get(),
      collection.where('user_id', '==', uid).limit(100).get(),
      collection.where('userID', '==', uid).limit(100).get(),
      collection.where('customerUid', '==', uid).limit(100).get(),
      collection.where('clientId', '==', uid).limit(100).get(),
    ]);
    const docs = new Map();
    snapshots.forEach(snapshot => snapshot.docs.forEach(doc => docs.set(doc.id, doc)));
    const claims = [...docs.values()].map(doc => {
      const data = doc.data() || {};
      const rawStatus = String(data.status || data.decision || data.decisionStatus || 'pending').trim().toLowerCase();
      const status = ['accepted', 'credited', 'validated', 'success', 'confirmed'].includes(rawStatus) ? 'approved'
        : ['declined', 'denied', 'refused'].includes(rawStatus) ? 'rejected' : rawStatus || 'pending';
      const createdAt = data.createdAt || data.created_at || data.submittedAt || data.submitted_at || data.timestamp || data.date;
      return {
        id: doc.id,
        transactionReference: data.transactionReference || data.reference || data.paymentReference || data.transactionId || data.ashtechTransactionId || '',
        status,
        adminNote: data.adminNote || data.decisionNote || data.reason || '',
        customerEmailSubject: data.customerEmailSubject || '',
        customerMessage: data.customerMessage || data.emailBody || '',
        customerEmailStatus: data.customerEmailStatus || data.emailStatus || '',
        customerEmailError: data.customerEmailError || '',
        acceptedAmountXAF: data.acceptedAmountXAF == null ? (data.creditedAmountXAF == null ? null : Number(data.creditedAmountXAF)) : Number(data.acceptedAmountXAF),
        createdAt: financeTimestampIso(createdAt),
        processedAt: financeTimestampIso(data.processedAt || data.updatedAt || data.decidedAt),
      };
    }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    res.set('Cache-Control', 'no-store, private');
    return res.json({ success: true, claims });
  } catch (error) {
    console.error('[AshTech Pay] Réclamations utilisateur:', error.stack || error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger vos réclamations : ' + String(error.message || 'erreur Firestore').slice(0, 250) });
  }
});

app.post('/api/ashtechpay/claims', checkAuth, async (req, res) => {
  const userId = String(req.user.uid || '').trim();
  const reference = String(req.body?.reference || '').trim().slice(0, 180);
  const message = String(req.body?.message || '').trim().slice(0, 1000);
  const screenshots = Array.isArray(req.body?.screenshots) ? req.body.screenshots.slice(0, 3) : [];
  if (!reference) return res.status(400).json({ success: false, error: 'Référence de recharge requise.' });
  if (screenshots.length < 1 || screenshots.length > 2) return res.status(400).json({ success: false, error: 'Ajoutez une ou deux captures d’écran du paiement.' });
  if (!screenshots.every(url => typeof url === 'string' && url.startsWith('https://res.cloudinary.com/do83voiqy/image/upload/'))) return res.status(400).json({ success: false, error: 'Une capture fournie ne provient pas de notre espace Cloudinary.' });
  const paymentRef = db.collection('ashtechpayTransactions').doc(reference);
  const claimId = crypto.createHash('sha256').update('ashtech-claim|' + userId + '|' + reference).digest('hex');
  const claimRef = db.collection('ashtechpayRechargeClaims').doc(claimId);
  const userRef = db.collection('users').doc(userId);
  try {
    const result = await db.runTransaction(async transaction => {
      const [paymentDoc, claimDoc, userDoc] = await Promise.all([transaction.get(paymentRef), transaction.get(claimRef), transaction.get(userRef)]);
      if (!paymentDoc.exists) { const error = new Error('Cette référence AshTech est introuvable. Ouvrez la recharge depuis votre historique puis réessayez.'); error.statusCode = 404; throw error; }
      const payment = paymentDoc.data() || {};
      if (payment.userId !== userId) { const error = new Error('Cette recharge ne correspond pas à votre compte.'); error.statusCode = 403; throw error; }
      if (payment.status === 'CONFIRMED' || payment.creditedAt) { const error = new Error('Cette recharge est déjà confirmée et créditée.'); error.statusCode = 409; throw error; }
      if (claimDoc.exists) return { alreadyExists: true, status: (claimDoc.data() || {}).status || 'pending' };
      const user = userDoc.exists ? userDoc.data() || {} : {};
      const claim = {
        userId, userName: user.displayName || user.username || user.name || req.user.name || 'Client',
        userEmail: user.email || req.user.email || null,
        transactionReference: reference, ashtechTransactionId: payment.ashtechTransactionId || null,
        providerStatus: payment.status || 'PENDING', requestedAmount: Number(payment.requestedAmount || 0),
        requestedCurrency: String(payment.requestedCurrency || payment.currency || '').toUpperCase(),
        countryCode: payment.countryCode || null, countryName: payment.countryName || null,
        message, screenshots, status: 'pending', adminAlertEmailStatus: 'pending',
        createdAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      transaction.set(claimRef, claim);
      return { alreadyExists: false, status: 'pending', userName: claim.userName, userEmail: claim.userEmail, requestedAmount: claim.requestedAmount, requestedCurrency: claim.requestedCurrency, countryName: claim.countryName, providerStatus: claim.providerStatus };
    });
    let adminNotificationSent = false;
    let adminNotificationError = null;
    if (!result.alreadyExists) {
      const notification = await sendRechargeClaimAdminAlert({
        userName: result.userName, userEmail: result.userEmail, reference,
        amount: result.requestedAmount, currency: result.requestedCurrency,
        country: result.countryName, providerStatus: result.providerStatus, screenshots,
      }).catch(error => ({ success: false, error: error.message || 'Échec de notification.' }));
      adminNotificationSent = Boolean(notification && notification.success);
      adminNotificationError = adminNotificationSent ? null : String(notification && notification.error || 'Notification non envoyée');
      try {
        await claimRef.set({
          adminAlertEmailStatus: adminNotificationSent ? 'sent' : 'failed',
          adminAlertEmailSentAt: adminNotificationSent ? admin.firestore.FieldValue.serverTimestamp() : null,
          adminAlertEmailError: adminNotificationError,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      } catch (saveError) {
        console.warn('[AshTech Pay] État de notification admin non enregistré:', saveError.message);
      }
    }
    res.set('Cache-Control', 'no-store, private');
    return res.status(result.alreadyExists ? 200 : 201).json({
      success: true, ...result, adminNotificationSent,
      message: result.alreadyExists ? 'Une réclamation existe déjà pour cette recharge.' : 'Votre réclamation a été transmise au support.',
    });
  } catch (error) {
    console.error('[AshTech Pay] Réclamation client:', error.message);
    return res.status(error.statusCode || 500).json({ success: false, error: error.statusCode ? error.message : 'Impossible d’envoyer votre réclamation. Réessayez.' });
  }
});
app.post('/api/ashtechpay/status', checkAuth, async (req, res) => {
  const userId = req.user.uid;
  const reference = String(req.body?.reference || req.query?.reference || '').trim();
  if (!reference) return res.status(400).json({ success: false, error: 'Référence de recharge requise.' });

  try {
    const transRef = db.collection('ashtechpayTransactions').doc(reference);
    const transDoc = await transRef.get();
    if (!transDoc.exists) return res.status(404).json({ success: false, error: 'Recharge introuvable.' });
    const transData = transDoc.data() || {};
    if (transData.userId !== userId) return res.status(403).json({ success: false, error: 'Accès non autorisé.' });

    if (transData.status === 'CONFIRMED') {
      const userDoc = await db.collection('users').doc(userId).get();
      return res.json({
        success: true,
        status: 'CONFIRMED',
        creditedAmountXAF: Number(transData.creditedAmountXAF || 0),
        newBalance: userDoc.exists ? Number(userDoc.data().balance || 0) : 0,
        reference,
      });
    }
    if (!transData.ashtechTransactionId) {
      return res.json({
        success: true,
        status: transData.status || 'PENDING',
        reference,
        ussdCode: transData.ussdCode || null,
        providerMessage: transData.providerMessage || null,
        message: transData.conversionFailureReason || transData.failureReason || null,
        conversionFailureReason: transData.conversionFailureReason || null,
        flow: transData.flow || null,
        waveUrl: transData.waveUrl || null,
      });
    }

    const response = await callAshtechPay('/v1/transaction/' + encodeURIComponent(transData.ashtechTransactionId) + '?user_id=' + encodeURIComponent(ASHTECH_MERCHANT_USER_ID), 'GET');
    if (!response.ok) {
      return res.status(502).json({ success: false, error: response.data?.message || 'Impossible de vérifier le statut auprès d’AshTech Pay.' });
    }
    const providerData = unwrapAshtechData(response.data);
    const result = await applyAshtechProviderStatus(transRef, transData, providerData);
    if (result.status === 'CONFIRMED') {
      const userDoc = await db.collection('users').doc(userId).get();
      const freshDoc = await transRef.get();
      return res.json({
        success: true,
        status: 'CONFIRMED',
        creditedAmountXAF: Number(freshDoc.data()?.creditedAmountXAF || result.creditedAmountXAF || 0),
        newBalance: userDoc.exists ? Number(userDoc.data().balance || 0) : 0,
        reference,
      });
    }
    const freshStatusDoc = await transRef.get();
    const freshStatusData = freshStatusDoc.exists ? freshStatusDoc.data() || {} : {};
    return res.json({
      success: true,
      status: result.status,
      reference,
      providerStatus: providerData.status || null,
      conversionFailureReason: freshStatusData.conversionFailureReason || null,
      message: result.message || freshStatusData.conversionFailureReason || null,
      conversionId: freshStatusData.ashtechConversionId || null,
      flow: transData.flow || null,
      waveUrl: transData.waveUrl || null,
    });
  } catch (error) {
    console.error('[AshTech Pay] Vérification:', error.message);
    return res.status(502).json({ success: false, error: error.message || 'Erreur lors de la vérification AshTech.' });
  }
});

app.post('/api/ashtechpay/webhook', async (req, res) => {
  if (!ashtechWebhookSignatureMatches(req)) {
    return res.status(401).json({ received: false, error: 'Signature webhook AshTech invalide ou expirée.' });
  }

  const event = String(req.body?.event || '').toLowerCase().trim();
  const eventId = String(req.headers['x-ashtech-event-id'] || '').trim();
  const reference = String(req.body?.merchant_reference || req.body?.reference || '').trim();
  const transactionId = String(req.body?.transaction_id || '').trim();
  const conversionId = String(req.body?.conversion_id || req.body?.id || transactionId).trim();

  try {
    if (event === 'conversion.completed' || event === 'conversion.failed') {
      const conversionDoc = await findAshtechConversionTransaction(reference, conversionId);
      if (!conversionDoc) return res.status(200).json({ received: true, ignored: true });

      const transRef = db.collection('ashtechpayTransactions').doc(conversionDoc.id);
      const transData = conversionDoc.data() || {};
      if (eventId && transData.lastWebhookEventId === eventId) {
        return res.status(200).json({ received: true, duplicate: true });
      }
      const idToCheck = String(transData.ashtechConversionId || conversionId || '').trim();
      if (!idToCheck) return res.status(503).json({ received: false, deferred: true });

      const response = await callAshtechPay(
        '/v1/conversions/' + encodeURIComponent(idToCheck) + '?user_id=' + encodeURIComponent(ASHTECH_MERCHANT_USER_ID),
        'GET'
      );
      if (!response.ok) {
        return res.status(503).json({ received: false, deferred: true, error: 'Statut de conversion AshTech momentanément indisponible.' });
      }

      const result = await applyAshtechConversionProviderStatus(
        transRef,
        { ...transData, ashtechConversionId: idToCheck },
        unwrapAshtechData(response.data)
      );
      await transRef.update({
        lastWebhookEventId: eventId || null,
        lastWebhookEvent: event,
        lastWebhookAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
      return res.status(200).json({ received: true, status: result.status });
    }

    const transDoc = await findAshtechTransaction(reference, transactionId);
    if (!transDoc) return res.status(200).json({ received: true, ignored: true });

    const transRef = db.collection('ashtechpayTransactions').doc(transDoc.id);
    const transData = transDoc.data() || {};
    if (eventId && transData.lastWebhookEventId === eventId) {
      return res.status(200).json({ received: true, duplicate: true });
    }

    if (event === 'payment.failed') {
      const finalStatus = await setAshtechFailedUnlessCredited(
        transRef, transData.userId,
        'Paiement refusé ou annulé chez AshTech Pay.',
        'ashtechpay-webhook',
        req.body || null
      );
      await transRef.update({
        lastWebhookEventId: eventId || null,
        lastWebhookEvent: event,
        lastWebhookAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(() => {});
      return res.status(200).json({ received: true, status: finalStatus });
    }

    if (event !== 'payment.completed' || !transactionId) {
      return res.status(200).json({ received: true, ignored: true });
    }

    const response = await callAshtechPay(
      '/v1/transaction/' + encodeURIComponent(transactionId) + '?user_id=' + encodeURIComponent(ASHTECH_MERCHANT_USER_ID),
      'GET'
    );
    if (!response.ok) {
      return res.status(503).json({ received: false, deferred: true, error: 'Statut de paiement AshTech momentanément indisponible.' });
    }

    const providerData = unwrapAshtechData(response.data);
    if (normalizeAshtechStatus(providerData.status) !== 'CONFIRMED') {
      return res.status(503).json({ received: false, deferred: true });
    }

    const result = await applyAshtechProviderStatus(transRef, transData, providerData);
    await transRef.update({
      lastWebhookEventId: eventId || null,
      lastWebhookEvent: event,
      lastWebhookAt: admin.firestore.FieldValue.serverTimestamp(),
    }).catch(() => {});
    return res.status(200).json({ received: true, status: result.status });
  } catch (error) {
    console.error('[AshTech Pay] Erreur webhook:', error.message);
    // Une erreur transitoire doit provoquer une nouvelle livraison côté AshTech.
    return res.status(503).json({ received: false, deferred: true });
  }
});

// Une seule ligne de journal par recharge, mise à jour à chaque changement
// d'état. Cela conserve l'historique utile sans créer des doublons à chaque
// vérification du statut par le client.
async function upsertDepositOperationLog(details = {}) {
  const provider = String(details.provider || 'Inconnu');
  const transactionId = String(details.transactionId || '').trim();
  if (!transactionId) return;
  const id = `deposit_${sha256Short(`${provider}|${transactionId}`)}`;
  try {
    await db.collection('adminOperationLogs').doc(id).set({
      type: details.status === 'CONFIRMED' ? 'deposit_credit' : 'deposit_transaction',
      category: 'recharge',
      action: details.action || (details.status === 'CONFIRMED' ? 'Recharge créditée' : 'Tentative de recharge'),
      userId: details.userId || null,
      amountXAF: Number(details.amountXAF || 0),
      provider,
      transactionId,
      status: String(details.status || 'PENDING').toUpperCase(),
      balanceBefore: details.balanceBefore == null ? null : Number(details.balanceBefore),
      balanceAfter: details.balanceAfter == null ? null : Number(details.balanceAfter),
      source: details.source || 'payment-api',
      isStoreRecharge: details.isStoreRecharge === true,
      storeId: details.storeId || null,
      storeName: details.storeName || null,
      storeOwnerId: details.storeOwnerId || null,
      customerEmail: details.customerEmail || null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  } catch (error) {
    console.warn('[Audit] Journal de recharge non enregistré:', error.message);
  }
}

function normalizeWhatsappNumber(input) {
  if (!input) return '';
  let digits = String(input).replace(/[^0-9]/g, '');
  digits = digits.replace(/^00+/, '');
  return digits;
}

app.post('/api/track-dashboard-visit', async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!userId) return res.json({ success: true, shouldShowPromo: false });

    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();

    const visitCount = userDoc.exists ? (userDoc.data().dashboardVisitCount || 0) : 0;
    const lastPromoSeen = userDoc.exists ? userDoc.data().lastPromoSeen : null;
    const lastPromoMs = getTimestampMs(lastPromoSeen);

    const PROMO_COOLDOWN_MS = 4 * 60 * 60 * 1000;
    const shouldShowPromo = !lastPromoMs || (Date.now() - lastPromoMs) > PROMO_COOLDOWN_MS;

    await userRef.set({
      dashboardVisitCount: visitCount + 1,
      lastDashboardVisit: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    await bumpDailyCounter('dashboardVisits');

    return res.json({ success: true, shouldShowPromo });
  } catch (error) {
    console.error('Erreur /api/track-dashboard-visit:', error);
    return res.json({ success: false, shouldShowPromo: false });
  }
});

app.post('/api/track-store-visit', async (req, res) => {
  const storeId = String(req.body?.storeId || '').trim();
  const visitorId = String(req.body?.visitorId || '').trim();
  const dayKey = String(req.body?.dayKey || '').trim();
  if (!/^[A-Za-z0-9_-]{3,100}$/.test(storeId) || !/^[A-Za-z0-9_-]{8,120}$/.test(visitorId) || !/^\d{8}$/.test(dayKey)) {
    return res.status(400).json({ success: false, error: 'Données de visite invalides.' });
  }
  try {
    const storeRef = db.collection('stores').doc(storeId);
    const visitRef = storeRef.collection('visitSessions').doc(dayKey + '_' + sha256Short(visitorId));
    const result = await db.runTransaction(async transaction => {
      const [storeDoc, visitDoc] = await Promise.all([transaction.get(storeRef), transaction.get(visitRef)]);
      if (!storeDoc.exists || String((storeDoc.data() || {}).status || '').toLowerCase() !== 'published') return { tracked: false, reason: 'unpublished' };
      if (visitDoc.exists) return { tracked: false, duplicate: true };
      transaction.create(visitRef, { visitorHash: sha256Short(visitorId), dayKey, createdAt: admin.firestore.FieldValue.serverTimestamp() });
      transaction.set(storeRef.collection('visitStats').doc(dayKey), { visits: admin.firestore.FieldValue.increment(1), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      transaction.update(storeRef, {
        'analytics.totalVisits': admin.firestore.FieldValue.increment(1),
        'analytics.lastVisitAt': admin.firestore.FieldValue.serverTimestamp(),
      });
      return { tracked: true };
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('[Store visits]:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible d’enregistrer la visite.' });
  }
});

app.post('/api/mark-promo-seen', async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!userId) return res.json({ success: false });
    await db.collection('users').doc(userId).set({
      lastPromoSeen: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    return res.json({ success: true });
  } catch (error) {
    console.error('Erreur /api/mark-promo-seen:', error);
    return res.json({ success: false });
  }
});

app.get('/api/check-gift-eligibility', checkAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const ip  = getClientIp(req);
    const ipHash = sha256Short('ip:' + ip);

    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists && userDoc.data().welcomeGiftClaimed === true) {
      return res.json({ eligible: false, reason: 'already_claimed' });
    }

    const ipDoc = await db.collection('welcomeGiftIps').doc(ipHash).get();
    if (ipDoc.exists) {
      return res.json({ eligible: false, reason: 'ip_already_claimed' });
    }

    if (userDoc.exists) {
      const createdMs = getTimestampMs(userDoc.data().createdAt);
      if (createdMs && (Date.now() - createdMs) > 7 * 24 * 60 * 60 * 1000) {
        return res.json({ eligible: false, reason: 'account_too_old' });
      }
    }

    return res.json({ eligible: true });
  } catch (error) {
    console.error('Erreur /api/check-gift-eligibility:', error);
    return res.json({ eligible: false, reason: 'error' });
  }
});

app.post('/api/claim-welcome-gift', checkAuth, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { giftType, whatsapp, platform, link } = req.body || {};

    if (!giftType || !['money', 'likes', 'tiktok'].includes(giftType)) {
      return res.status(400).json({ success: false, error: 'Type de cadeau invalide.' });
    }

    const whatsappClean = normalizeWhatsappNumber(whatsapp);
    if (!whatsappClean || whatsappClean.length < 8) {
      return res.status(400).json({ success: false, error: 'Numéro WhatsApp invalide.' });
    }
    if (giftType === 'likes') {
      if (!platform || !link) {
        return res.status(400).json({ success: false, error: 'Plateforme et lien requis.' });
      }
    }
    if (giftType === 'tiktok') {
      if (!link) {
        return res.status(400).json({ success: false, error: 'Lien TikTok requis.' });
      }
    }

    const ip = getClientIp(req);
    const ipHash      = sha256Short('ip:' + ip);
    const phoneHash   = sha256Short('phone:' + whatsappClean);
    const emailHash   = req.user.email ? sha256Short('email:' + req.user.email.toLowerCase()) : null;

    const userRef  = db.collection('users').doc(uid);
    const ipRef    = db.collection('welcomeGiftIps').doc(ipHash);
    const phoneRef = db.collection('welcomeGiftPhones').doc(phoneHash);
    const emailRef = emailHash ? db.collection('welcomeGiftEmails').doc(emailHash) : null;

    await db.runTransaction(async (t) => {
      const userDoc  = await t.get(userRef);
      const ipDoc    = await t.get(ipRef);
      const phoneDoc = await t.get(phoneRef);
      const emailDoc = emailRef ? await t.get(emailRef) : null;

      if (userDoc.exists && userDoc.data().welcomeGiftClaimed === true) {
        throw new Error('ALREADY_CLAIMED');
      }
      if (ipDoc.exists) {
        throw new Error('IP_ALREADY_CLAIMED');
      }
      if (phoneDoc.exists) {
        throw new Error('PHONE_ALREADY_CLAIMED');
      }
      if (emailDoc && emailDoc.exists) {
        throw new Error('EMAIL_ALREADY_CLAIMED');
      }
      if (userDoc.exists) {
        const createdMs = getTimestampMs(userDoc.data().createdAt);
        if (createdMs && (Date.now() - createdMs) > 7 * 24 * 60 * 60 * 1000) {
          throw new Error('ACCOUNT_TOO_OLD');
        }
      }

      const uData = userDoc.exists ? userDoc.data() : {};
      const denormUserName = uData.displayName || uData.username || uData.name || req.user.name || null;
      const denormEmail    = uData.email || req.user.email || null;
      const denormCountry  = uData.country || null;

      const claimRef = db.collection('welcomeGiftClaims').doc();
      t.set(claimRef, {
        userId: uid,
        email: denormEmail,
        userName: denormUserName,
        country: denormCountry,
        giftType,
        whatsapp: whatsappClean,
        platform: platform || null,
        link: link || null,
        ipHash,
        status: 'pending',
        provider: null,
        providerOrderId: null,
        adminNote: null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      t.set(ipRef, {
        userId: uid, giftType,
        claimedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      t.set(phoneRef, {
        userId: uid, giftType,
        claimedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      if (emailRef) {
        t.set(emailRef, {
          userId: uid, giftType,
          claimedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      t.set(userRef, {
        welcomeGiftClaimed: true,
        welcomeGiftType: giftType,
        welcomeGiftClaimedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    });

    return res.json({ success: true });
  } catch (error) {
    const msg = error.message || '';
    if (msg === 'ALREADY_CLAIMED') {
      return res.status(400).json({ success: false, error: 'Vous avez déjà réclamé votre cadeau de bienvenue.' });
    }
    if (msg === 'IP_ALREADY_CLAIMED') {
      return res.status(400).json({ success: false, error: 'Un cadeau de bienvenue a déjà été réclamé depuis cet appareil.' });
    }
    if (msg === 'PHONE_ALREADY_CLAIMED') {
      return res.status(400).json({ success: false, error: 'Ce numéro WhatsApp a déjà été utilisé pour un cadeau de bienvenue.' });
    }
    if (msg === 'EMAIL_ALREADY_CLAIMED') {
      return res.status(400).json({ success: false, error: 'Un cadeau a déjà été réclamé avec cette adresse e-mail.' });
    }
    if (msg === 'ACCOUNT_TOO_OLD') {
      return res.status(400).json({ success: false, error: 'Votre compte est trop ancien pour bénéficier du cadeau de bienvenue.' });
    }
    console.error('Erreur /api/claim-welcome-gift:', error);
    return res.status(500).json({ success: false, error: 'Erreur lors de la réclamation du cadeau.' });
  }
});

const STORE_ALLOWED_APPS = ['sbh', 'kdo', 'trixhub'];
const STORE_DL_BASE      = { sbh: 15847, kdo: 4123, trixhub: 6891 };

const storeReviewsCache = new Map();
const STORE_REVIEWS_CACHE_TTL = 60 * 1000;

function isValidStoreApp(appId) {
  return STORE_ALLOWED_APPS.includes(appId);
}

app.post('/api/app-download', async (req, res) => {
  try {
    const { app: appId } = req.body || {};
    if (!appId || !isValidStoreApp(appId)) {
      return res.status(400).json({ success: false, error: 'Application invalide.' });
    }

    const countersRef = db.collection('appDownloadCounters').doc(appId);

    await countersRef.set({
      count: admin.firestore.FieldValue.increment(1),
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    const counterDoc = await countersRef.get();
    const count = (counterDoc.exists && counterDoc.data().count) || 0;
    const total = (STORE_DL_BASE[appId] || 0) + count;

    return res.json({ success: true, count, total });
  } catch (error) {
    console.error('Erreur /api/app-download:', error);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'enregistrement du téléchargement.' });
  }
});

app.get('/api/app-download-count', async (req, res) => {
  try {
    const appId = req.query.app;
    if (!appId || !isValidStoreApp(appId)) {
      return res.status(400).json({ success: false, error: 'Application invalide.' });
    }

    res.set('Cache-Control', 'public, max-age=60');

    const counterDoc = await db.collection('appDownloadCounters').doc(appId).get();
    const count = (counterDoc.exists && counterDoc.data().count) || 0;
    const total = (STORE_DL_BASE[appId] || 0) + count;

    return res.json({ success: true, count, total });
  } catch (error) {
    console.error('Erreur /api/app-download-count:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/app-reviews', async (req, res) => {
  try {
    const appId = req.query.app;
    if (!appId || !isValidStoreApp(appId)) {
      return res.status(400).json({ success: false, error: 'Application invalide.' });
    }

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');

    const cached = storeReviewsCache.get(appId);
    if (cached && Date.now() < cached.expires) {
      return res.json({ success: true, reviews: cached.reviews, stats: cached.stats, cached: true });
    }

    const snapshot = await db.collection('appReviews')
      .where('app', '==', appId)
      .limit(200)
      .get();

    let reviews = snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        name: data.name || 'Utilisateur',
        rating: data.rating || 0,
        comment: data.comment || '',
        likes: data.likes || 0,
        dislikes: data.dislikes || 0,
        createdAt: getTimestampMs(data.createdAt),
      };
    });

    reviews.sort((a, b) => b.createdAt - a.createdAt);
    if (reviews.length > 100) reviews = reviews.slice(0, 100);

    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let sum = 0;
    reviews.forEach(r => {
      const rating = Math.round(r.rating);
      if (rating >= 1 && rating <= 5) distribution[rating]++;
      sum += r.rating;
    });
    const total = reviews.length;
    const average = total > 0 ? (sum / total) : 0;
    const stats = { total, average, distribution };

    storeReviewsCache.set(appId, {
      reviews,
      stats,
      expires: Date.now() + STORE_REVIEWS_CACHE_TTL,
    });

    return res.json({ success: true, reviews, stats });
  } catch (error) {
    console.error('Erreur /api/app-reviews:', error);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des avis.' });
  }
});

app.post('/api/app-review', async (req, res) => {
  try {
    const { app: appId, name, rating, comment } = req.body || {};

    if (!appId || !isValidStoreApp(appId)) {
      return res.status(400).json({ success: false, error: 'Application invalide.' });
    }

    const ratingNum = parseInt(rating);
    if (!ratingNum || ratingNum < 1 || ratingNum > 5) {
      return res.status(400).json({ success: false, error: 'Note invalide (1 à 5 étoiles).' });
    }

    const cleanName    = (name || '').toString().trim().slice(0, 40) || 'Utilisateur';
    const cleanComment = (comment || '').toString().trim().slice(0, 500);

    const ip     = getClientIp(req);
    const ipHash = sha256Short('review:' + appId + ':' + ip);

    const rateRef = db.collection('appReviewRateLimits').doc(ipHash);
    const rateDoc = await rateRef.get();
    const lastAt  = rateDoc.exists ? getTimestampMs(rateDoc.data().lastAt) : 0;

    if (Date.now() - lastAt < 20 * 1000) {
      return res.status(429).json({
        success: false,
        error: 'Veuillez patienter quelques secondes avant de publier un nouvel avis.',
      });
    }

    const docRef = await db.collection('appReviews').add({
      app: appId,
      name: cleanName,
      rating: ratingNum,
      comment: cleanComment,
      likes: 0,
      dislikes: 0,
      ipHash,
      visible: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await rateRef.set({
      lastAt: admin.firestore.FieldValue.serverTimestamp(),
      userId: null,
    });

    storeReviewsCache.delete(appId);

    return res.json({ success: true, reviewId: docRef.id });
  } catch (error) {
    console.error('Erreur /api/app-review:', error);
    return res.status(500).json({ success: false, error: 'Erreur lors de la publication de l\'avis.' });
  }
});

app.post('/api/app-review-reaction', async (req, res) => {
  try {
    const { reviewId, reaction, app: appId } = req.body || {};

    if (!reviewId || !['like', 'dislike'].includes(reaction)) {
      return res.status(400).json({ success: false, error: 'Paramètres invalides.' });
    }

    const ip = getClientIp(req);
    const reactionId = sha256Short('rxn:' + reviewId + ':' + ip);

    const reactionRef = db.collection('appReviewReactions').doc(reactionId);
    const reviewRef   = db.collection('appReviews').doc(reviewId);

    let likes = 0, dislikes = 0;

    await db.runTransaction(async (t) => {
      const reviewDoc = await t.get(reviewRef);
      if (!reviewDoc.exists) throw new Error('Avis introuvable.');

      const rData = reviewDoc.data();
      likes    = rData.likes    || 0;
      dislikes = rData.dislikes || 0;

      const reactionDoc = await t.get(reactionRef);
      const previous    = reactionDoc.exists ? reactionDoc.data().reaction : null;

      if (previous === reaction) {
        return;
      }

      if (previous === 'like')    likes    = Math.max(0, likes - 1);
      if (previous === 'dislike') dislikes = Math.max(0, dislikes - 1);

      if (reaction === 'like') likes++;
      else                     dislikes++;

      t.set(reactionRef, {
        reviewId,
        reaction,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      t.update(reviewRef, { likes, dislikes });
    });

    if (appId && isValidStoreApp(appId)) storeReviewsCache.delete(appId);

    return res.json({ success: true, likes, dislikes });
  } catch (error) {
    console.error('Erreur /api/app-review-reaction:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || '';
const ADMIN_SESSION_TTL_SECONDS = 4 * 60 * 60;

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function signAdminSession(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', ADMIN_SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyAdminSession(token) {
  if (!token || !ADMIN_SESSION_SECRET) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;
  const [encoded, suppliedSignature] = parts;
  const expectedSignature = crypto.createHmac('sha256', ADMIN_SESSION_SECRET).update(encoded).digest('base64url');
  if (!constantTimeEqual(suppliedSignature, expectedSignature)) return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return payload.role === 'admin' && Number.isFinite(payload.exp) && payload.exp > Math.floor(Date.now() / 1000);
  } catch (_) {
    return false;
  }
}

function checkAdminPassword(req, res, next) {
  res.set('Cache-Control', 'no-store, private');
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!ADMIN_SESSION_SECRET || ADMIN_SESSION_SECRET.length < 32) {
    return res.status(503).json({ success: false, error: 'ADMIN_SESSION_SECRET doit contenir au moins 32 caractères et être configurée dans Vercel.' });
  }
  if (!match || !verifyAdminSession(match[1])) {
    return res.status(401).json({ success: false, error: 'Session administrateur absente ou expirée.' });
  }
  req.adminActor = { uid: 'admin-console', email: 'administration' };
  next();
}

const ADMIN_CACHE_TTL = 30 * 60 * 1000;
let adminCache = { services: null, lastFetch: { services: 0 } };

function isAdminCacheValid(key) {
  return adminCache[key] && (Date.now() - adminCache.lastFetch[key] < ADMIN_CACHE_TTL);
}

async function getServicesData() {
  if (isAdminCacheValid('services')) return adminCache.services;
  let allServices = [];

  if (process.env.MORETHANPANEL_API_KEY) {
    try {
      const mtpData = await callMTP({ action: 'services' });
      if (Array.isArray(mtpData)) {
        mtpData.forEach(s => {
          const rate = parseFloat(s.rate) || 0; const providerCost = Math.round(rate * MTP_USD_TO_XAF);
          const finalPrice = Math.round(providerCost * MTP_MULTIPLIER); const profit = finalPrice - providerCost;
          allServices.push({ id: s.service, provider: 'MTP', name: s.name, category: s.category || '', providerCost, finalPrice, profit, profitMargin: Math.round((profit / finalPrice) * 100) || 0, min: parseInt(s.min) || 0, max: parseInt(s.max) || 0 });
        });
      }
    } catch (e) { console.warn('Erreur MTP:', e.message); }
  }

  if (process.env.EXO_API_KEY) {
    try {
      const exoData = await callExo({ action: 'services' });
      if (Array.isArray(exoData)) {
        exoData.forEach(s => {
          const rate = parseFloat(s.rate) || 0; const providerCost = Math.round(rate * EXO_USD_TO_XAF);
          const finalPrice = Math.round(providerCost * EXO_MULTIPLIER); const profit = finalPrice - providerCost;
          allServices.push({ id: s.service, provider: 'EXO', name: s.name, category: s.category || '', providerCost, finalPrice, profit, profitMargin: Math.round((profit / finalPrice) * 100) || 0, min: parseInt(s.min) || 0, max: parseInt(s.max) || 0 });
        });
      }
    } catch (e) { console.warn('Erreur EXO:', e.message); }
  }

  if (process.env.ADVANCED_PROVIDER_API_KEY) {
    try {
      const afbData = await callAfriqueBoost({ action: 'services' });
      if (Array.isArray(afbData)) {
        afbData.forEach(s => {
          const rateXAF = parseFloat(s.rate) || 0; const providerCost = Math.round(rateXAF);
          const finalPrice = Math.round(providerCost * AFB_MULTIPLIER); const profit = finalPrice - providerCost;
          allServices.push({ id: s.service, provider: 'AfriqueBoost', name: s.name, category: s.category || '', providerCost, finalPrice, profit, profitMargin: Math.round((profit / finalPrice) * 100) || 0, min: parseInt(s.min) || 0, max: parseInt(s.max) || 0 });
        });
      }
    } catch (e) { console.warn('Erreur AFB:', e.message); }
  }

  const prices = allServices.map(s => s.finalPrice);
  const minPrice = prices.length ? Math.min(...prices) : 0; const maxPrice = prices.length ? Math.max(...prices) : 0;
  const avgPrice = prices.length ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length) : 0;

  const byProvider = {};
  allServices.forEach(s => { if (!byProvider[s.provider]) byProvider[s.provider] = []; byProvider[s.provider].push(s); });

  const result = {
    services: allServices,
    stats: {
      total: allServices.length, minPrice, maxPrice, avgPrice,
      byProvider: Object.keys(byProvider).map(p => ({
        provider: p, count: byProvider[p].length, min: Math.min(...byProvider[p].map(s => s.finalPrice)),
        max: Math.max(...byProvider[p].map(s => s.finalPrice)), avg: Math.round(byProvider[p].reduce((sum, s) => sum + s.finalPrice, 0) / byProvider[p].length),
      })),
    },
    multipliers: {
      MTP: MTP_MULTIPLIER,
      EXO: EXO_MULTIPLIER,
      AfriqueBoost: AFB_MULTIPLIER,
    },
    rates: {
      MTP_USD_TO_XAF,
      EXO_USD_TO_XAF,
    },
    generatedAt: new Date().toISOString(),
  };
  adminCache.services = result; adminCache.lastFetch.services = Date.now();
  return result;
}

const adminMemoryCache = {
  overview:   { data: null, expires: 0 },
  topUsers:   { data: null, expires: 0 },
  usersStats: { data: null, expires: 0 },
  financialsMap: new Map(),
  orderSummary: { data: null, expires: 0 },
  giftsMap:   new Map(),
};

function memCacheGet(entry) {
  if (entry && entry.data && Date.now() < entry.expires) return entry.data;
  return null;
}
function memCacheSet(entry, data, ttlMs) {
  entry.data = data;
  entry.expires = Date.now() + ttlMs;
  return data;
}

async function getSharedAdminCache(key) {
  try {
    const snap = await db.collection('adminDashboardCache').doc(key).get();
    if (!snap.exists) return null;
    const row = snap.data() || {};
    const expiresAtMs = getTimestampMs(row.expiresAt);
    if (!row.payload || !expiresAtMs || expiresAtMs <= Date.now()) return null;
    return { payload: row.payload, expiresAtMs };
  } catch (error) {
    console.warn('Cache admin partagé indisponible:', error.message);
    return null;
  }
}
async function setSharedAdminCache(key, payload, ttlMs) {
  try {
    await db.collection('adminDashboardCache').doc(key).set({
      payload,
      expiresAt: admin.firestore.Timestamp.fromMillis(Date.now() + ttlMs),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    console.warn('Écriture cache admin partagé impossible:', error.message);
  }
}
function clearGiftsCache() { adminMemoryCache.giftsMap.clear(); }

const adminRouter = express.Router();

adminRouter.post('/login', (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  if (!ADMIN_PASSWORD || !ADMIN_SESSION_SECRET || ADMIN_SESSION_SECRET.length < 32) {
    return res.status(503).json({ success: false, error: 'Configurez ADMIN_PASSWORD et une ADMIN_SESSION_SECRET d’au moins 32 caractères dans Vercel.' });
  }
  const submitted = req.body && req.body.password;
  if (!constantTimeEqual(submitted, ADMIN_PASSWORD)) {
    return res.status(401).json({ success: false, error: 'Identifiants administrateur incorrects.' });
  }
  const now = Math.floor(Date.now() / 1000);
  const token = signAdminSession({ role: 'admin', iat: now, exp: now + ADMIN_SESSION_TTL_SECONDS });
  return res.json({ success: true, token, expiresAt: new Date((now + ADMIN_SESSION_TTL_SECONDS) * 1000).toISOString() });
});

adminRouter.use(checkAdminPassword);


adminRouter.get('/availability/catalog', async (req, res) => {
  try {
    const [ashResult, nelsiusResult] = await Promise.allSettled([getAshtechCountries(false, true), getNelsiusPaymentConfig()]);
    const ashCountries = ashResult.status === 'fulfilled' ? ashResult.value : [];
    const nelsius = nelsiusResult.status === 'fulfilled' ? nelsiusResult.value : { countries: [], methods: [] };
    const accountPeCountries = [
      {code:'CM',name:'Cameroun',currency:'XAF'},{code:'SN',name:'Sénégal',currency:'XOF'},
      {code:'CI',name:"Côte d'Ivoire",currency:'XOF'},{code:'BF',name:'Burkina Faso',currency:'XOF'},
      {code:'ML',name:'Mali',currency:'XOF'},{code:'BJ',name:'Bénin',currency:'XOF'},
      {code:'TG',name:'Togo',currency:'XOF'},{code:'NE',name:'Niger',currency:'XOF'},
      {code:'GA',name:'Gabon',currency:'XAF'},{code:'CG',name:'Congo',currency:'XAF'},
      {code:'CD',name:'RD Congo',currency:'CDF'},{code:'GH',name:'Ghana',currency:'GHS'},
      {code:'NG',name:'Nigeria',currency:'NGN'},{code:'KE',name:'Kenya',currency:'KES'},
      {code:'UG',name:'Ouganda',currency:'UGX'},{code:'TZ',name:'Tanzanie',currency:'TZS'},
      {code:'RW',name:'Rwanda',currency:'RWF'},{code:'ZM',name:'Zambie',currency:'ZMW'}
    ];
    return res.set('Cache-Control','no-store').json({
      success:true,
      catalogs:{
        payment_ashtech:{countries:ashCountries,methods:[...new Set(ashCountries.flatMap(country=>country.operators||[]))],source:'AshTech Pay · GET /v1/countries'},
        payment_card:{countries:nelsius.countries,methods:nelsius.methods,source:'NelsiusPay · GET /api/v1/public/payment-config'},
        payment_cameroon:{countries:[{code:'CM',name:'Cameroun',currency:'XAF',operators:['MTN Mobile Money','Orange Money']}],methods:['MTN Mobile Money','Orange Money'],source:'Fapshi · Cameroun'},
        payment_africa:{countries:accountPeCountries,methods:['Swychr / AccountPE'],source:'Swychr / AccountPE · pays du formulaire actuel'}
      },
      warnings:[
        ...(ashResult.status==='rejected'?['Catalogue AshTech temporairement inaccessible.']:[]),
        ...(nelsiusResult.status==='rejected'?['Catalogue NelsiusPay temporairement inaccessible.']:[]),
        'AccountPE ne fournit pas de route catalogue dans le connecteur actuel : sa liste reprend les pays déjà configurés sur le formulaire du site.'
      ]
    });
  } catch (error) {
    console.error('[Admin Availability] Catalogue partenaires:', error.message);
    return res.status(503).json({success:false,error:'Impossible de charger les catalogues des partenaires.'});
  }
});

adminRouter.get('/availability', async (req, res) => {
  try {
    const items = await readAvailabilitySettings();
    return res.json({ success: true, items });
  } catch (error) {
    console.error('[Admin Availability] Lecture impossible:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger les paramètres de disponibilité.' });
  }
});

adminRouter.put('/availability', async (req, res) => {
  try {
    const key = String(req.body?.key || '').trim();
    if (!Object.prototype.hasOwnProperty.call(AVAILABILITY_CATALOG, key)) {
      return res.status(400).json({ success: false, error: 'Élément de disponibilité inconnu.' });
    }
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Le statut doit être disponible (true) ou en maintenance (false).' });
    }
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 180) : '';
    const blockedCountries=Array.isArray(req.body?.blockedCountries)?[...new Set(req.body.blockedCountries.map(code=>String(code||'').trim().toUpperCase()).filter(code=>/^[A-Z]{2}$/.test(code)))].slice(0,300):[];
    const operatorInput=req.body?.blockedOperators&&typeof req.body.blockedOperators==='object'?req.body.blockedOperators:{};
    const methodInput=req.body?.countryMethods&&typeof req.body.countryMethods==='object'?req.body.countryMethods:{};
    const blockedOperators={},countryMethods={};
    for(const [countryCode,operators] of Object.entries(operatorInput).slice(0,300)){const code=String(countryCode||'').trim().toUpperCase();if(/^[A-Z]{2}$/.test(code)&&Array.isArray(operators))blockedOperators[code]=[...new Set(operators.map(v=>String(v||'').trim()).filter(Boolean))].slice(0,40);}
    for(const [countryCode,methods] of Object.entries(methodInput).slice(0,300)){const code=String(countryCode||'').trim().toUpperCase();if(/^[A-Z]{2}$/.test(code)&&Array.isArray(methods))countryMethods[code]=[...new Set(methods.map(v=>String(v||'').trim()).filter(Boolean))].slice(0,40);}
    const ref = AVAILABILITY_SETTINGS_REF();
    const snap = await ref.get();
    const current = snap.exists && snap.data()?.items && typeof snap.data().items === 'object' ? snap.data().items : {};
    const existing = current[key] && typeof current[key] === 'object' ? current[key] : {};
    const nextItems = {
      ...current,
      [key]: {
        enabled: req.body.enabled,
        message,
        blockedCountries,
        blockedOperators,
        countryMethods,
      },
    };
    await ref.set({
      items: nextItems,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: 'admin',
    }, { merge: true });
    const items = await readAvailabilitySettings();
    return res.json({ success: true, items, updatedKey: key });
  } catch (error) {
    console.error('[Admin Availability] Enregistrement impossible:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible d’enregistrer ce changement de disponibilité.' });
  }
});


function rankAvailabilityEmailRecipients(users, limit) {
  const activityMs = user => Math.max(
    Number(user.adminLastOrderAtMs || 0), getTimestampMs(user.adminLastOrderAt),
    getTimestampMs(user.lastActivityAt), getTimestampMs(user.lastSeenAt),
    getTimestampMs(user.lastDashboardVisit), getTimestampMs(user.lastSignIn),
    getTimestampMs(user.lastLoginAt), Number(user._createdAtMs || 0)
  );
  return users.filter(user => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(user.email || '').trim()))
    .map(user => ({
      id:user.id, name:user.displayName||user.username||user.name||'Client',
      email:String(user.email).trim(), orders:Number(user.adminOrderCount||user.totalOrders||0),
      spent:Number(user.adminTotalSpent||user.totalSpent||0), activityMs:activityMs(user)
    }))
    .sort((a,b)=>(b.orders-a.orders)||(b.spent-a.spent)||(b.activityMs-a.activityMs))
    .slice(0,limit);
}

adminRouter.get('/availability/email-recipients', async (req,res) => {
  try {
    const limit=Math.min(100,Math.max(1,Math.floor(Number(req.query.limit)||30)));
    const users=await getAllUsersSorted(true);
    const recipients=rankAvailabilityEmailRecipients(users,limit);
    return res.json({success:true,count:recipients.length,recipients:recipients.map(({id,name,email,orders,spent})=>({id,name,email,orders,spent})),ranking:'Priorité aux clients ayant le plus de commandes, puis aux dépenses et à l’activité récente.'});
  } catch(error) {
    console.error('[Admin Availability] Préparation e-mail:',error.message);
    return res.status(500).json({success:false,error:'Impossible de préparer la liste des destinataires.'});
  }
});

adminRouter.post('/availability/send-email', async (req,res) => {
  try {
    const requestedIds=Array.isArray(req.body?.recipientIds)?[...new Set(req.body.recipientIds.map(value=>String(value||'').trim()).filter(Boolean))].slice(0,100):[];
    const limit=Math.min(100,Math.max(1,Math.floor(Number(req.body?.limit)||requestedIds.length)));
    const subject=String(req.body?.subject||'').trim().slice(0,140);
    const bodyText=String(req.body?.bodyText||'').trim().slice(0,8000);
    if(!requestedIds.length||!subject||!bodyText)return res.status(400).json({success:false,error:'Destinataires prévisualisés, objet et contenu du message requis.'});
    const users=await getAllUsersSorted(true);
    const ranked=rankAvailabilityEmailRecipients(users,10000);
    const selectedIds=new Set(requestedIds);
    const recipients=ranked.filter(user=>selectedIds.has(user.id)).slice(0,limit);
    if(!recipients.length)return res.status(400).json({success:false,error:'Aucun destinataire sélectionné avec une adresse e-mail valide.'});
    const result=await sendAdminUserMessages({
      recipients,subject,bodyText,ctaLabel:'Accéder à mon compte',
      ctaUrl:'https://socialboosthorizon.com/dashboard.html',
      previewText:bodyText.split('\n').find(line=>line.trim())||subject
    });
    return res.json({success:true,selected:recipients.length,sent:Number(result.sent||0),failed:Number(result.failed||0),failures:(result.failures||[]).slice(0,10),message:Number(result.sent||0)+' e-mail(s) envoyé(s) sur '+recipients.length+'.'});
  } catch(error) {
    console.error('[Admin Availability] Envoi e-mail:',error.message);
    return res.status(500).json({success:false,error:'L’envoi de la campagne e-mail a échoué.'});
  }
});

adminRouter.get('/ping', (req, res) => res.json({ success: true, message: 'Admin API accessible' }));

// Objectifs partagés dans Firestore : ils suivent l'administrateur sur tous
// ses appareils et ne dépendent plus du localStorage d'un navigateur.
const ADMIN_OBJECTIVES_REF = () => db.collection('adminDashboardSettings').doc('sharedObjectives');

adminRouter.get('/objectives', async (req, res) => {
  try {
    const snap = await ADMIN_OBJECTIVES_REF().get();
    const row=snap.exists?(snap.data()||{}):{};
    const goal=row.goal||null;
    const expired=Boolean(goal?.endDate&&String(goal.endDate)<localDateKey(new Date()));
    return res.json({success:true,goal:expired?null:goal,expired,archivedGoal:expired?goal:null,updatedAt:row.updatedAt||null});
  } catch (error) {
    console.error('Erreur lecture objectifs administrateur:', error);
    return res.status(500).json({ success: false, error: 'Impossible de récupérer les objectifs enregistrés.' });
  }
});

adminRouter.put('/objectives', async (req, res) => {
  try {
    const input = req.body || {};
    const period = String(input.period || 'custom').trim();
    const startDate = String(input.startDate || '').trim();
    const endDate = String(input.endDate || '').trim();
    const targetsInput = input.targets && typeof input.targets === 'object' ? input.targets : {};
    const allowedPeriods = new Set(['today','tomorrow','next3days','week','month','nextMonth','year','custom']);
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!allowedPeriods.has(period) || !datePattern.test(startDate) || !datePattern.test(endDate) || startDate > endDate) {
      return res.status(400).json({ success: false, error: 'La période ou les dates des objectifs sont invalides.' });
    }
    const safeTarget = value => {
      const numeric = Number(value);
      return Number.isFinite(numeric) ? Math.max(0, numeric) : 0;
    };
    const targets = {
      orders: Math.floor(safeTarget(targetsInput.orders)),
      sales: safeTarget(targetsInput.sales),
      profit: safeTarget(targetsInput.profit),
      newUsers: Math.floor(safeTarget(targetsInput.newUsers)),
      visits: Math.floor(safeTarget(targetsInput.visits)),
    };
    if (!Object.values(targets).some(value => value > 0)) {
      return res.status(400).json({ success: false, error: 'Saisissez au moins un objectif supérieur à zéro.' });
    }
    const growthPercent=Math.min(1000,Math.max(0,Number(input.growthPercent)||0));
    const goal={version:2,period,startDate,endDate,targets,growthPercent,baseline:input.baseline&&typeof input.baseline==='object'?input.baseline:null,updatedAt:new Date().toISOString()};
    await ADMIN_OBJECTIVES_REF().set({ goal, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return res.json({ success: true, goal, message: 'Objectifs enregistrés dans Firestore.' });
  } catch (error) {
    console.error('Erreur sauvegarde objectifs administrateur:', error);
    return res.status(500).json({ success: false, error: 'Impossible d’enregistrer les objectifs dans Firestore.' });
  }
});

adminRouter.delete('/objectives', async (req, res) => {
  try {
    await ADMIN_OBJECTIVES_REF().delete();
    return res.json({ success: true, message: 'Objectifs supprimés.' });
  } catch (error) {
    console.error('Erreur suppression objectifs administrateur:', error);
    return res.status(500).json({ success: false, error: 'Impossible de supprimer les objectifs enregistrés.' });
  }
});

adminRouter.get('/services', async (req, res) => {
  try {
    res.json({ success: true, data: await getServicesData() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});


const GIFT_BUDGET_COLLECTION = 'giftBudgetPeriods';
const GIFT_BUDGET_SETTINGS_REF = () => db.collection('platformSettings').doc('giftBudget');
const GIFT_OPERATION_COLLECTION = 'giftOperations';
const GIFT_EXECUTION_LOCK_STATES = new Set(['reserved','submitting','submitted','unknown']);

function getGiftBudgetPeriods(now = new Date()) {
  const local = new Date(now.getTime() + 60 * 60 * 1000);
  const year = local.getUTCFullYear();
  const month = String(local.getUTCMonth() + 1).padStart(2, '0');
  const day = String(local.getUTCDate()).padStart(2, '0');
  const dayKey = year + '-' + month + '-' + day;
  const weekKey = getUtcIsoWeekKey(local);
  const monthKey = year + '-' + month;
  const yearKey = String(year);
  return [
    { type: 'day', key: dayKey, id: 'day_' + dayKey, capKey: 'maxDailyXAF' },
    { type: 'week', key: weekKey, id: 'week_' + weekKey, capKey: 'maxWeeklyXAF' },
    { type: 'month', key: monthKey, id: 'month_' + monthKey, capKey: 'maxMonthlyXAF' },
    { type: 'year', key: yearKey, id: 'year_' + yearKey, capKey: 'maxYearlyXAF' },
    { type: 'lifetime', key: 'all', id: 'lifetime', capKey: null },
  ];
}

async function readGiftBudgetTransactionContext(transaction, periods) {
  const configRef = GIFT_BUDGET_SETTINGS_REF();
  const periodRefs = periods.map(period => db.collection(GIFT_BUDGET_COLLECTION).doc(period.id));
  const [configSnap, ...periodSnaps] = await Promise.all([
    transaction.get(configRef),
    ...periodRefs.map(ref => transaction.get(ref)),
  ]);
  return {
    config: configSnap.exists ? configSnap.data() || {} : null,
    periods: periods.map((period, index) => ({
      ...period,
      ref: periodRefs[index],
      data: periodSnaps[index].exists ? periodSnaps[index].data() || {} : {},
    })),
  };
}

function calculateGiftBudgetReservation(context, costXAF, awardType) {
  const cost = Math.ceil(Number(costXAF));
  if (!Number.isSafeInteger(cost) || cost <= 0) {
    const error = new Error('Le coût estimé du cadeau est invalide.');
    error.statusCode = 400;
    throw error;
  }
  const config = context.config || {};
  if (config.enabled !== true) {
    const error = new Error('Le budget des cadeaux n’est pas activé. Configurez les plafonds journalier, hebdomadaire, mensuel et annuel avant tout envoi automatique.');
    error.statusCode = 409;
    error.code = 'GIFT_BUDGET_NOT_CONFIGURED';
    throw error;
  }
  for (const period of context.periods) {
    if (!period.capKey) continue;
    const cap = Number(config[period.capKey] || 0);
    if (!Number.isSafeInteger(cap) || cap <= 0) {
      const error = new Error('Un plafond budgétaire obligatoire est manquant : ' + period.capKey + '.');
      error.statusCode = 409;
      error.code = 'GIFT_BUDGET_NOT_CONFIGURED';
      throw error;
    }
    const current = Number(period.data.spentXAF || 0);
    if (current + cost > cap) {
      const error = new Error('Plafond cadeaux dépassé (' + period.type + ') : ' +
        current.toLocaleString('fr-FR') + ' + ' + cost.toLocaleString('fr-FR') +
        ' FCFA, maximum ' + cap.toLocaleString('fr-FR') + ' FCFA.');
      error.statusCode = 409;
      error.code = 'GIFT_BUDGET_EXCEEDED';
      throw error;
    }
  }
  return context.periods.map(period => ({
    ref: period.ref,
    type: period.type,
    key: period.key,
    id: period.id,
    spentXAF: Number(period.data.spentXAF || 0) + cost,
    giftCount: Number(period.data.giftCount || 0) + 1,
    providerOrderCount: Number(period.data.providerOrderCount || 0) + (awardType === 'provider_order' ? 1 : 0),
    balanceCreditCount: Number(period.data.balanceCreditCount || 0) + (awardType === 'balance_credit' ? 1 : 0),
    walletCreditsXAF: Number(period.data.walletCreditsXAF || 0) + (awardType === 'balance_credit' ? cost : 0),
    providerCostsXAF: Number(period.data.providerCostsXAF || 0) + (awardType === 'provider_order' ? cost : 0),
  }));
}

function writeGiftBudgetReservation(transaction, updates) {
  const now = admin.firestore.FieldValue.serverTimestamp();
  updates.forEach(item => transaction.set(item.ref, {
    type: item.type,
    periodKey: item.key,
    spentXAF: item.spentXAF,
    giftCount: item.giftCount,
    providerOrderCount: item.providerOrderCount,
    balanceCreditCount: item.balanceCreditCount,
    walletCreditsXAF: item.walletCreditsXAF,
    providerCostsXAF: item.providerCostsXAF,
    updatedAt: now,
  }, { merge: true }));
}

function giftBudgetSummaryFromPeriods(periods) {
  const result = {};
  periods.forEach(period => {
    result[period.type] = {
      key: period.key,
      spentXAF: Number(period.data.spentXAF || 0),
      giftCount: Number(period.data.giftCount || 0),
      providerOrderCount: Number(period.data.providerOrderCount || 0),
      balanceCreditCount: Number(period.data.balanceCreditCount || 0),
      walletCreditsXAF: Number(period.data.walletCreditsXAF || 0),
      providerCostsXAF: Number(period.data.providerCostsXAF || 0),
    };
  });
  return result;
}

async function getGiftBudgetSnapshot(now = new Date()) {
  const periods = getGiftBudgetPeriods(now);
  const configRef = GIFT_BUDGET_SETTINGS_REF();
  const periodRefs = periods.map(period => db.collection(GIFT_BUDGET_COLLECTION).doc(period.id));
  const [configSnap, ...periodSnaps] = await Promise.all([
    configRef.get(),
    ...periodRefs.map(ref => ref.get()),
  ]);
  const rows = periods.map((period, index) => ({
    ...period,
    data: periodSnaps[index].exists ? periodSnaps[index].data() || {} : {},
  }));
  return {
    config: configSnap.exists ? configSnap.data() || {} : {
      enabled: false, maxDailyXAF: 0, maxWeeklyXAF: 0, maxMonthlyXAF: 0, maxYearlyXAF: 0,
    },
    periods: giftBudgetSummaryFromPeriods(rows),
  };
}

async function resolveGiftUserRef(gift) {
  const userId = String(gift.userId || '').trim();
  const email = String(gift.email || '').trim();
  if (userId) return db.collection('users').doc(userId);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const error = new Error('Adresse e-mail ou identifiant de compte manquant.');
    error.statusCode = 400;
    throw error;
  }
  const matches = await db.collection('users').where('email', '==', email).limit(2).get();
  if (matches.size !== 1) {
    const error = new Error(matches.empty
      ? 'Aucun compte utilisateur ne correspond à cette adresse e-mail.'
      : 'Plusieurs comptes utilisent cette adresse e-mail. Vérification manuelle nécessaire.');
    error.statusCode = 409;
    throw error;
  }
  return matches.docs[0].ref;
}

function normalizeGiftPlatform(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function calculateGiftProviderCostXAF(service, quantity) {
  const rate = Number(service && service.rate);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('Tarif fournisseur invalide pour ce service.');
  const mode = normalizePricingMode(service.type || 'per_1000');
  if (mode === 'package') throw new Error('Les services forfaitaires ne conviennent pas à la quantité exacte de ce cadeau.');
  const q = Math.floor(Number(quantity));
  if (!Number.isSafeInteger(q) || q <= 0) throw new Error('Quantité cadeau invalide.');
  const raw = rate * EXO_USD_TO_XAF * (mode === 'per_unit' ? q : q / 1000);
  if (!Number.isFinite(raw) || raw <= 0) throw new Error('Coût fournisseur estimé nul ou invalide.');
  return Math.max(1, Math.ceil(raw));
}

async function releaseGiftBudgetReservation(operationRef, giftRef, reason) {
  const operationDoc = await operationRef.get();
  if (!operationDoc.exists) return;
  const operation = operationDoc.data() || {};
  if (operation.budgetReserved !== true) return;
  const periodIds = Array.isArray(operation.budgetPeriodIds) ? operation.budgetPeriodIds : [];
  const refs = periodIds.map(id => db.collection(GIFT_BUDGET_COLLECTION).doc(String(id)));
  const cost = Math.max(0, Math.ceil(Number(operation.costXAF || 0)));
  await db.runTransaction(async transaction => {
    const [freshOperation, freshGift, ...periodDocs] = await Promise.all([
      transaction.get(operationRef), transaction.get(giftRef), ...refs.map(ref => transaction.get(ref)),
    ]);
    if (!freshOperation.exists || freshOperation.data()?.budgetReserved !== true) return;
    const currentOperation = freshOperation.data() || {};
    const currentCost = Math.max(0, Math.ceil(Number(currentOperation.costXAF || cost)));
    refs.forEach((ref, index) => {
      const data = periodDocs[index].exists ? periodDocs[index].data() || {} : {};
      transaction.set(ref, {
        spentXAF: Math.max(0, Number(data.spentXAF || 0) - currentCost),
        giftCount: Math.max(0, Number(data.giftCount || 0) - 1),
        providerOrderCount: Math.max(0, Number(data.providerOrderCount || 0) - 1),
        balanceCreditCount: Number(data.balanceCreditCount || 0),
        walletCreditsXAF: Number(data.walletCreditsXAF || 0),
        providerCostsXAF: Math.max(0, Number(data.providerCostsXAF || 0) - currentCost),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    });
    transaction.update(operationRef, {
      status: 'failed', budgetReserved: false, failureReason: String(reason || 'Paiement fournisseur refusé').slice(0, 500),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    if (freshGift.exists) transaction.update(giftRef, {
      status: 'pending', executionStatus: 'failed', executionError: String(reason || 'Échec fournisseur').slice(0, 500),
      executionFinishedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });
}


adminRouter.get('/gifts/budget', async (req, res) => {
  try {
    const snapshot = await getGiftBudgetSnapshot();
    return res.json({ success: true, ...snapshot });
  } catch (error) {
    console.error('[Gifts] Lecture budget:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger le budget des cadeaux.' });
  }
});

adminRouter.put('/gifts/budget', async (req, res) => {
  try {
    const fields = ['maxDailyXAF','maxWeeklyXAF','maxMonthlyXAF','maxYearlyXAF'];
    const limits = {};
    for (const field of fields) {
      const value = Number(req.body?.[field]);
      if (!Number.isSafeInteger(value) || value <= 0 || value > 1000000000) {
        return res.status(400).json({ success: false, error: 'Chaque plafond doit être un montant entier positif inférieur ou égal à 1 000 000 000 FCFA.' });
      }
      limits[field] = value;
    }
    const enabled = req.body?.enabled !== false;
    await GIFT_BUDGET_SETTINGS_REF().set({
      enabled, ...limits,
      currency: 'XAF',
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: req.adminActor?.uid || 'admin-console',
    }, { merge: true });
    const snapshot = await getGiftBudgetSnapshot();
    return res.json({ success: true, ...snapshot });
  } catch (error) {
    console.error('[Gifts] Enregistrement budget:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible d’enregistrer les plafonds des cadeaux.' });
  }
});

adminRouter.get('/gifts/metrics', async (req, res) => {
  try {
    const snapshot = await getGiftBudgetSnapshot();
    return res.json({
      success: true, currency: 'XAF',
      today: snapshot.periods.day,
      week: snapshot.periods.week,
      month: snapshot.periods.month,
      year: snapshot.periods.year,
      lifetime: snapshot.periods.lifetime,
      note: 'Les dépenses sont enregistrées dans giftOperations et giftBudgetPeriods, séparément des ventes, commandes et finances commerciales.',
    });
  } catch (error) {
    console.error('[Gifts] Statistiques:', error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger les statistiques des cadeaux.' });
  }
});

let giftExoCatalogCache = null;
let giftExoCatalogExpiresAt = 0;
let giftExoCatalogInFlight = null;

async function getGiftExoCatalog(force = false) {
  if (!force && giftExoCatalogCache && Date.now() < giftExoCatalogExpiresAt) return giftExoCatalogCache;
  if (!giftExoCatalogInFlight) {
    giftExoCatalogInFlight = callExo({ action: 'services' }).then(raw => {
      if (!Array.isArray(raw)) throw new Error('Catalogue standard EXO invalide ou vide.');
      const services = raw.map(row => ({
        id: String(row.service || row.id || '').trim(),
        name: String(row.name || row.service_name || '').trim(),
        category: String(row.category || '').trim(),
        type: String(row.type || '').trim(),
        rate: Number(row.rate || 0),
        min: Math.max(1, Number.parseInt(row.min, 10) || 1),
        max: Math.max(1, Number.parseInt(row.max, 10) || 1000000),
      })).filter(row => row.id && row.name && Number.isFinite(row.rate) && row.rate > 0);
      giftExoCatalogCache = services;
      giftExoCatalogExpiresAt = Date.now() + 5 * 60 * 1000;
      return services;
    }).finally(() => { giftExoCatalogInFlight = null; });
  }
  return giftExoCatalogInFlight;
}

adminRouter.get('/gifts/catalog', async (req, res) => {
  try {
    const services = await getGiftExoCatalog(String(req.query.refresh || '') === '1');
    return res.json({ success: true, provider: 'EXO', services });
  } catch (error) {
    console.error('[Gifts] Catalogue standard:', error.message);
    return res.status(503).json({ success: false, error: 'Le catalogue de commande standard est indisponible : ' + String(error.message || '').slice(0, 180) });
  }
});

adminRouter.post('/gifts/:id/execute', async (req, res) => {
  const giftId = String(req.params.id || '').trim();
  const actionType = String(req.body?.actionType || '').trim();
  if (!giftId || !['balance_credit','provider_order','manual_approval'].includes(actionType)) {
    return res.status(400).json({ success: false, error: 'Action cadeau invalide.' });
  }
  const giftRef = db.collection('welcomeGiftClaims').doc(giftId);
  try {
    const giftDoc = await giftRef.get();
    if (!giftDoc.exists) return res.status(404).json({ success: false, error: 'Demande de cadeau introuvable.' });
    const gift = giftDoc.data() || {};
    if (gift.status === 'delivered' || gift.executionStatus === 'completed') {
      return res.status(409).json({ success: false, error: 'Ce cadeau a déjà été livré ou crédité.' });
    }
    if (gift.status === 'rejected') return res.status(409).json({ success: false, error: 'Cette demande a été rejetée.' });

    if (actionType === 'manual_approval') {
      await db.runTransaction(async transaction => {
        const fresh = await transaction.get(giftRef);
        if (!fresh.exists) throw Object.assign(new Error('Demande introuvable.'), { statusCode: 404 });
        const data = fresh.data() || {};
        if (data.status === 'delivered' || data.status === 'rejected' || data.executionStatus === 'completed' ||
            GIFT_EXECUTION_LOCK_STATES.has(String(data.executionStatus || ''))) {
          throw Object.assign(new Error('Cette demande a déjà commencé son traitement. Actualisez la liste.'), { statusCode: 409 });
        }
        transaction.update(giftRef, {
          status: 'pending', approvalStatus: 'approved', executionStatus: 'manual_pending',
          fulfillmentMode: 'manual', approvedAt: admin.firestore.FieldValue.serverTimestamp(),
          approvedBy: req.adminActor?.uid || 'admin-console', updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          adminNote: String(req.body?.note || 'Validé pour traitement manuel.').slice(0, 500),
        });
      });
      clearGiftsCache();
      return res.json({ success: true, status: 'pending', executionStatus: 'manual_pending', message: 'Cadeau validé pour traitement manuel.' });
    }

    const periods = getGiftBudgetPeriods(new Date());
    const configRef = GIFT_BUDGET_SETTINGS_REF();
    const operationRef = db.collection(GIFT_OPERATION_COLLECTION).doc();
    let amountXAF = 0;
    let service = null;
    let quantity = 0;
    let userRef = null;
    const executionLink = String(gift.link || '').trim();
    const targetEmail = String(gift.email || '').trim();

    if (actionType === 'balance_credit') {
      if (gift.giftType !== 'money') return res.status(400).json({ success: false, error: 'Le crédit automatique concerne uniquement les cadeaux en FCFA.' });
      amountXAF = 25;
      try { userRef = await resolveGiftUserRef(gift); }
      catch (error) { return res.status(error.statusCode || 400).json({ success: false, error: error.message }); }
    } else {
      const expectedQuantity = gift.giftType === 'likes' ? 25 : gift.giftType === 'tiktok' ? 1000 : 0;
      if (!expectedQuantity) return res.status(400).json({ success: false, error: 'Type de cadeau non compatible avec une commande standard.' });
      quantity = expectedQuantity;
      if (!executionLink || !/^https?:\/\//i.test(executionLink)) {
        return res.status(400).json({ success: false, error: 'Le lien du compte ou de la publication est invalide.' });
      }
      const serviceId = String(req.body?.serviceId || '').trim();
      if (!serviceId) return res.status(400).json({ success: false, error: 'Choisissez un service standard avant de confirmer.' });
      const services = await getGiftExoCatalog(false);
      service = services.find(row => row.id === serviceId);
      if (!service) return res.status(400).json({ success: false, error: 'Le service sélectionné n’est plus disponible dans le catalogue standard.' });
      const serviceText = normalizeGiftPlatform(service.name + ' ' + service.category);
      const expectedPlatform = normalizeGiftPlatform(gift.giftType === 'tiktok' ? 'TikTok' : gift.platform || '');
      const platformAliases = expectedPlatform.includes('facebook') ? ['facebook','fb']
        : expectedPlatform.includes('instagram') ? ['instagram','ig']
        : expectedPlatform.includes('tiktok') ? ['tiktok']
        : expectedPlatform.includes('youtube') ? ['youtube']
        : expectedPlatform.includes('telegram') ? ['telegram']
        : expectedPlatform.includes('twitter') ? ['twitter',' x ']
        : expectedPlatform ? [expectedPlatform] : [];
      if (!platformAliases.length || !platformAliases.some(alias => serviceText.includes(alias))) {
        return res.status(400).json({ success: false, error: 'Le service ne correspond pas à la plateforme du cadeau (' + String(gift.platform || 'TikTok') + ').' });
      }
      const expectedKind = gift.giftType === 'likes' ? /\blikes?\b|\bj'aime\b/i : /\bviews?\b|\bvues?\b/i;
      if (!expectedKind.test(service.name + ' ' + service.category)) {
        return res.status(400).json({ success: false, error: gift.giftType === 'likes'
          ? 'Le service choisi ne correspond pas à un service de likes.'
          : 'Le service choisi ne correspond pas à un service de vues.' });
      }
      if (quantity < service.min || quantity > service.max) {
        return res.status(400).json({ success: false, error: 'Ce service n’accepte pas la quantité exacte du cadeau (' + quantity + '). Choisissez un service dont le minimum et le maximum autorisent cette quantité.' });
      }
      amountXAF = calculateGiftProviderCostXAF(service, quantity);
    }

    const executeNow = admin.firestore.FieldValue.serverTimestamp();
    await db.runTransaction(async transaction => {
      const reads = [transaction.get(giftRef), transaction.get(configRef), transaction.get(operationRef)];
      if (userRef) reads.push(transaction.get(userRef));
      const [readRows, budgetContext] = await Promise.all([
        Promise.all(reads),
        readGiftBudgetTransactionContext(transaction, periods),
      ]);
      const freshGift = readRows[0];
      const freshUser = userRef ? readRows[3] : null;
      if (!freshGift.exists) throw Object.assign(new Error('Demande de cadeau introuvable.'), { statusCode: 404 });
      const current = freshGift.data() || {};
      if (current.status === 'delivered' || current.status === 'rejected' || current.executionStatus === 'completed' ||
          GIFT_EXECUTION_LOCK_STATES.has(String(current.executionStatus || ''))) {
        throw Object.assign(new Error('Ce cadeau est déjà en cours ou a déjà été exécuté. Aucun deuxième envoi ne sera lancé.'), { statusCode: 409 });
      }
      if (actionType === 'balance_credit') {
        if (!freshUser || !freshUser.exists) throw Object.assign(new Error('Compte utilisateur introuvable.'), { statusCode: 404 });
        const user = freshUser.data() || {};
        if (targetEmail && String(user.email || '').trim().toLowerCase() !== targetEmail.toLowerCase()) {
          throw Object.assign(new Error('L’adresse e-mail du cadeau ne correspond pas au compte trouvé. Vérification manuelle nécessaire.'), { statusCode: 409 });
        }
        const currentBalance = Number(user.balance || 0);
        const newBalance = currentBalance + amountXAF;
        if (!Number.isSafeInteger(newBalance) || newBalance < 0) throw Object.assign(new Error('Solde utilisateur invalide.'), { statusCode: 409 });
        const updates = calculateGiftBudgetReservation(budgetContext, amountXAF, 'balance_credit');
        writeGiftBudgetReservation(transaction, updates);
        transaction.update(userRef, {
          balance: newBalance,
          lastGiftCreditAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        transaction.update(giftRef, {
          status: 'delivered', approvalStatus: 'approved', executionStatus: 'completed',
          fulfillmentMode: 'automatic_balance_credit', creditedAmountXAF: amountXAF,
          userBalanceBeforeGift: currentBalance, userBalanceAfterGift: newBalance,
          executionFinishedAt: admin.firestore.FieldValue.serverTimestamp(),
          approvedAt: current.approvedAt || admin.firestore.FieldValue.serverTimestamp(),
          approvedBy: req.adminActor?.uid || 'admin-console',
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          adminNote: 'Crédit automatique de 25 FCFA effectué sur le compte client.',
        });
        transaction.create(operationRef, {
          giftId, userId: userRef.id, customerEmail: targetEmail || user.email || null,
          giftType: current.giftType, awardType: 'balance_credit', status: 'completed',
          costXAF: amountXAF, cashCreditXAF: amountXAF, providerCostXAF: 0,
          budgetReserved: true, budgetPeriodIds: updates.map(item => item.id),
          createdAt: executeNow, updatedAt: executeNow,
          createdBy: req.adminActor?.uid || 'admin-console',
        });
        return;
      }
      const updates = calculateGiftBudgetReservation(budgetContext, amountXAF, 'provider_order');
      writeGiftBudgetReservation(transaction, updates);
      transaction.update(giftRef, {
        status: 'processing', approvalStatus: 'approved', executionStatus: 'reserved',
        fulfillmentMode: 'automatic_standard_order', executionOperationId: operationRef.id,
        selectedServiceId: service.id, selectedServiceName: service.name,
        providerOrderId: admin.firestore.FieldValue.delete(),
        providerStatus: admin.firestore.FieldValue.delete(),
        providerResponse: admin.firestore.FieldValue.delete(),
        quantity, giftCostXAF: amountXAF,
        approvedAt: current.approvedAt || admin.firestore.FieldValue.serverTimestamp(),
        approvedBy: req.adminActor?.uid || 'admin-console',
        executionStartedAt: admin.firestore.FieldValue.serverTimestamp(),
        executionError: admin.firestore.FieldValue.delete(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      transaction.create(operationRef, {
        giftId, userId: current.userId || null, customerEmail: current.email || null,
        giftType: current.giftType, platform: current.platform || null,
        awardType: 'provider_order', status: 'reserved', costXAF: amountXAF,
        cashCreditXAF: 0, providerCostXAF: amountXAF, budgetReserved: true,
        budgetPeriodIds: updates.map(item => item.id),
        provider: 'EXO', serviceId: service.id, serviceName: service.name,
        quantity, link: executionLink, createdAt: executeNow, updatedAt: executeNow,
        createdBy: req.adminActor?.uid || 'admin-console',
      });
    });

    if (actionType === 'balance_credit') {
      clearGiftsCache();
      return res.json({
        success: true, status: 'delivered', executionStatus: 'completed',
        creditedAmountXAF: amountXAF, customerEmail: targetEmail,
        message: '25 FCFA ont été ajoutés au solde du compte client. Le montant est enregistré dans les dépenses cadeaux, hors chiffre d’affaires.',
      });
    }

    let providerResult;
    try {
      providerResult = await callExo({
        action: 'add', service: service.id, link: executionLink, quantity: String(quantity),
      });
    } catch (error) {
      const reason = String(error.message || 'Délai réseau inconnu').slice(0, 500);
      await db.runTransaction(async transaction => {
        const [freshGift, freshOperation] = await Promise.all([transaction.get(giftRef), transaction.get(operationRef)]);
        if (freshGift.exists) transaction.update(giftRef, {
          status: 'processing', executionStatus: 'unknown', executionError: reason,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        if (freshOperation.exists) transaction.update(operationRef, {
          status: 'unknown', error: reason, updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });
      clearGiftsCache();
      return res.status(202).json({
        success: true, uncertain: true, status: 'processing', executionStatus: 'unknown',
        message: 'La demande a été prise en charge, mais le fournisseur n’a pas répondu clairement. Aucun nouvel envoi automatique ne sera lancé afin d’éviter un doublon. Une vérification manuelle est nécessaire.',
        error: 'Résultat fournisseur incertain : vérification manuelle requise.',
      });
    }

    const providerError = providerResult && (providerResult.error || providerResult.message && !providerResult.order && !providerResult.id);
    const providerOrderId = String(providerResult?.order || providerResult?.order_id || providerResult?.id || '').trim();
    if (providerError) {
      const reason = String(providerResult?.error?.message || providerResult?.error || providerResult?.message || 'Le fournisseur a refusé la commande.').slice(0, 500);
      await releaseGiftBudgetReservation(operationRef, giftRef, reason);
      clearGiftsCache();
      return res.status(502).json({ success: false, error: reason });
    }
    if (!providerOrderId) {
      const reason = 'Le fournisseur a répondu sans référence de commande. Le résultat est incertain : vérification manuelle nécessaire.';
      await db.runTransaction(async transaction => {
        const [freshGift, freshOperation] = await Promise.all([transaction.get(giftRef), transaction.get(operationRef)]);
        if (freshGift.exists) transaction.update(giftRef, {
          status: 'processing', executionStatus: 'unknown', executionError: reason,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        if (freshOperation.exists) transaction.update(operationRef, {
          status: 'unknown', error: reason, updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });
      clearGiftsCache();
      return res.status(202).json({
        success: true, uncertain: true, status: 'processing', executionStatus: 'unknown',
        message: reason + ' Aucun nouvel envoi automatique ne sera lancé afin d’éviter une commande en double.',
        error: reason,
      });
    }

    await db.runTransaction(async transaction => {
      const [freshGift, freshOperation] = await Promise.all([transaction.get(giftRef), transaction.get(operationRef)]);
      if (!freshGift.exists || !freshOperation.exists) throw new Error('La réservation de cadeau a disparu après acceptation fournisseur.');
      transaction.update(giftRef, {
        status: 'processing', executionStatus: 'submitted',
        provider: 'EXO', providerOrderId, providerResponse: JSON.stringify(providerResult).slice(0, 1500),
        submittedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      transaction.update(operationRef, {
        status: 'submitted', providerOrderId,
        providerResponse: JSON.stringify(providerResult).slice(0, 1500),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    clearGiftsCache();
    return res.json({
      success: true, status: 'processing', executionStatus: 'submitted', providerOrderId,
      costXAF: amountXAF, quantity, serviceName: service.name,
      message: 'Commande cadeau envoyée au fournisseur standard. Elle est suivie séparément des commandes commerciales.',
    });
  } catch (error) {
    console.error('[Gifts] Exécution automatique:', error.stack || error.message);
    return res.status(error.statusCode || 500).json({
      success: false, code: error.code || 'GIFT_EXECUTION_FAILED',
      error: String(error.message || 'Impossible de traiter ce cadeau.').slice(0, 600),
    });
  }
});

adminRouter.post('/gifts/:id/check-status', async (req, res) => {
  const giftId = String(req.params.id || '').trim();
  try {
    const giftRef = db.collection('welcomeGiftClaims').doc(giftId);
    const giftSnap = await giftRef.get();
    if (!giftSnap.exists) return res.status(404).json({ success: false, error: 'Cadeau introuvable.' });
    const gift = giftSnap.data() || {};
    const providerOrderId = String(gift.providerOrderId || '').trim();
    const operationId = String(gift.executionOperationId || '').trim();
    if (!providerOrderId || !operationId) {
      return res.status(409).json({ success: false, error: 'Aucune référence fournisseur vérifiable. Pour une demande au statut incertain, vérifiez-la manuellement auprès du fournisseur avant toute nouvelle action.' });
    }
    const result = await callExo({ action: 'status', order: providerOrderId });
    if (!result || result.error) return res.status(502).json({ success: false, error: result?.error?.message || result?.error || 'Statut fournisseur indisponible.' });
    const rawStatus = String(result.status || '').trim().toLowerCase();
    const completed = ['completed','complete','success','successful','done','delivered'].includes(rawStatus);
    const failed = ['canceled','cancelled','failed','rejected','error'].includes(rawStatus);
    const nextStatus = completed ? 'delivered' : failed ? 'failed' : 'processing';
    const opRef = db.collection(GIFT_OPERATION_COLLECTION).doc(operationId);
    await db.runTransaction(async transaction => {
      const [freshGift, freshOperation] = await Promise.all([transaction.get(giftRef), transaction.get(opRef)]);
      if (!freshGift.exists || !freshOperation.exists) throw new Error('Suivi cadeau introuvable.');
      transaction.update(giftRef, {
        status: nextStatus,
        executionStatus: completed ? 'completed' : failed ? 'provider_failed' : 'submitted',
        providerStatus: result.status || rawStatus || 'unknown',
        providerRemains: result.remains == null ? null : Number(result.remains),
        providerStartCount: result.start_count == null ? null : Number(result.start_count),
        ...(completed || failed ? { executionFinishedAt: admin.firestore.FieldValue.serverTimestamp() } : {}),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      transaction.update(opRef, {
        status: completed ? 'completed' : failed ? 'provider_failed' : 'submitted',
        providerStatus: result.status || rawStatus || 'unknown',
        providerRemains: result.remains == null ? null : Number(result.remains),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
    clearGiftsCache();
    return res.json({ success: true, status: nextStatus, providerStatus: result.status || rawStatus, remains: result.remains ?? null });
  } catch (error) {
    console.error('[Gifts] Vérification statut:', error.message);
    return res.status(502).json({ success: false, error: error.message || 'Impossible de vérifier le cadeau.' });
  }
});

adminRouter.get('/gifts', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');

    const status = (req.query.status || 'pending').toLowerCase();
    const limit  = Math.min(Math.max(parseInt(req.query.limit) || 100, 10), 100);
    const sortDirection = String(req.query.sort || 'oldest').toLowerCase() === 'newest' ? 'desc' : 'asc';
    const validStatuses = ['pending', 'processing', 'delivered', 'rejected', 'failed', 'all'];
    const useStatus = validStatuses.includes(status) ? status : 'pending';

    const cacheKey = `${useStatus}:${sortDirection}:${limit}`;
    const cached = adminMemoryCache.giftsMap.get(cacheKey);
    if (cached && Date.now() < cached.expires) {
      return res.json({ success: true, claims: cached.data, cached: true, ttl: Math.round((cached.expires - Date.now()) / 1000) });
    }

    const giftsDateField = await detectDateField('welcomeGiftClaims');
    let query = db.collection('welcomeGiftClaims').orderBy(giftsDateField, sortDirection);
    if (useStatus !== 'all') query = query.where('status', '==', useStatus);
    const snapshot = await query.limit(limit).get();

    const claims = snapshot.docs.map(d => {
      const data = d.data();
      return {
        id: d.id,
        userId: data.userId || null,
        userName: data.userName || null,
        email: data.email || null,
        country: data.country || null,
        giftType: data.giftType || 'inconnu',
        platform: data.platform || null,
        link: data.link || null,
        whatsapp: data.whatsapp || null,
        status: data.status || 'pending',
        adminNote: data.adminNote || null,
        approvalStatus: data.approvalStatus || null,
        executionStatus: data.executionStatus || null,
        fulfillmentMode: data.fulfillmentMode || null,
        executionError: data.executionError || null,
        selectedServiceId: data.selectedServiceId || null,
        selectedServiceName: data.selectedServiceName || null,
        providerOrderId: data.providerOrderId || null,
        providerStatus: data.providerStatus || null,
        giftCostXAF: Number(data.giftCostXAF || data.creditedAmountXAF || 0),
        creditedAmountXAF: Number(data.creditedAmountXAF || 0),
        quantity: Number(data.quantity || 0),
        createdAt: data[giftsDateField] || data.createdAt || null,
      };
    });

    const expires = Date.now() + 5 * 60 * 1000;
    adminMemoryCache.giftsMap.set(cacheKey, { data: claims, expires });

    res.json({ success: true, claims, cached: false, reads: claims.length + 1 });
  } catch (error) {
    console.error('Erreur /api/admin/gifts:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

adminRouter.post('/gifts/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, note } = req.body || {};
    if (!['pending', 'delivered', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Statut invalide. Attendu : pending, delivered ou rejected.' });
    }
    const ref = db.collection('welcomeGiftClaims').doc(id);
    await db.runTransaction(async transaction => {
      const doc = await transaction.get(ref);
      if (!doc.exists) throw Object.assign(new Error('Demande de cadeau introuvable.'), { statusCode: 404 });
      const current = doc.data() || {};
      const executionStatus = String(current.executionStatus || '');
      const executionLocked = GIFT_EXECUTION_LOCK_STATES.has(executionStatus);
      if (executionLocked && ['pending','delivered','rejected'].includes(status)) {
        throw Object.assign(new Error('Une exécution automatique est déjà lancée ou son résultat est incertain. Vérifiez le fournisseur avant de modifier manuellement ce cadeau.'), { statusCode: 409 });
      }
      if (executionStatus === 'provider_failed' && status === 'delivered') {
        throw Object.assign(new Error('Le fournisseur a confirmé un échec. Relancez la demande après vérification, ou rejetez-la ; ne la marquez pas comme livrée.'), { statusCode: 409 });
      }
      if (executionStatus === 'completed' && status !== 'delivered') {
        throw Object.assign(new Error('Ce cadeau a déjà été livré ou crédité. Il ne peut pas être réouvert ni rejeté.'), { statusCode: 409 });
      }
      const update = {
        status,
        adminNote: note || null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: req.adminActor?.uid || 'admin',
      };
      if (status === 'delivered') {
        update.deliveredAt = admin.firestore.FieldValue.serverTimestamp();
        if (executionStatus === 'manual_pending') {
          update.executionStatus = 'completed';
          update.executionFinishedAt = admin.firestore.FieldValue.serverTimestamp();
          update.fulfillmentMode = 'manual';
        }
      } else if (status === 'pending' && executionStatus === 'provider_failed') {
        update.executionStatus = admin.firestore.FieldValue.delete();
        update.executionOperationId = admin.firestore.FieldValue.delete();
        update.providerOrderId = admin.firestore.FieldValue.delete();
        update.providerStatus = admin.firestore.FieldValue.delete();
        update.providerResponse = admin.firestore.FieldValue.delete();
        update.executionError = admin.firestore.FieldValue.delete();
        update.selectedServiceId = admin.firestore.FieldValue.delete();
        update.selectedServiceName = admin.firestore.FieldValue.delete();
        update.quantity = admin.firestore.FieldValue.delete();
      }
      transaction.update(ref, update);
    });
    clearGiftsCache();
    return res.json({ success: true });
  } catch (error) {
    console.error('Erreur /api/admin/gifts/:id/status:', error);
    return res.status(error.statusCode || 500).json({ success: false, error: error.message });
  }
});

const ADMIN_ORDER_COLLECTIONS = [
  'autoOrders',
  'commandes',
  'orders',
  'orders_automatique',
  'orders_avancee',
  'orders_standard_revendeur',
];

const PAYMENT_COLLECTIONS = [
  'payments',
  'rechargements',
  'recharges',
  'transactions',
  'fapshiTransactions',
  'paymentTransactions',
];

const allUsersCache = { data: null, expires: 0, lastRefresh: 0 };
const usersCountRangeCache = new Map();
const ALL_USERS_CACHE_TTL_MS = 60 * 60 * 1000;

const topUsersTodayCache = { data: null, expires: 0, lastRefresh: 0, dayKey: null };
// Mutualise aussi les appels simultanés dans une même instance Vercel :
// l'ouverture/actualisation répétée de la page ne relance pas le scan du jour.
const topUsersTodayInFlight = new Map();
const TOP_USERS_TODAY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// ✅ FIX #3 : Cache séparé pour les périodes personnalisées du top-users
const topUsersCustomRangeCache = new Map();
const TOP_USERS_CUSTOM_CACHE_TTL_MS = 5 * 60 * 1000;

const depositsCache = { data: null, expires: 0 };
const DEPOSITS_CACHE_TTL_MS = 15 * 60 * 1000;

const ordersCache = { data: null, expires: 0 };
const ORDERS_CACHE_TTL_MS = 15 * 60 * 1000;

const DATE_FIELD_CACHE = {};

// ✅ FIX #4 : detectDateField utilise maintenant KNOWN_DATE_FIELD en priorité
async function detectDateField(collectionName) {
  // Priorité absolue au mapping connu
  if (KNOWN_DATE_FIELD[collectionName]) {
    DATE_FIELD_CACHE[collectionName] = KNOWN_DATE_FIELD[collectionName];
    return KNOWN_DATE_FIELD[collectionName];
  }
  if (DATE_FIELD_CACHE[collectionName] !== undefined) return DATE_FIELD_CACHE[collectionName];
  const candidates = ['createdAt', 'date', 'created_at', 'timestamp', 'dateCreated', 'paidAt'];
  try {
    const sample = await db.collection(collectionName).limit(5).get();
    if (sample.empty) { DATE_FIELD_CACHE[collectionName] = 'createdAt'; return 'createdAt'; }
    const counts = {};
    for (const field of candidates) counts[field] = 0;
    sample.forEach(doc => {
      const data = doc.data() || {};
      for (const field of candidates) {
        if (data[field] !== undefined && data[field] !== null) counts[field]++;
      }
    });
    let bestField = 'createdAt';
    let bestCount = 0;
    for (const field of candidates) {
      if (counts[field] > bestCount) { bestCount = counts[field]; bestField = field; }
    }
    DATE_FIELD_CACHE[collectionName] = bestField;
    return bestField;
  } catch (_) {}
  DATE_FIELD_CACHE[collectionName] = 'createdAt';
  return 'createdAt';
}

// Détecte le type réellement stocké dans le champ date afin d'éviter les
// quatre requêtes redondantes (Timestamp, texte ISO, millisecondes, secondes).
// Plusieurs types sont conservés seulement si l'échantillon confirme des dates mixtes.
const DATE_TYPE_CACHE = new Map();
const DATE_TYPE_TTL_MS = 6 * 60 * 60 * 1000;
function classifyFirestoreDateType(value) {
  if (value && typeof value.toDate === 'function') return 'timestamp';
  if (value instanceof Date) return 'timestamp';
  if (value && typeof value === 'object' && (value.seconds !== undefined || value._seconds !== undefined)) return 'timestamp';
  if (typeof value === 'string') return 'iso';
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 && value < 100000000000 ? 'seconds' : 'milliseconds';
  return null;
}
function dateTypesFromRows(rows, dateField) {
  const counts = { timestamp: 0, iso: 0, milliseconds: 0, seconds: 0 };
  for (const row of rows) {
    const kind = classifyFirestoreDateType(row?.[dateField]);
    if (kind) counts[kind]++;
  }
  const types = Object.entries(counts).filter(([, count]) => count > 0).sort((a,b) => b[1]-a[1]).map(([type]) => type);
  return types.length ? types : ['timestamp', 'iso'];
}
async function getCollectionDateTypes(collectionName, dateField = null) {
  const field = dateField || await detectDateField(collectionName);
  const key = `${collectionName}|${field}`;
  const cached = DATE_TYPE_CACHE.get(key);
  if (cached && cached.expires > Date.now()) return cached.types;
  const sharedKey = `date-types-v3-${sha256Short(key)}`;
  try {
    const shared = await getSharedAdminCache(sharedKey);
    if (shared?.payload?.types?.length) {
      DATE_TYPE_CACHE.set(key, { types: shared.payload.types, expires: shared.expiresAtMs });
      return shared.payload.types;
    }
  } catch (_) {}
  let types = ['timestamp', 'iso'];
  try {
    const sample = await db.collection(collectionName).limit(20).get();
    if (!sample.empty) {
      const detected = dateTypesFromRows(sample.docs.map(doc => doc.data() || {}), field);
      // Ne pas supposer que les 20 premiers documents représentent tout
      // l'historique : certains documents plus anciens utilisent un autre type.
      types = [...new Set(['timestamp', 'iso', ...detected])];
    }
  } catch (error) {
    console.warn(`[DateTypes] Échantillon indisponible ${collectionName}:`, error.message);
  }
  const expires = Date.now() + DATE_TYPE_TTL_MS;
  DATE_TYPE_CACHE.set(key, { types, expires });
  await setSharedAdminCache(sharedKey, { types }, DATE_TYPE_TTL_MS).catch(() => {});
  console.log(`[DateTypes] ${collectionName}.${field}: ${types.join(',')}`);
  return types;
}
function dateBoundForType(date, type) {
  if (!date) return null;
  if (type === 'timestamp') return admin.firestore.Timestamp.fromDate(date);
  if (type === 'iso') return date.toISOString();
  if (type === 'seconds') return Math.floor(date.getTime() / 1000);
  return date.getTime();
}
function buildDateRangeQueries(ref, dateField, start, end, dateTypes) {
  return (dateTypes?.length ? dateTypes : ['timestamp', 'iso']).map(type => {
    let query = ref;
    if (start) query = query.where(dateField, '>=', dateBoundForType(start, type));
    if (end) query = query.where(dateField, '<', dateBoundForType(end, type));
    return { type, query };
  });
}

const CUSTOMER_INDEX_VERSION = 3;
const CUSTOMER_INDEX_SHARD_SIZE = 250;
const CUSTOMER_INDEX_TTL_MS = 24 * 60 * 60 * 1000;

function compactCustomerIndexRow(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    displayName: d.displayName || null, username: d.username || null, name: d.name || null,
    email: d.email || null, phone: d.phone || null, whatsapp: d.whatsapp || null,
    country: d.country || d.countryCode || d.country_code || null,
    balance: Number(d.balance || 0),
    totalOrders: Number(d.totalOrders || 0), totalSpent: Number(d.totalSpent || 0), totalProfit: Number(d.totalProfit || 0),
    adminOrderCount: Number(d.adminOrderCount || 0), adminTotalSpent: Number(d.adminTotalSpent || 0),
    adminTotalProfit: Number(d.adminTotalProfit || 0), adminOrderMetricsVersion: Number(d.adminOrderMetricsVersion || 0),
    adminLastOrderAt: d.adminLastOrderAt || null,
    adminLastOrderAtMs: Number(d.adminLastOrderAtMs || 0),
    createdAt: d.createdAt || null, created_at: d.created_at || null,
    dateCreated: d.dateCreated || null, timestamp: d.timestamp || null,
    lastSignIn: d.lastSignIn || null, lastLoginAt: d.lastLoginAt || null,
    lastActivityAt: d.lastActivityAt || null, lastSeenAt: d.lastSeenAt || null,
    lastDashboardVisit: d.lastDashboardVisit || null,
    resellerLevel: d.resellerLevel || null,
    _createdAtMs: getTimestampMs(d.createdAt || d.created_at || d.dateCreated || d.timestamp),
  };
}

async function getAllUsersSorted(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && allUsersCache.data && now < allUsersCache.expires) return allUsersCache.data;

  // Cache partagé en petits documents afin de rester sous la limite Firestore
  // de taille d'un document et d'éviter 3 500 lectures sur chaque instance Vercel.
  if (!forceRefresh) {
    try {
      const meta = await getSharedAdminCache('customer-index-v3-meta');
      const manifest = meta?.payload;
      if (manifest && manifest.version === CUSTOMER_INDEX_VERSION && Array.isArray(manifest.shards)) {
        const chunks = await Promise.all(manifest.shards.map(key => getSharedAdminCache(key)));
        if (chunks.every(Boolean)) {
          const sharedRows = chunks.flatMap(x => Array.isArray(x.payload) ? x.payload : []);
          if (sharedRows.length === Number(manifest.count || 0)) {
            sharedRows.sort((a, b) => Number(b._createdAtMs || 0) - Number(a._createdAtMs || 0));
            allUsersCache.data = sharedRows;
            allUsersCache.expires = Math.min(meta.expiresAtMs, ...chunks.map(x => x.expiresAtMs));
            allUsersCache.lastRefresh = now;
            return sharedRows;
          }
        }
      }
    } catch (e) { console.warn('[Cache] Index utilisateurs partagé indisponible:', e.message); }
  }

  const allUsers = [];
  let last = null;
  while (true) {
    let q = db.collection('users').orderBy(admin.firestore.FieldPath.documentId()).limit(500);
    if (last) q = q.startAfter(last);
    const page = await q.get();
    if (page.empty) break;
    page.docs.forEach(doc => allUsers.push(compactCustomerIndexRow(doc)));
    last = page.docs[page.docs.length - 1];
    if (page.size < 500) break;
  }
  allUsers.sort((a, b) => b._createdAtMs - a._createdAtMs);
  allUsersCache.data = allUsers;
  allUsersCache.expires = now + CUSTOMER_INDEX_TTL_MS;
  allUsersCache.lastRefresh = now;

  const shardKeys = [];
  for (let i = 0; i < allUsers.length; i += CUSTOMER_INDEX_SHARD_SIZE) {
    const key = `customer-index-v${CUSTOMER_INDEX_VERSION}-part-${String(i / CUSTOMER_INDEX_SHARD_SIZE).padStart(3, '0')}`;
    shardKeys.push(key);
    await setSharedAdminCache(key, allUsers.slice(i, i + CUSTOMER_INDEX_SHARD_SIZE), CUSTOMER_INDEX_TTL_MS);
  }
  await setSharedAdminCache('customer-index-v3-meta', {
    version: CUSTOMER_INDEX_VERSION, count: allUsers.length, shards: shardKeys,
    generatedAt: new Date().toISOString(),
  }, CUSTOMER_INDEX_TTL_MS);
  console.log(`[Cache] ${allUsers.length} profils chargés puis index partagé (${shardKeys.length} fragments, TTL ${Math.round(CUSTOMER_INDEX_TTL_MS / 60000)} min)`);
  return allUsers;
}

async function countUsersInWindow(start, end) {
  try {
    const ref = db.collection('users');
    const dateTypes = await getCollectionDateTypes('users', 'createdAt');
    const modes = buildDateRangeQueries(ref, 'createdAt', start, end, dateTypes);
    const counts = await Promise.all(modes.map(({ query }) => query.count().get().catch(() => null)));
    return counts.reduce((sum, snap) => sum + Number(snap?.data()?.count || 0), 0);
  } catch (_) { return 0; }
}

async function countOrdersInWindow(collectionName, start, end) {
  if (!start && !end) {
    try {
      const r = await db.collection(collectionName).count().get();
      return Number(r.data().count || 0);
    } catch (_) { return 0; }
  }
  const dateField = await detectDateField(collectionName);
  const ref = db.collection(collectionName);
  try {
    const dateTypes = await getCollectionDateTypes(collectionName, dateField);
    const modes = buildDateRangeQueries(ref, dateField, start, end, dateTypes);
    const counts = await Promise.all(modes.map(({ query }) => query.count().get().catch(() => null)));
    return counts.reduce((sum, snap) => sum + Number(snap?.data()?.count || 0), 0);
  } catch (_) { return 0; }
}

// Détection légère des champs financiers par collection. Un échantillon de 20 documents
// est mis en cache 24 h; les requêtes suivantes n'agrègent que les champs utiles.
const FINANCIAL_SCHEMA_CACHE = new Map();
const FINANCIAL_SCHEMA_TTL_MS = 24 * 60 * 60 * 1000;
async function getFinancialFieldSchema(collectionName) {
  const cached = FINANCIAL_SCHEMA_CACHE.get(collectionName);
  if (cached && cached.expires > Date.now()) return cached.schema;
  const sharedKey = `financial-schema-${collectionName}-v2`;
  const shared = await getSharedAdminCache(sharedKey);
  if (shared?.payload) {
    FINANCIAL_SCHEMA_CACHE.set(collectionName, { schema: shared.payload, expires: shared.expiresAtMs });
    return shared.payload;
  }
  const sample = await db.collection(collectionName).limit(20).get();
  const rows = sample.docs.map(doc => doc.data() || {});
  const choose = candidates => {
    let best = null, bestCount = 0;
    for (const key of candidates) {
      const count = rows.reduce((n, row) => n + (row[key] !== undefined && row[key] !== null && row[key] !== '' && Number.isFinite(Number(row[key])) ? 1 : 0), 0);
      if (count > bestCount) { best = key; bestCount = count; }
    }
    return best;
  };
  const defaults = {
    autoOrders: { sales: 'priceXAF', supplierCost: 'providerCostXAF', profit: 'estimatedProfitXAF', refunds: 'refundedAmount' },
    commandes: { sales: 'totalCost', supplierCost: 'providerCostXAF', profit: 'estimatedProfitXAF', refunds: 'refundAmount' },
    orders: { sales: 'amount', supplierCost: 'supplierCostXAF', profit: 'estimatedProfitXAF', refunds: 'refundedAmount' },
    orders_automatique: { sales: 'amount', supplierCost: 'supplierCostXAF', profit: 'estimatedProfitXAF', refunds: 'refundedAmount' },
    orders_avancee: { sales: 'amount', supplierCost: 'supplierCostXAF', profit: 'estimatedProfitXAF', refunds: 'refundedAmount' },
    orders_standard_revendeur: { sales: 'amount', supplierCost: 'supplierCostXAF', profit: 'estimatedProfitXAF', refunds: 'refundedAmount' },
  };
  const fallback = defaults[collectionName] || defaults.orders;
  const dateField = await detectDateField(collectionName);
  const schema = {
    sales: choose(['priceXAF','chargedAmountXAF','paidAmountXAF','amountXAF','finalPriceXAF','orderPriceXAF','totalPriceXAF','totalAmountXAF','totalCost','finalCost','cost','amount','totalAmount','total']) || fallback.sales,
    supplierCost: choose(['providerCostXAF','supplierCostXAF','provider_cost_xaf','supplier_cost_xaf']) || fallback.supplierCost,
    profit: choose(['estimatedProfitXAF']) || fallback.profit,
    refunds: choose(['refundedAmount','refundAmount']) || fallback.refunds,
    dateTypes: dateTypesFromRows(rows, dateField),
  };
  FINANCIAL_SCHEMA_CACHE.set(collectionName, { schema, expires: Date.now() + FINANCIAL_SCHEMA_TTL_MS });
  await setSharedAdminCache(sharedKey, schema, FINANCIAL_SCHEMA_TTL_MS);
  console.log(`[Fin] Schéma agrégé ${collectionName}:`, schema);
  return schema;
}

// ✅ FIX #5 : getFinancialsForCollection avec fallback intelligent
// - Ajout de refundAmount (pour EXO)
// - Fallback mémoire si profit=0 & cost=0 & sales>0 (indique champs manquants EXO)
async function getFinancialsForCollection(colName, start, end) {
  const dateField = await detectDateField(colName);
  const ref = db.collection(colName);
  const queries = [];

  if (!start && !end) {
    queries.push(ref);
  } else {
    // Une même collection peut contenir des dates Firestore Timestamp et des
    // dates ISO historiques. On garde les deux formats connus, plus les types
    // numériques réellement détectés, pour ne pas ignorer des commandes.
    const detectedTypes = await getCollectionDateTypes(colName, dateField);
    const types = [...new Set(['timestamp', 'iso', ...(detectedTypes || []).filter(t => t === 'seconds' || t === 'milliseconds')])];
    queries.push(...buildDateRangeQueries(ref, dateField, start, end, types).map(x => x.query));
  }

  const result = { ordersCount: 0, sales: 0, supplierCost: 0, grossProfit: 0, refunds: 0 };
  let aggregationSucceeded = true;

  // Une seule agrégation par type de date rassemble le nombre de commandes,
  // les variantes historiques de ventes, les coûts, les marges et les retours.
  const fields = {
    ordersCount: admin.firestore.AggregateField.count(),
    a: admin.firestore.AggregateField.sum('priceXAF'),
    b: admin.firestore.AggregateField.sum('totalCost'),
    c: admin.firestore.AggregateField.sum('finalCost'),
    d: admin.firestore.AggregateField.sum('cost'),
    e: admin.firestore.AggregateField.sum('amount'),
    f: admin.firestore.AggregateField.sum('providerCostXAF'),
    g: admin.firestore.AggregateField.sum('supplierCostXAF'),
    h: admin.firestore.AggregateField.sum('estimatedProfitXAF'),
    i: admin.firestore.AggregateField.sum('refundedAmount'),
    j: admin.firestore.AggregateField.sum('refundAmount'),
  };

  for (const query of queries) {
    try {
      const snap = await query.aggregate(fields).get();
      const d = snap.data() || {};
      result.ordersCount += Number(d.ordersCount || 0);
      result.sales += Math.max(
        Number(d.a || 0), Number(d.b || 0), Number(d.c || 0),
        Number(d.d || 0), Number(d.e || 0)
      );
      result.supplierCost += Math.max(Number(d.f || 0), Number(d.g || 0));
      result.grossProfit += Number(d.h || 0);
      result.refunds += Math.max(Number(d.i || 0), Number(d.j || 0));
    } catch (error) {
      aggregationSucceeded = false;
      console.warn(`[Fin] Agrégation indisponible pour ${colName}; calcul de secours requis:`, error.message);
      break;
    }
  }

  // Même règle que l'ancienne version fonctionnelle : lorsqu'une collection
  // possède des ventes mais aucun coût/marge exploitable, recalculer les lignes
  // avec les champs et multiplicateurs propres au fournisseur.
  const needsFallback = !aggregationSucceeded || Boolean(start || end) ||
    (result.sales > 0 && result.grossProfit === 0 && result.supplierCost === 0);

  if (needsFallback) {
    let memSales = 0, memCost = 0, memProfit = 0, memRefunds = 0, memOrders = 0;
    for (const query of queries) {
      try {
        const orderField = (!start && !end) ? admin.firestore.FieldPath.documentId() : dateField;
        let lastDoc = null;
        while (true) {
          let pageQuery = query.orderBy(orderField).limit(500);
          if (lastDoc) pageQuery = pageQuery.startAfter(lastDoc);
          const page = await pageQuery.get();
          if (page.empty) break;
          for (const doc of page.docs) {
            const data = doc.data() || {};
            const fin = await getOrderFinancials(data, null, colName);
            const amount = fin.amount;
            memOrders++;
            memSales += amount || 0;
            memCost += fin.providerCostXAF || 0;
            memProfit += fin.grossProfitXAF || 0;
            memRefunds += fin.refundedAmount || 0;
          }
          lastDoc = page.docs[page.docs.length - 1];
          if (page.size < 500) break;
        }
      } catch (error) {
        console.warn(`[Fin] Lecture de secours échouée pour ${colName}:`, error.message);
      }
    }
    result.ordersCount = memOrders || result.ordersCount;
    result.sales = memSales;
    result.supplierCost = memCost;
    result.grossProfit = memProfit;
    result.refunds = memRefunds;
    console.log(`[Fin] Secours ${colName}: commandes=${result.ordersCount}, ventes=${memSales}, coût=${memCost}, marge=${memProfit}, remboursements=${memRefunds}`);
  }

  return result;
}

async function getFinancialsAllCollections(start, end) {
  let totalSales = 0, totalRefunds = 0, totalSupplierCost = 0, totalProfit = 0, totalOrders = 0;
  const aggregationUnavailableCollections = [];
  const costUnavailableCollections = [];

  for (const colName of ADMIN_ORDER_COLLECTIONS) {
    try {
      const r = await getFinancialsForCollection(colName, start, end);
      totalSales += r.sales;
      totalRefunds += r.refunds;
      totalSupplierCost += r.supplierCost;
      totalProfit += r.grossProfit;
      totalOrders += r.ordersCount;
      if (r.aggregationUnavailable) aggregationUnavailableCollections.push(colName);
      if (r.costUnavailable) costUnavailableCollections.push(colName);
    } catch (e) {
      console.warn(`Financials ${colName}:`, e.message);
    }
  }

  return {
    totalOrders,
    totalSales,
    totalRefunds,
    totalSupplierCost,
    totalProfit,
    netSales: Math.max(0, totalSales - totalRefunds),
    aggregationUnavailableCollections,
    costUnavailableCollections,
  };
}

// Cache mémoire partagé par les routes financières et la vue d'ensemble.
// Une même plage sélectionnée ne relance pas les agrégations Firestore.
const financialRangeAggregateCache = new Map();
const overviewRangeResponseCache = new Map();
const OVERVIEW_RANGE_INFLIGHT = new Map();
const CUSTOM_RANGE_CACHE_TTL_MS = 60 * 60 * 1000;
const FINANCIAL_AGGREGATE_INFLIGHT = new Map();

async function getCachedFinancialAggregate(start, end, forceRefresh = false) {
  const key = `${start ? start.toISOString() : 'open'}|${end ? end.toISOString() : 'open'}`;
  const cacheKey = `financial-aggregate-v4-${sha256Short(key)}`;
  const cached = financialRangeAggregateCache.get(key);
  if (!forceRefresh && cached && Date.now() < cached.expires) return cached.data;
  if (!forceRefresh) {
    const shared = await getSharedAdminCache(cacheKey);
    if (shared) {
      const ttl = Math.max(1000, shared.expiresAtMs - Date.now());
      financialRangeAggregateCache.set(key, { data: shared.payload, expires: Date.now() + ttl });
      return shared.payload;
    }
  }
  if (!forceRefresh && FINANCIAL_AGGREGATE_INFLIGHT.has(key)) return FINANCIAL_AGGREGATE_INFLIGHT.get(key);
  const pending = (async () => {
    const data = await getFinancialsAllCollections(start, end);
    const expiresAt = Date.now() + CUSTOM_RANGE_CACHE_TTL_MS;
    financialRangeAggregateCache.set(key, { data, expires: expiresAt });
    await setSharedAdminCache(cacheKey, data, CUSTOM_RANGE_CACHE_TTL_MS);
    return data;
  })();
  FINANCIAL_AGGREGATE_INFLIGHT.set(key, pending);
  try { return await pending; }
  finally { FINANCIAL_AGGREGATE_INFLIGHT.delete(key); }
}

async function countDepositsAllCollections(start, end) {
  let total = 0;
  for (const colName of PAYMENT_COLLECTIONS) {
    try { total += await countOrdersInWindow(colName, start, end); } catch (_) {}
  }
  return total;
}

const depositsStatsCache = new Map();

async function recordDailyDepositCredit(userId, amountXAF, provider, transactionId, balanceBefore = null, balanceAfter = null, eventDate = new Date()) {
  const uid = String(userId || '').trim();
  const amount = Number(amountXAF || 0);
  if (!uid || !Number.isFinite(amount) || amount <= 0) return;
  const dateKey = localDateKey(new Date(getTimestampMs(eventDate) || Date.now()));
  const userKey = `${dateKey}_${sha256Short(uid)}`;
  const userDayRef = db.collection('adminDailyDepositUsers').doc(userKey);
  const dayRef = db.collection('dailyDepositSummaries').doc(dateKey);
  const creditIdentity = String(transactionId || (uid + '|' + dateKey + '|' + provider + '|' + amount));
  const creditRef = db.collection('adminDailyDepositCredits')
    .doc(sha256Short(String(provider || 'Inconnu') + '|' + creditIdentity));
  let updatedUserTotal = amount;
  let updatedUserCount = 1;
  let recordedNewCredit = false;

  await db.runTransaction(async tx => {
    const [userDaySnap, daySnap, creditSnap] = await Promise.all([
      tx.get(userDayRef), tx.get(dayRef), tx.get(creditRef)
    ]);
    if (creditSnap.exists) return;
    recordedNewCredit = true;
    const prior = userDaySnap.exists ? (userDaySnap.data() || {}) : {};
    updatedUserTotal = Number(prior.amountXAF || 0) + amount;
    updatedUserCount = Number(prior.count || 0) + 1;
    const day = daySnap.exists ? (daySnap.data() || {}) : {};
    const existingTop = day.topDepositor || null;
    const candidate = { userId: uid, amount: updatedUserTotal, count: updatedUserCount, lastAt: new Date().toISOString() };
    const topDepositor = !existingTop || updatedUserTotal > Number(existingTop.amount || 0) ? candidate : existingTop;

    tx.set(userDayRef, {
      userId: uid, dateKey, amountXAF: updatedUserTotal, count: updatedUserCount,
      lastAt: admin.firestore.FieldValue.serverTimestamp(), provider: String(provider || 'Inconnu'),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    tx.set(dayRef, {
      dateKey, topDepositor,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    tx.set(creditRef, {
      userId: uid,
      provider: String(provider || 'Inconnu'),
      transactionId: creditIdentity,
      amountXAF: amount,
      dateKey,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });

  await upsertDepositOperationLog({
    type: 'deposit_credit', action: 'Recharge créditée', userId: uid,
    amountXAF: amount, provider, transactionId, status: 'CONFIRMED',
    balanceBefore, balanceAfter, source: 'system',
  });
  depositsStatsCache.clear();
}

const PAYMENT_SCHEMA_CACHE = new Map();
const PAYMENT_SCHEMA_TTL_MS = 24 * 60 * 60 * 1000;
async function getPaymentFieldSchema(collectionName) {
  const cached = PAYMENT_SCHEMA_CACHE.get(collectionName);
  if (cached && cached.expires > Date.now()) return cached.schema;
  const sharedKey = `payment-schema-${collectionName}-v3`;
  const shared = await getSharedAdminCache(sharedKey);
  if (shared?.payload) {
    PAYMENT_SCHEMA_CACHE.set(collectionName, { schema: shared.payload, expires: shared.expiresAtMs });
    return shared.payload;
  }
  const dateField = await detectDateField(collectionName);
  const sample = await db.collection(collectionName).limit(20).get();
  const rows = sample.docs.map(doc => doc.data() || {});
  // Choisir d'abord les champs réellement crédités selon le schéma de chaque
  // fournisseur. Ne jamais préférer requestedAmount au montant crédité juste
  // parce qu'il est plus souvent renseigné.
  const preferredKeysByCollection = {
    paymentTransactions: ['creditedAmountXAF', 'amountXAF'],
    ashtechpayTransactions: ['creditedAmountXAF', 'amountXAF'],
    fapshiTransactions: ['creditedAmountXAF', 'amountConfirmed', 'creditedAmount', 'amountCreditedXAF'],
    payments: ['creditedAmountXAF', 'amountXAF', 'amountCredited'],
    rechargements: ['creditedAmountXAF', 'amountXAF', 'amountCredited'],
    recharges: ['creditedAmountXAF', 'amountXAF', 'amountCredited'],
    transactions: ['amountXAF', 'creditedAmountXAF', 'amountCredited'],
  };
  const keys = [...(preferredKeysByCollection[collectionName] || []), 'amount', 'total', 'montant'];
  let best = null, bestCount = 0;
  for (const key of keys) {
    const count = rows.reduce((n, row) => n + (row[key] !== undefined && row[key] !== null && row[key] !== '' && Number.isFinite(Number(row[key])) ? 1 : 0), 0);
    if (count > bestCount) { best = key; bestCount = count; }
  }
  const schema = { amountField: best || 'amount', dateTypes: dateTypesFromRows(rows, dateField) };
  PAYMENT_SCHEMA_CACHE.set(collectionName, { schema, expires: Date.now() + PAYMENT_SCHEMA_TTL_MS });
  await setSharedAdminCache(sharedKey, schema, PAYMENT_SCHEMA_TTL_MS);
  return schema;
}

async function getDepositsStatsAllCollections(start, end) {
  const cacheKey = `${start ? localDateKey(start) : 'all'}|${end ? localDateKey(new Date(end.getTime() - 1)) : 'all'}`;
  const cached = depositsStatsCache.get(cacheKey);
  if (cached && Date.now() < cached.expires) return cached.data;
  const sharedKey = `deposit-aggregate-v2-${sha256Short(cacheKey)}`;
  const shared = await getSharedAdminCache(sharedKey);
  if (shared) {
    depositsStatsCache.set(cacheKey, { data: shared.payload, expires: shared.expiresAtMs });
    return shared.payload;
  }

  let total = 0, success = 0, pending = 0, failed = 0, totalCreditedXAF = 0;
  const successVariants = ['CONFIRMED','confirmed','SUCCESS','success','SUCCEEDED','succeeded','PAID','paid','SUCCESSFUL','successful','completed','COMPLETED'];
  const pendingVariants = ['PENDING','pending','PROCESSING','processing','INITIATED','initiated','WAITING','waiting'];
  const failedVariants = ['FAILED','failed','FAILURE','failure','CANCELLED','cancelled','REJECTED','rejected','EXPIRED','expired'];

  for (const colName of PAYMENT_COLLECTIONS) {
    const dateField = await detectDateField(colName);
    const schema = await getPaymentFieldSchema(colName);
    const ref = db.collection(colName);
    const baseQueries = (!start && !end)
      ? [{ query: ref }]
      : buildDateRangeQueries(ref, dateField, start, end, schema.dateTypes);

    for (const { query: baseQuery } of baseQueries) {
      try {
        const amountAgg = schema.amountField
          ? { count: admin.firestore.AggregateField.count(), credited: admin.firestore.AggregateField.sum(schema.amountField) }
          : { count: admin.firestore.AggregateField.count() };
        const [allAgg, successAgg, pendingAgg, failedAgg] = await Promise.all([
          baseQuery.aggregate({ count: admin.firestore.AggregateField.count() }).get(),
          baseQuery.where('status', 'in', successVariants).aggregate(amountAgg).get(),
          baseQuery.where('status', 'in', pendingVariants).aggregate({ count: admin.firestore.AggregateField.count() }).get(),
          baseQuery.where('status', 'in', failedVariants).aggregate({ count: admin.firestore.AggregateField.count() }).get(),
        ]);
        total += Number(allAgg.data()?.count || 0);
        success += Number(successAgg.data()?.count || 0);
        pending += Number(pendingAgg.data()?.count || 0);
        failed += Number(failedAgg.data()?.count || 0);
        totalCreditedXAF += Number(successAgg.data()?.credited || 0);
      } catch (error) {
        console.warn(`[DepositsStats] Agrégation indisponible pour ${colName}:`, error.message);
      }
    }
  }

  // Le meilleur déposant est lu depuis le récapitulatif quotidien construit
  // pendant la confirmation du paiement : aucun téléchargement de transactions.
  let topDepositor = null;
  if (start) {
    const dateKey = localDateKey(start);
    try {
      const summarySnap = await db.collection('dailyDepositSummaries').doc(dateKey).get();
      const top = summarySnap.exists ? (summarySnap.data()?.topDepositor || null) : null;
      if (top?.userId) {
        const userSnap = await db.collection('users').doc(String(top.userId)).get();
        const user = userSnap.exists ? (userSnap.data() || {}) : {};
        topDepositor = {
          userId: top.userId,
          name: user.displayName || user.username || user.name || 'Anonyme',
          email: user.email || null, phone: user.phone || user.whatsapp || null,
          country: user.country || null,
          amount: Number(top.amount || 0), count: Number(top.count || 0), lastAt: top.lastAt || null,
        };
      }
    } catch (error) { console.warn('[DepositsStats] Résumé quotidien indisponible:', error.message); }
  }

  const data = { total, success, pending, failed, totalCreditedXAF, topDepositor, topDepositorIndexed: Boolean(topDepositor) };
  depositsStatsCache.set(cacheKey, { data, expires: Date.now() + 30 * 60 * 1000 });
  await setSharedAdminCache(sharedKey, data, 30 * 60 * 1000);
  return data;
}

async function getTopUsersToday(forceRefresh = false) {
  const now = new Date();
  const local = new Date(now.getTime() + 60 * 60 * 1000);
  const todayStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 60 * 60 * 1000);
  const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
  const dayKey = localDateKey(todayStart);
  const sharedKey = `top-users-today-v2-${dayKey}`;

  // Un seul parcours du jour par date. Le paramètre refresh du navigateur
  // ne contourne volontairement pas ce verrou quotidien.
  if (topUsersTodayCache.data && topUsersTodayCache.dayKey === dayKey && Date.now() < topUsersTodayCache.expires) {
    return topUsersTodayCache.data;
  }

  const alreadyRunning = topUsersTodayInFlight.get(dayKey);
  if (alreadyRunning) return alreadyRunning;

  const computation = (async () => {
    const cached = await getSharedAdminCache(sharedKey);
    if (cached && Array.isArray(cached.payload)) {
      topUsersTodayCache.data = cached.payload;
      topUsersTodayCache.dayKey = dayKey;
      topUsersTodayCache.expires = cached.expiresAtMs;
      return cached.payload;
    }

    // Verrou Firestore commun à toutes les instances Vercel : deux instances
    // démarrées en parallèle ne peuvent pas scanner les commandes du jour
    // chacune de leur côté.
    const dailyLockRef = db.collection('adminDashboardSettings').doc(`topUsersDailySnapshot-${dayKey}`);
    let ownsLock = false;
    await db.runTransaction(async tx => {
      const lockSnap = await tx.get(dailyLockRef);
      if (lockSnap.exists) return;
      tx.create(dailyLockRef, {
        dayKey,
        status: 'running',
        startedAt: admin.firestore.FieldValue.serverTimestamp(),
        startedAtMs: Date.now(),
      });
      ownsLock = true;
    });

    if (!ownsLock) {
      // Une autre instance est responsable du calcul. On attend brièvement
      // son résultat partagé, sans démarrer un second parcours coûteux.
      for (let attempt = 0; attempt < 8; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const ready = await getSharedAdminCache(sharedKey);
        if (ready && Array.isArray(ready.payload)) {
          topUsersTodayCache.data = ready.payload;
          topUsersTodayCache.dayKey = dayKey;
          topUsersTodayCache.expires = ready.expiresAtMs;
          return ready.payload;
        }
      }
      console.warn(`[TopUsers] Le snapshot du ${dayKey} est encore en cours dans une autre instance.`);
      return [];
    }

    try {
      const result = await computeTopUsersInRange(todayStart, now);
      const ttl = Math.max(60 * 1000, tomorrowStart.getTime() - Date.now());
      await setSharedAdminCache(sharedKey, result, ttl);
      await dailyLockRef.set({ status: 'completed', completedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      topUsersTodayCache.data = result;
      topUsersTodayCache.dayKey = dayKey;
      topUsersTodayCache.expires = Date.now() + ttl;
      topUsersTodayCache.lastRefresh = Date.now();
      return result;
    } catch (error) {
      await dailyLockRef.set({ status: 'failed', failedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
      throw error;
    }
  })();

  topUsersTodayInFlight.set(dayKey, computation);
  try {
    return await computation;
  } finally {
    topUsersTodayInFlight.delete(dayKey);
  }
}
async function getTopUsersInRange(dateStart, dateEnd, forceRefresh = false) {
  const now = Date.now();
  const cacheEnd = dateEnd ? Math.floor(dateEnd.getTime() / (5 * 60 * 1000)) * (5 * 60 * 1000) : 'x';
  const cacheKey = `${dateStart?.getTime() || 'x'}_${cacheEnd}`;
  const sharedKey = `top-users-range-v3-${sha256Short(cacheKey)}`;
  const cached = topUsersCustomRangeCache.get(cacheKey);
  if (!forceRefresh && cached && now < cached.expires) return cached.data;
  if (!forceRefresh) {
    const shared = await getSharedAdminCache(sharedKey);
    if (shared && Array.isArray(shared.payload)) {
      topUsersCustomRangeCache.set(cacheKey, { data: shared.payload, expires: shared.expiresAtMs });
      return shared.payload;
    }
  }
  const result = await computeTopUsersInRange(dateStart, dateEnd);
  topUsersCustomRangeCache.set(cacheKey, { data: result, expires: now + 60 * 60 * 1000 });
  await setSharedAdminCache(sharedKey, result, 60 * 60 * 1000);
  return result;
}

// Les périodes courtes sont parcourues avec pagination Firestore, sans limite
// arbitraire de 1 000 commandes. Les mêmes statuts/champs financiers que la
// fiche client sont appliqués : attente incluse, annulation/rejet exclus.
async function computeTopUsersInRange(start, end) {
  const userAgg = new Map();

  for (const colName of ADMIN_ORDER_COLLECTIONS) {
    const ref = db.collection(colName);
    try {
      const dateField = await detectDateField(colName);
      const dateTypes = await getCollectionDateTypes(colName, dateField);
      const rangeModes = buildDateRangeQueries(ref, dateField, start, end, dateTypes)
        .map(item => ({ label: item.type, query: item.query }));
      const seenDocIds = new Set();

      for (const mode of rangeModes) {
        let lastDoc = null;
        while (true) {
          let q = mode.query.orderBy(dateField, 'desc').limit(500);
          if (lastDoc) q = q.startAfter(lastDoc);

          let snap;
          try {
            snap = await q.get();
          } catch (queryError) {
            // Une collection peut contenir des dates de types différents.
            // L'échec d'un format ne doit pas empêcher la lecture des autres.
            console.warn(`[TopUsers] ${colName} (${mode.label}) :`, queryError.message);
            break;
          }
          if (snap.empty) break;

          for (const doc of snap.docs) {
            if (seenDocIds.has(doc.id)) continue;
            seenDocIds.add(doc.id);
            const order = doc.data() || {};
            const ownerIds = getCustomerOrderOwnerIds(order);
            if (!ownerIds.length) continue;
            const contribution = await getCustomerOrderContribution(order, colName);
            if (!contribution.included) continue;

            const createdAt = order[dateField] || order.createdAt || order.created_at || order.date || null;
            let createdAtMs = getTimestampMs(createdAt);
            if (typeof createdAt === 'number' && createdAt > 0 && createdAt < 100000000000) {
              createdAtMs = createdAt * 1000;
            }
            // Garde-fou sur la plage réelle, indépendamment du type Firestore.
            if (start && createdAtMs && createdAtMs < start.getTime()) continue;
            if (end && createdAtMs && createdAtMs >= end.getTime()) continue;

            ownerIds.forEach(uid => {
              const cur = userAgg.get(uid) || { count: 0, totalPaid: 0, totalProfit: 0, orders: [], lastOrderAt: null };
              cur.count++;
              if (contribution.amount !== null) cur.totalPaid += Number(contribution.amount || 0);
              if (contribution.profit !== null) cur.totalProfit += contribution.profit;
              if (!cur.lastOrderAt || createdAtMs > getTimestampMs(cur.lastOrderAt)) cur.lastOrderAt = createdAt;
              if (cur.orders.length < 10) {
                cur.orders.push({
                  orderId: order.orderId || order.reference || order.order_id || doc.id,
                  serviceName: order.serviceName || order.service_name || order.name || 'Service',
                  provider: contribution.financials?.provider || null,
                  amount: contribution.amount,
                  profit: contribution.profit,
                  status: order.status || order.orderStatus || order.state || 'Inconnu',
                  createdAt,
                });
              }
              userAgg.set(uid, cur);
            });
          }

          lastDoc = snap.docs[snap.docs.length - 1];
          if (snap.size < 500) break;
        }
      }
    } catch (e) {
      console.warn(`TopUsers computeTopUsersInRange ${colName}:`, e.message);
    }
  }

  const ranked = [...userAgg.entries()].map(([id, stats]) => ({ id, ...stats }))
    .sort((a, b) => (b.count - a.count) || (b.totalPaid - a.totalPaid) || (b.totalProfit - a.totalProfit));
  const topRows = ranked.slice(0, 20);
  const userSnaps = await Promise.all(topRows.map(row => db.collection('users').doc(row.id).get()));
  const usersMap = new Map();
  userSnaps.forEach(s => {
    if (s.exists) {
      const u = s.data() || {};
      usersMap.set(s.id, {
        name: u.displayName || u.username || u.name || 'Client',
        email: u.email || null,
        phone: u.phone || u.whatsapp || null,
        country: u.country || null,
        balance: Number(u.balance || 0),
        createdAt: u.createdAt || u.created_at || null,
        lastActivityAt: u.lastActivityAt || u.lastSeenAt || u.lastDashboardVisit || u.lastSignIn || u.lastLoginAt || null,
      });
    }
  });

  return topRows.map(row => {
    const u = usersMap.get(row.id) || {};
    return {
      id: row.id,
      name: u.name || 'Client',
      email: u.email || null,
      phone: u.phone || null,
      country: u.country || null,
      balance: Number(u.balance || 0),
      createdAt: u.createdAt || null,
      lastActivityAt: u.lastActivityAt || null,
      orderCount: row.count,
      totalOrders: row.count,
      periodOrderCount: row.count,
      totalSpent: Math.round(row.totalPaid),
      totalPaid: Math.round(row.totalPaid),
      totalProfit: Math.round(row.totalProfit),
      lastOrderAt: row.lastOrderAt || null,
      orders: row.orders,
    };
  });
}

async function readOrderCounters() {
  const snapshots = await Promise.all(ADMIN_ORDER_COLLECTIONS.map(name => db.collection(name).count().get().catch(() => ({ data: () => ({ count: 0 }) }))));
  const counts = {}; let total = 0;
  snapshots.forEach((snap, index) => { const n = Number(snap.data()?.count || 0); counts[ADMIN_ORDER_COLLECTIONS[index]] = n; total += n; });
  return { total, counts };
}

const ADMIN_COUNTRY_CODES = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(/\s+/);
function getCountryAliases(value) {
  const raw = String(value || '').trim(); if (!raw) return [];
  let code = /^[a-z]{2}$/i.test(raw) ? raw.toUpperCase() : '';
  const fr = new Intl.DisplayNames(['fr'], { type: 'region' });
  const en = new Intl.DisplayNames(['en'], { type: 'region' });
  if (!code) {
    const target = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    code = ADMIN_COUNTRY_CODES.find(c => [fr.of(c), en.of(c), c].some(n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() === target)) || '';
  }
  if (!code) return [...new Set([raw, raw.toLowerCase(), raw.toUpperCase()])].slice(0, 10);
  return [...new Set([code, code.toLowerCase(), fr.of(code), String(fr.of(code) || '').toLowerCase(), en.of(code), String(en.of(code) || '').toLowerCase()])].filter(Boolean).slice(0, 10);
}

function getOrderAmountXAF(d = {}, collectionName = '') {
  const keys = ['finalPriceXAF','chargedAmountXAF','priceXAF','paidAmountXAF','amountXAF','orderPriceXAF','totalPriceXAF','totalAmountXAF'];
  if (collectionName === 'commandes') keys.push('totalCost','finalCost','cost');
  keys.push('amount','totalAmount','total');
  let explicitZero = false;
  for (const key of keys) {
    const value=d[key]; if(value===undefined||value===null||value===''||!Number.isFinite(Number(value)))continue;
    const n=Math.max(0,Number(value)); if(n>0)return n; explicitZero=true;
  }
  return explicitZero ? 0 : null;
}

function getOrderQuantityValue(d = {}) {
  const keys = ['quantity', 'qty', 'count', 'units', 'orderQuantity'];
  for (const key of keys) {
    const value = Number(d[key]);
    if (Number.isFinite(value) && value > 0) return Math.max(1, Math.round(value));
  }
  return 1;
}

function getAdminServicesCatalog() {
  const cached = adminCache && adminCache.services;
  if (!cached) return [];
  if (Array.isArray(cached.services)) return cached.services;
  return [];
}

function normalizeLooseLookup(value) {
  return String(value || '').trim().normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[\s_\-]+/g, ' ');
}

function findAdminServiceForOrder(order = {}, provider = null, collectionName = '') {
  const catalog = getAdminServicesCatalog();
  if (!catalog.length) return null;
  const providerName = normalizeProvider(provider || order.provider || order.fournisseur || order.providerName || order.supplier || (collectionName === 'commandes' ? 'EXO' : null));
  const providerId = String(order.serviceId || order.providerServiceId || order.service_id || order.service || order.itemId || order.item_id || '').trim();
  const serviceName = normalizeLooseLookup(order.serviceName || order.service_name || order.name || order.title || order.packageName || order.productName || '');
  const serviceType = normalizeLooseLookup(order.serviceType || order.type || '');

  const sameProvider = svc => normalizeProvider(svc.provider) === providerName || !providerName || providerName === 'inconnu';
  const idMatch = svc => providerId && String(svc.id || svc.providerServiceId || '').trim() === providerId;
  const nameMatch = svc => serviceName && normalizeLooseLookup(svc.name).includes(serviceName);
  const reverseNameMatch = svc => serviceName && serviceName.includes(normalizeLooseLookup(svc.name));
  const typeMatch = svc => serviceType && normalizeLooseLookup(svc.type || '').includes(serviceType);

  return catalog.find(svc => sameProvider(svc) && (idMatch(svc) || nameMatch(svc) || reverseNameMatch(svc) || typeMatch(svc))) || null;
}

function computeAdminOrderTotalsFromService(order = {}, service = null, provider = null, collectionName = '') {
  const qty = getOrderQuantityValue(order);
  const orderType = String(order.pricingMode || order.serviceType || order.type || service?.type || '').toLowerCase();
  const pricingMode = normalizePricingMode(orderType);
  const unitAmount = Number(service?.finalPrice || service?.priceXAF || 0) || 0;
  const unitCost = Number(service?.providerCost || service?.providerCostXAF || 0) || 0;

  const amount = pricingMode === 'package'
    ? unitAmount
    : pricingMode === 'per_unit'
      ? Math.round(unitAmount * qty)
      : Math.round((unitAmount / 1000) * qty);
  const providerCostXAF = pricingMode === 'package'
    ? unitCost
    : pricingMode === 'per_unit'
      ? Math.round(unitCost * qty)
      : Math.round((unitCost / 1000) * qty);
  return { amount, providerCostXAF, grossProfitXAF: amount - providerCostXAF };
}

async function ensureAdminServicesCatalog() {
  const cached = getAdminServicesCatalog();
  if (cached.length) return cached;
  try {
    const data = await getServicesData();
    return Array.isArray(data?.services) ? data.services : [];
  } catch (_) {
    return [];
  }
}

// ✅ FIX #9 : getOrderFinancials résout automatiquement le provider via KNOWN_PROVIDER_BY_COLLECTION
// quand rawProvider est null (cas EXO)
async function getOrderFinancials(d = {}, rawProvider = null, collectionName = '') {
  let amount = getOrderAmountXAF(d, collectionName);
  const explicitProvider = rawProvider || d.provider || d.fournisseur || d.providerName || d.supplier || d.api || null;
  const resolvedProvider = (!explicitProvider || (collectionName === 'commandes' && String(explicitProvider).toLowerCase() === 'commandes'))
    ? (KNOWN_PROVIDER_BY_COLLECTION[collectionName] || explicitProvider)
    : explicitProvider;
  const provider = normalizeProvider(resolvedProvider);
  const multiplierByProvider = { MTP: MTP_MULTIPLIER, EXO: EXO_MULTIPLIER, AfriqueBoost: AFB_MULTIPLIER };
  const storedMultiplier = Number(d.providerMultiplier || d.multiplier || 0);
  const multiplier = storedMultiplier > 0 ? storedMultiplier : multiplierByProvider[provider];

  const costCandidates = [d.providerCostXAF, d.supplierCostXAF, d.provider_cost_xaf, d.supplier_cost_xaf]
    .filter(value => value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value)))
    .map(value => Math.max(0, Number(value)));
  const storedCost = costCandidates.find(value => value > 0);
  let providerCostXAF = storedCost === undefined ? null : storedCost;
  let providerCostEstimated = false;

  // Version 2 contains an immutable provider-rate snapshot. Do not replace a
  // real loss with a positive guessed margin when a discount exceeded markup.
  if (Number(d.profitCalculationVersion || 0) >= 2 && providerCostXAF !== null && amount !== null) {
    const refundedAmount = Math.max(0, Number(d.refundedAmount ?? d.refundAmount ?? 0) || 0);
    const grossProfitXAF = amount - providerCostXAF - refundedAmount;
    return {
      amount, provider, providerCostXAF, grossProfitXAF,
      profitMarginPct: amount > 0 ? Math.round((grossProfitXAF / amount) * 10000) / 100 : null,
      providerCostEstimated: false, profitEstimated: false,
      multiplier: multiplier || null, refundedAmount,
    };
  }

  const storedProfit = d.estimatedProfitXAF;
  if (providerCostXAF === null && amount !== null && amount > 0 &&
      storedProfit !== undefined && storedProfit !== null && Number.isFinite(Number(storedProfit)) &&
      Number(storedProfit) > 0 && !multiplier) {
    providerCostXAF = amount - Number(storedProfit);
    providerCostEstimated = true;
  }

  // EXO reseller orders written before the snapshot migration stored their
  // undiscounted retail price in originalCost. Use it instead of the discounted
  // amount so that the supplier cost is not understated.
  const originalRetailPrice = Number(d.listPriceXAF ?? d.originalCost ?? d.originalPrice ?? 0);
  if (providerCostXAF === null && multiplier && multiplier > 0 && amount !== null && amount > 0) {
    const referencePrice = Number.isFinite(originalRetailPrice) && originalRetailPrice > 0
      ? originalRetailPrice : amount;
    providerCostXAF = Math.round(referencePrice / multiplier);
    providerCostEstimated = true;
  }

  if ((amount === null || providerCostXAF === null || providerCostXAF <= 0) && d.serviceName) {
    const catalog = await ensureAdminServicesCatalog();
    const service = findAdminServiceForOrder(d, provider, collectionName) ||
      catalog.find(s => normalizeLooseLookup(s.name).includes(normalizeLooseLookup(d.serviceName)) ||
        normalizeLooseLookup(d.serviceName).includes(normalizeLooseLookup(s.name)));
    if (service) {
      const serviceTotals = computeAdminOrderTotalsFromService(d, service, provider, collectionName);
      if (amount === null || amount <= 0) amount = serviceTotals.amount;
      if (providerCostXAF === null || providerCostXAF <= 0) providerCostXAF = serviceTotals.providerCostXAF;
      providerCostEstimated = true;
    }
  }

  const refundedAmount = Math.max(0, Number(d.refundedAmount ?? d.refundAmount ?? 0) || 0);
  const grossProfitXAF = amount !== null && providerCostXAF !== null
    ? amount - providerCostXAF - refundedAmount
    : null;
  return {
    amount, provider, providerCostXAF, grossProfitXAF,
    profitMarginPct: amount > 0 && grossProfitXAF !== null ? Math.round((grossProfitXAF / amount) * 10000) / 100 : null,
    providerCostEstimated, profitEstimated: providerCostEstimated || grossProfitXAF === null,
    multiplier: multiplier || null, refundedAmount,
  };
}

// Version explicite des métriques clients : les classements et les fiches
// doivent provenir de la même reconstruction avant d'être présentés comme exacts.
const CUSTOMER_ORDER_METRICS_VERSION = 3;
const CUSTOMER_ORDER_OWNER_FIELDS = ['userId', 'uid', 'user_id', 'customerId', 'customerUid', 'ownerId', 'ownerUid', 'buyerId', 'buyerUid', 'clientId', 'clientUid', 'creatorId', 'createdBy'];

function normalizeCustomerOrderStatus(order = {}) {
  return String(order.status || order.orderStatus || order.state || '')
    .trim()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function isCustomerOrderExcluded(order = {}) {
  const status = normalizeCustomerOrderStatus(order);
  return status.startsWith('annul') || status.includes('cancel') ||
    status.startsWith('rejet') || status.includes('reject');
}

function isCustomerMarginEligible(order = {}) {
  const status = normalizeCustomerOrderStatus(order);
  return ['success', 'successful', 'succeeded', 'succes', 'reussi', 'completed', 'complete',
    'delivered', 'termine', 'en_cours', 'in_progress', 'processing'].includes(status) ||
    status.startsWith('success') || status.startsWith('succes') || status.startsWith('reussi') ||
    status.startsWith('completed') || status.startsWith('complete') || status.startsWith('delivered') ||
    status.startsWith('termine') || status.startsWith('en_cours') || status.startsWith('in_progress') ||
    status.startsWith('processing');
}

function getCustomerOrderOwnerIds(order = {}) {
  return [...new Set(CUSTOMER_ORDER_OWNER_FIELDS
    .map(field => String(order[field] || '').trim())
    .filter(Boolean))];
}

async function getCustomerOrderContribution(order = {}, collectionName = '') {
  if (isCustomerOrderExcluded(order)) {
    return { included: false, amount: null, profit: null, profitEligible: false, profitUnavailable: false, financials: null };
  }
  const financials = await getOrderFinancials(
    order,
    order.provider || order.fournisseur || order.providerName || order.supplier || (collectionName === 'commandes' ? 'EXO' : null),
    collectionName
  );
  const profitEligible = !isCustomerOrderExcluded(order);
  const profitKnown = profitEligible && financials.grossProfitXAF !== null &&
    financials.grossProfitXAF !== undefined && Number.isFinite(Number(financials.grossProfitXAF));
  return {
    included: true,
    amount: financials.amount,
    profit: profitKnown ? Number(financials.grossProfitXAF) : null,
    profitEligible,
    profitUnavailable: profitEligible && !profitKnown,
    financials,
  };
}

function isCustomerMetricsStateReady(state) {
  return Number(state?.payload?.version || 0) >= CUSTOMER_ORDER_METRICS_VERSION && Boolean(state?.payload?.completedAt);
}

async function fetchCustomerOrderDocuments(userId) {
  const rows = await Promise.all(ADMIN_ORDER_COLLECTIONS.map(async collectionName => {
    const snapshots = await Promise.all(CUSTOMER_ORDER_OWNER_FIELDS.map(field =>
      db.collection(collectionName).where(field, '==', userId).get()
    ));
    const unique = new Map();
    snapshots.forEach(snapshot => snapshot.docs.forEach(doc => unique.set(doc.id, doc)));
    return { collectionName, docs: [...unique.values()] };
  }));
  return rows;
}

function normalizeProvider(value) {
  const p = String(value || '').trim().toLowerCase().replace(/[ _-]+/g, '');
  if (!p) return 'inconnu';
  if (p.includes('mtp') || p.includes('morethanpanel')) return 'MTP';
  if (p.includes('exo')) return 'EXO';
  if (p.includes('afriqueboost') || p === 'afb') return 'AfriqueBoost';
  if (p.includes('smmwiz')) return 'SMMWiz';
  if (p.includes('smmgen')) return 'SMMGen';
  return String(value).trim();
}

async function countPendingAdminOrders() {
  const variants = ['En attente','en attente','pending','Pending'];
  const snapshots = await Promise.all(ADMIN_ORDER_COLLECTIONS.map(name => db.collection(name).where('status','in',variants).count().get().catch(() => ({ data: () => ({ count: 0 }) }))));
  return snapshots.reduce((sum, snap) => sum + Number(snap.data()?.count || 0), 0);
}

// ═══════════════════════════════════════════════════════════════
// ✅ FIX #10 : Route /diagnostic pour debug (nouvelle route,
// n'affecte aucune route existante)
// ═══════════════════════════════════════════════════════════════
adminRouter.get('/diagnostic', async (req, res) => {
  try {
    const collections = [...ADMIN_ORDER_COLLECTIONS, ...PAYMENT_COLLECTIONS];
    const results = {};
    for (const name of collections) {
      try {
        const c = await db.collection(name).count().get();
        const dateField = await detectDateField(name);
        const sample = await db.collection(name).limit(1).get();
        let sampleFields = null;
        if (!sample.empty) {
          const data = sample.docs[0].data();
          sampleFields = Object.keys(data).slice(0, 20);
        }
        results[name] = {
          count: c.data().count,
          dateField,
          provider: KNOWN_PROVIDER_BY_COLLECTION[name] || (sampleFields && sampleFields.includes('provider') ? 'dynamic (champ provider)' : 'auto'),
          sampleFields,
        };
      } catch (e) {
        results[name] = { error: e.message };
      }
    }
    res.json({ success: true, collections: results, timestamp: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

adminRouter.get('/overview', async (req, res) => {
  try {
    const forceRefresh = String(req.query.refresh || '') === '1';
    const cached = !forceRefresh ? memCacheGet(adminMemoryCache.overview) : null;
    if (cached) return res.json({ success: true, data: cached, cached: true });
    if (!forceRefresh) {
      const shared = await getSharedAdminCache('overview-v3');
      if (shared) { memCacheSet(adminMemoryCache.overview, shared.payload, Math.max(1000, shared.expiresAtMs - Date.now())); return res.json({ success: true, data: shared.payload, cached: true, cacheScope: 'shared' }); }
    }

    const now = new Date();
    const local = new Date(now.getTime() + 60 * 60 * 1000);
    const todayStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 60 * 60 * 1000);
    const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
    const yesterdayStart = new Date(todayStart.getTime() - 24 * 60 * 60 * 1000);
    const dayBeforeStart = new Date(todayStart.getTime() - 48 * 60 * 60 * 1000);

    const dayOfWeek = local.getUTCDay();
    const daysFromMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const startOfThisWeek = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysFromMonday) - 60 * 60 * 1000);
    const startOfLastWeek = new Date(startOfThisWeek.getTime() - 7 * 24 * 60 * 60 * 1000);

    const usersRef = db.collection('users'); const giftsRef = db.collection('welcomeGiftClaims');

    const todayKey = localDateKey(todayStart);
    const yesterdayKey = localDateKey(yesterdayStart);
    const dayBeforeKey = localDateKey(dayBeforeStart);
    const dayKeys = [todayKey, yesterdayKey, dayBeforeKey];

    const [
      usersCount, newUsersThisWeek, newUsersLastWeek, newUsersToday, newUsersYesterday, newUsersDayBefore,
      orderCounters,
      ordersTodayCounts, ordersYesterdayCounts, ordersDayBeforeCounts, pendingOrdersCount, giftsPending, giftsLate,
      finToday,
      visitAgg, activeVisitors7d, balanceAgg,
      counterDocs,
      depositsTodayStats, depositsYesterdayStats, depositsDayBeforeStats,
    ] = await Promise.all([
      usersRef.count().get(),
      countUsersInWindow(startOfThisWeek, now),
      countUsersInWindow(startOfLastWeek, startOfThisWeek),
      countUsersInWindow(todayStart, tomorrowStart),
      countUsersInWindow(yesterdayStart, todayStart),
      countUsersInWindow(dayBeforeStart, yesterdayStart),
      readOrderCounters(),
      Promise.all(ADMIN_ORDER_COLLECTIONS.map(name => countOrdersInWindow(name, todayStart, tomorrowStart))),
      Promise.all(ADMIN_ORDER_COLLECTIONS.map(name => countOrdersInWindow(name, yesterdayStart, todayStart))),
      Promise.all(ADMIN_ORDER_COLLECTIONS.map(name => countOrdersInWindow(name, dayBeforeStart, yesterdayStart))),
      countPendingAdminOrders(),
      giftsRef.where('status', '==', 'pending').count().get(),
      giftsRef.where('status', '==', 'pending').where('createdAt', '<', admin.firestore.Timestamp.fromDate(new Date(now.getTime() - 24 * 60 * 60 * 1000))).count().get(),
      getCachedFinancialAggregate(todayStart, tomorrowStart),
      usersRef.aggregate({ total: admin.firestore.AggregateField.sum('dashboardVisitCount') }).get(),
      usersRef.where('lastDashboardVisit', '>=', admin.firestore.Timestamp.fromDate(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000))).count().get(),
      usersRef.aggregate({ total: admin.firestore.AggregateField.sum('balance') }).get(),
      Promise.all(dayKeys.map(k => db.collection('dailyCounters').doc(k).get().catch(() => null))),
      getDepositsStatsAllCollections(todayStart, tomorrowStart),
      getDepositsStatsAllCollections(yesterdayStart, todayStart),
      getDepositsStatsAllCollections(dayBeforeStart, yesterdayStart),
    ]);

    const totalUsers = Number(usersCount.data().count || 0);
    const totalBalance = Number(balanceAgg.data().total || 0);
    const counts = orderCounters.counts; const totalOrders = orderCounters.total;
    const visitsByDay = counterDocs.map(d => (d && d.exists ? Number((d.data() || {}).dashboardVisits || 0) : 0));
    const autoGrossSales = finToday.totalSales;
    const autoRefunds = finToday.totalRefunds;

    const data = {
      totalUsers,
      newUsersThisWeek: Number(newUsersThisWeek || 0),
      newUsersLastWeek: Number(newUsersLastWeek || 0),
      newUsers7d: Number(newUsersThisWeek || 0),
      newUsersToday: Number(newUsersToday || 0),
      newUsersYesterday: Number(newUsersYesterday || 0),
      newUsersDayBefore: Number(newUsersDayBefore || 0),
      totalOrders,
      ordersToday: ordersTodayCounts.reduce((sum,n)=>sum+Number(n||0),0),
      ordersYesterday: ordersYesterdayCounts.reduce((sum,n)=>sum+Number(n||0),0),
      ordersDayBefore: ordersDayBeforeCounts.reduce((sum,n)=>sum+Number(n||0),0),
      orderCountsByCollection: counts,
      pendingOrders: Number(pendingOrdersCount || 0),
      totalRevenue: Math.max(0, autoGrossSales - autoRefunds),
      autoOrdersGrossSales: autoGrossSales,
      autoOrdersRefunds: autoRefunds,
      allCollectionsGrossSales: autoGrossSales,
      allCollectionsRefunds: autoRefunds,
      allCollectionsSupplierCost: finToday.totalSupplierCost,
      allCollectionsGrossProfit: finToday.totalProfit,
      allCollectionsNetSales: finToday.netSales,
      totalBalance,
      averageBalance: totalUsers ? Math.round(totalBalance / totalUsers) : 0,
      dashboardVisitsRecorded: Number(visitAgg.data().total || 0),
      activeDashboardUsers7d: Number(activeVisitors7d.data().count || 0),
      dashboardVisitsToday: visitsByDay[0],
      dashboardVisitsYesterday: visitsByDay[1],
      dashboardVisitsDayBefore: visitsByDay[2],
      depositsToday: {
        total: depositsTodayStats.total,
        success: depositsTodayStats.success,
        pending: depositsTodayStats.pending,
        failed: depositsTodayStats.failed,
        totalCreditedXAF: depositsTodayStats.totalCreditedXAF,
        topDepositor: depositsTodayStats.topDepositor,
      },
      depositsYesterday: {
        total: depositsYesterdayStats.total,
        success: depositsYesterdayStats.success,
        pending: depositsYesterdayStats.pending,
        failed: depositsYesterdayStats.failed,
        totalCreditedXAF: depositsYesterdayStats.totalCreditedXAF,
      },
      depositsDayBefore: {
        total: depositsDayBeforeStats.total,
        success: depositsDayBeforeStats.success,
        pending: depositsDayBeforeStats.pending,
        failed: depositsDayBeforeStats.failed,
        totalCreditedXAF: depositsDayBeforeStats.totalCreditedXAF,
      },
      depositsSuccessToday: depositsTodayStats.success,
      depositsPendingToday: depositsTodayStats.pending,
      depositsFailedToday: depositsTodayStats.failed,
      depositsCreditedXAFToday: depositsTodayStats.totalCreditedXAF,
      giftsPending: Number(giftsPending.data().count || 0),
      giftsLate: Number(giftsLate.data().count || 0),
      multipliers: { MTP: MTP_MULTIPLIER, EXO: EXO_MULTIPLIER, AfriqueBoost: AFB_MULTIPLIER },
      generatedAt: now.toISOString(),
      revenueScope: 'Les ventes, coûts et marges couvrent toutes les collections de commandes (autoOrders, commandes EXO, etc.).',
      dailyVisitsNote: 'Les visites par jour sont comptées depuis le déploiement du compteur dailyCounters. Les jours antérieurs restent à 0.',
      weekScope: 'newUsersThisWeek = lundi 00:00 (UTC+1) → maintenant. newUsersLastWeek = lundi précédent → lundi de cette semaine.',
    };
    memCacheSet(adminMemoryCache.overview, data, 30 * 60 * 1000);
    await setSharedAdminCache('overview-v3', data, 30 * 60 * 1000);
    res.json({ success: true, data, cached: false });
  } catch (error) {
    console.error('Erreur /overview:', error);
    return res.status(500).json({ success: false, error: 'Impossible de calculer les statistiques de la vue d’ensemble.' });
  }
});

async function countDepositsInRange(start, end) {
  try {
    const [fapshiCount, nelsiusCount] = await Promise.all([
      db.collection('fapshiTransactions').where('createdAt', '>=', admin.firestore.Timestamp.fromDate(start)).where('createdAt', '<', admin.firestore.Timestamp.fromDate(end)).count().get().catch(() => null),
      db.collection('paymentTransactions').where('createdAt', '>=', admin.firestore.Timestamp.fromDate(start)).where('createdAt', '<', admin.firestore.Timestamp.fromDate(end)).count().get().catch(() => null),
    ]);
    return Number(fapshiCount?.data()?.count || 0) + Number(nelsiusCount?.data()?.count || 0);
  } catch (_) { return 0; }
}

// ✅ FIX #11 : /top-users supporte maintenant dateStart/dateEnd (période personnalisée)
adminRouter.get('/top-users', async (req, res) => {
  try {
    const forceRefresh = String(req.query.refresh || '') === '1';
    const period = String(req.query.period || 'all').toLowerCase();

    if (req.query.dateStart || req.query.dateEnd) {
      const dateStartRaw = req.query.dateStart ? new Date(req.query.dateStart) : null;
      const dateEndRaw = req.query.dateEnd ? new Date(req.query.dateEnd) : null;
      const dateStart = dateStartRaw && !isNaN(dateStartRaw.getTime()) ? dateStartRaw : null;
      const dateEnd = dateEndRaw && !isNaN(dateEndRaw.getTime()) ? dateEndRaw : null;
      if (!dateStart || !dateEnd || dateStart >= dateEnd) {
        return res.status(400).json({ success: false, error: 'La période personnalisée est invalide.' });
      }
      const users = await getTopUsersInRange(dateStart, dateEnd, forceRefresh);
      const customPeriodLabel = `du ${dateStart.toLocaleDateString('fr-FR')} au ${new Date(dateEnd.getTime() - 1).toLocaleDateString('fr-FR')}`;
      const responseUsers = users.map(u => ({ ...u, periodLabel: customPeriodLabel }));
      return res.json({ success: true, period: 'custom', periodLabel: customPeriodLabel, users: responseUsers, champion: responseUsers[0] || null, metricsReady: true, cached: !forceRefresh });
    }

    if (period === 'today' || period === 'week') {
      const now = new Date();
      const local = new Date(now.getTime() + 60 * 60 * 1000);
      const todayStart = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 60 * 60 * 1000);
      let start = todayStart;
      let label = "aujourd'hui";
      if (period === 'week') {
        const weekday = local.getUTCDay();
        const daysFromMonday = weekday === 0 ? 6 : weekday - 1;
        start = new Date(todayStart.getTime() - daysFromMonday * 24 * 60 * 60 * 1000);
        label = 'cette semaine';
      }
      const users = period === 'today'
        ? await getTopUsersToday(forceRefresh)
        : await getTopUsersInRange(start, now, forceRefresh);
      const responseUsers = users.map(u => ({ ...u, periodLabel: label }));
      return res.json({ success: true, period, periodLabel: label, users: responseUsers, champion: responseUsers[0] || null, metricsReady: true, cached: !forceRefresh });
    }

    // Toute la plateforme : les métriques du profil sont fiables uniquement
    // après le recalcul v2, qui applique les mêmes clés et statuts que la fiche.
    const metricsState = await getSharedAdminCache('customerOrderMetricsState');
    const metricsReady = isCustomerMetricsStateReady(metricsState);
    if (!metricsReady) {
      adminMemoryCache.topUsers.data = null; adminMemoryCache.topUsers.expires = 0;
      return res.json({
        success: true, period: 'all', periodLabel: 'depuis votre inscription', users: [], champion: null,
        metricsReady: false, requiresRebuild: true,
        message: 'Recalculez une fois les métriques historiques dans la page Clients pour afficher un classement global authentique.',
      });
    }

    const cached = !forceRefresh ? memCacheGet(adminMemoryCache.topUsers) : null;
    if (cached) return res.json({ success: true, period: 'all', periodLabel: 'depuis votre inscription', users: cached, champion: cached[0] || null, metricsReady: true, cached: true });
    if (!forceRefresh) {
      const shared = await getSharedAdminCache('topUsers');
      if (shared && Array.isArray(shared.payload)) {
        memCacheSet(adminMemoryCache.topUsers, shared.payload, Math.max(1000, shared.expiresAtMs - Date.now()));
        return res.json({ success: true, period: 'all', periodLabel: 'depuis votre inscription', users: shared.payload, champion: shared.payload[0] || null, metricsReady: true, cached: true, cacheScope: 'shared' });
      }
    }

    const allUsers = await getAllUsersSorted(forceRefresh);
    const users = allUsers
      .map(u => formatCustomerFromUser(u, true))
      .map(u => ({
        id: u.id, name: u.name || 'Anonyme', email: u.email || null, phone: u.phone || null,
        balance: Number(u.balance || 0), country: u.country || null, createdAt: u.createdAt || null,
        orderCount: Number(u.totalOrders || 0), totalOrders: Number(u.totalOrders || 0),
        totalSpent: Number(u.totalSpent || 0), totalProfit: Number(u.totalProfit || 0),
      }))
      .filter(u => u.orderCount > 0)
      .sort((a, b) => (b.orderCount - a.orderCount) || (b.totalSpent - a.totalSpent) || (b.totalProfit - a.totalProfit))
      .slice(0, 20)
      .map(u => ({ ...u, periodLabel: 'depuis votre inscription', periodOrderCount: u.orderCount }));

    memCacheSet(adminMemoryCache.topUsers, users, 30 * 60 * 1000);
    await setSharedAdminCache('topUsers', users, 30 * 60 * 1000);
    return res.json({ success: true, period: 'all', periodLabel: 'depuis votre inscription', users, champion: users[0] || null, metricsReady: true, cached: false, reads: allUsers.length, source: 'versioned-customer-order-metrics' });
  } catch (error) {
    console.error('Erreur /top-users:', error);
    res.status(500).json({ success: false, error: 'Impossible de charger le classement des utilisateurs.' });
  }
});

adminRouter.get('/users-count-range', async (req, res) => {
  try {
    const start = parseBusinessDate(req.query.dateStart, false);
    const end = parseBusinessDate(req.query.dateEnd, true);
    if (!start || !end || start >= end) {
      return res.status(400).json({ success: false, error: 'Période d’inscription invalide.' });
    }
    const key = `${start.toISOString()}|${end.toISOString()}`;
    const cacheKey = `users-count-range-v2-${sha256Short(key)}`;
    const local = usersCountRangeCache.get(key);
    if (local && Date.now() < local.expires) return res.json({ success: true, count: local.count, cached: true });
    const shared = await getSharedAdminCache(cacheKey);
    if (shared) {
      usersCountRangeCache.set(key, { count: Number(shared.payload.count || 0), expires: shared.expiresAtMs });
      return res.json({ success: true, count: Number(shared.payload.count || 0), cached: true, cacheScope: 'shared' });
    }
    const count = await countUsersInWindow(start, end);
    usersCountRangeCache.set(key, { count, expires: Date.now() + 60 * 60 * 1000 });
    await setSharedAdminCache(cacheKey, { count }, 60 * 60 * 1000);
    return res.json({ success: true, count, cached: false });
  } catch (error) {
    console.error('Erreur /users-count-range:', error);
    return res.status(500).json({ success: false, error: 'Impossible de compter les inscriptions de cette période.' });
  }
});

adminRouter.get('/users-stats', async (req, res) => {
  try {
    const forceRefresh = String(req.query.refresh || '') === '1';
    const cached = !forceRefresh ? memCacheGet(adminMemoryCache.usersStats) : null;
    if (cached) return res.json({ success: true, ...cached, cached: true });
    if (!forceRefresh) {
      const shared = await getSharedAdminCache('usersStats');
      if (shared) {
        memCacheSet(adminMemoryCache.usersStats, shared.payload, Math.max(1000, shared.expiresAtMs - Date.now()));
        return res.json({ success: true, ...shared.payload, cached: true, cacheScope: 'shared' });
      }
    }

    const sevenDaysAgoDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo = admin.firestore.Timestamp.fromDate(sevenDaysAgoDate);
    const [totalRes, newUsers7d, balanceAgg, dashboardVisitorsRes] = await Promise.all([
      db.collection('users').count().get(),
      countCreatedBetween(db.collection('users'), sevenDaysAgoDate, new Date()),
      db.collection('users').aggregate({ total: admin.firestore.AggregateField.sum('balance') }).get(),
      db.collection('users').where('lastDashboardVisit', '>=', sevenDaysAgo).count().get(),
    ]);

    const totalUsers = totalRes.data().count;
    const totalBalance = balanceAgg.data().total || 0;
    const avgBalance = totalUsers > 0 ? Math.round(totalBalance / totalUsers) : 0;

    const payload = {
      stats: {
        totalUsers,
        newUsers7d: newUsers7d,
        dashboardVisitors7d: dashboardVisitorsRes.data().count || 0,
        totalBalance,
        avgBalance,
      },
    };

    memCacheSet(adminMemoryCache.usersStats, payload, 60 * 60 * 1000);
    await setSharedAdminCache('usersStats', payload, 60 * 60 * 1000);
    res.json({ success: true, ...payload, cached: false, firestoreQueries: 5 });
  } catch (error) {
    console.error('Erreur /users-stats:', error);
    res.status(500).json({ success: false, error: 'Impossible de calculer les statistiques utilisateurs.' });
  }
});

adminRouter.get('/orders-summary', async (req, res) => {
  try {
    const forceRefresh = String(req.query.refresh || '') === '1';
    const cached = !forceRefresh ? memCacheGet(adminMemoryCache.orderSummary) : null;
    if (cached) return res.json({ success: true, data: cached, cached: true });
    if (!forceRefresh) {
      const shared = await getSharedAdminCache('orderSummary');
      if (shared) {
        memCacheSet(adminMemoryCache.orderSummary, shared.payload, Math.max(1000, shared.expiresAtMs - Date.now()));
        return res.json({ success: true, data: shared.payload, cached: true, cacheScope: 'shared' });
      }
    }
    const buckets = {
      pending: ['En attente', 'en attente', 'pending', 'Pending'],
      inProgress: ['En cours', 'en cours', 'In progress', 'in progress', 'Processing', 'processing'],
      completed: ['Terminé', 'Terminée', 'Terminee', 'completed', 'Completed', 'Done', 'done', 'Delivered', 'delivered', 'Succès', 'succès'],
      cancelled: ['Annulé', 'Annulée', 'Annule', 'Canceled', 'Cancelled', 'canceled', 'cancelled'],
      failed: ['Échouée', 'Echouée', 'failed', 'Failed', 'error', 'Erreur'],
    };
    const [counterTotals, ...collectionStatuses] = await Promise.all([
      readOrderCounters(),
      ...ADMIN_ORDER_COLLECTIONS.map(async collectionName => {
        const ref = db.collection(collectionName);
        const values = await Promise.all(Object.entries(buckets).map(async ([key, variants]) => {
          const snap = await ref.where('status', 'in', variants).count().get().catch(() => ({ data: () => ({ count: 0 }) }));
          return [key, snap.data().count || 0];
        }));
        return Object.fromEntries(values);
      }),
    ]);
    const data = { total: counterTotals.total, sources: counterTotals.counts, byCollection: {}, ...Object.fromEntries(Object.keys(buckets).map(k => [k, 0])) };
    ADMIN_ORDER_COLLECTIONS.forEach((name, i) => {
      data.byCollection[name] = { total: counterTotals.counts[name] || 0, ...collectionStatuses[i] };
      for (const key of Object.keys(buckets)) data[key] += Number(collectionStatuses[i][key] || 0);
    });
    data.other = Math.max(0, data.total - Object.keys(buckets).reduce((sum, key) => sum + data[key], 0));
    data.note = 'Total calculé par agrégation sur les six collections de commandes; statuts agrégés par collection. Cache 15 minutes.';
    memCacheSet(adminMemoryCache.orderSummary, data, 15 * 60 * 1000);
    await setSharedAdminCache('orderSummary', data, 15 * 60 * 1000);
    return res.json({ success: true, data, cached: false, collectionsCounted: ADMIN_ORDER_COLLECTIONS.length, statusAggregates: ADMIN_ORDER_COLLECTIONS.length * Object.keys(buckets).length });
  } catch (error) {
    console.error('Erreur /api/admin/orders-summary:', error);
    return res.status(500).json({ success: false, error: 'Impossible de charger les compteurs de commandes.' });
  }
});

// ✅ ORDERS: chargement en mémoire, tri par date réelle, support dateStart/dateEnd, offset pagination
adminRouter.get('/orders', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 3), 50);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const userId = String(req.query.userId || '').trim();
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const providerFilter = String(req.query.provider || '').trim().toLowerCase();
    const dateStartRaw = req.query.dateStart ? new Date(req.query.dateStart) : null;
    const dateEndRaw = req.query.dateEnd ? new Date(req.query.dateEnd) : null;
    const dateStart = dateStartRaw && !isNaN(dateStartRaw.getTime()) ? dateStartRaw : null;
    const dateEnd = dateEndRaw && !isNaN(dateEndRaw.getTime()) ? dateEndRaw : null;
    const forceRefresh = String(req.query.refresh || '') === '1';

    const cacheKey = `orders|${userId}|${statusFilter}|${providerFilter}|${dateStart?.getTime() || 'x'}|${dateEnd?.getTime() || 'x'}`;
    if (!forceRefresh && ordersCache.data && ordersCache.data[cacheKey] && Date.now() < ordersCache.data[cacheKey].expires) {
      const cached = ordersCache.data[cacheKey].orders;
      if (cached.length >= offset + limit) {
        return res.json({ success: true, orders: cached.slice(offset, offset + limit), total: cached.length, offset, limit, hasMore: offset + limit < cached.length, cached: true });
      }
    }
    const sharedPageKey = `orders-page-${sha256Short(`${cacheKey}|${offset}|${limit}`)}`;
    if (!forceRefresh) {
      const sharedPage = await getSharedAdminCache(sharedPageKey);
      if (sharedPage) return res.json({ success: true, ...sharedPage.payload, cached: true, cacheScope: 'shared' });
    }

    const statusAliases = {
      'en attente': ['en attente','pending'], 'en cours': ['en cours','in progress','processing'],
      'terminé': ['terminé','terminée','terminee','completed','done','delivered','succès','succes'],
      'terminée': ['terminé','terminée','terminee','completed','done','delivered','succès','succes'],
      'annulé': ['annulé','annulée','annule','canceled','cancelled'], 'annulée': ['annulé','annulée','annule','canceled','cancelled'],
      'partiel': ['partiel','partial'],
      'échouée': ['échouée','echouee','failed','error','erreur'],
    };
    const providerAliases = { mtp:['mtp','morethanpanel'], exo:['exo'], afriqueboost:['afriqueboost','afb'], smmwiz:['smmwiz'], smmgen:['smmgen'] };

    const collected = [];
    const pageFetchLimit = Math.min(250, Math.max(limit, (offset + limit) * ((providerFilter && providerFilter !== 'all') || (statusFilter && statusFilter !== 'all') ? 3 : 1)));

    for (const collectionName of ADMIN_ORDER_COLLECTIONS) {
      const ref = db.collection(collectionName);
      const dateField = await detectDateField(collectionName);

      try {
        const docsMap = new Map();
        if (userId) {
          // Toutes les variantes d'identifiant reconnues par la fiche client.
          const ownerQueries = await Promise.all(CUSTOMER_ORDER_OWNER_FIELDS.map(field =>
            ref.where(field, '==', userId).limit(pageFetchLimit).get().catch(() => null)
          ));
          ownerQueries.filter(Boolean).forEach(snap => snap.docs.forEach(d => docsMap.set(d.id, d)));
        } else if (dateStart || dateEnd) {
          const dateTypes = await getCollectionDateTypes(collectionName, dateField);
          const modes = buildDateRangeQueries(ref, dateField, dateStart, dateEnd, dateTypes);
          for (const mode of modes) {
            try {
              const snap = await mode.query.orderBy(dateField, 'desc').limit(pageFetchLimit).get();
              snap.docs.forEach(d => docsMap.set(d.id, d));
            } catch (queryError) {
              console.warn(`[Orders] Format date ${mode.type} ignoré pour ${collectionName}:`, queryError.message);
            }
          }
        } else {
          try {
            const snap = await ref.orderBy(dateField, 'desc').limit(pageFetchLimit).get();
            snap.docs.forEach(d => docsMap.set(d.id, d));
          } catch (orderErr) {
            console.warn(`[Orders] orderBy ${dateField} échoué sur ${collectionName}:`, orderErr.message);
          }
        }
        if (!docsMap.size && !userId && !dateStart && !dateEnd && (!statusFilter || statusFilter === 'all') && (!providerFilter || providerFilter === 'all')) {
          try {
            const fallbackSnap = await ref.limit(pageFetchLimit).get();
            fallbackSnap.docs.forEach(d => docsMap.set(d.id, d));
          } catch (plainErr) {
            console.warn(`[Orders] fallback simple limit ${collectionName}:`, plainErr.message);
          }
        }
        // Aucun fallback non borné : les autres collections restent consultables
        // si une requête indexée n'est pas disponible pour cette source.
        const docs = [...docsMap.values()];

        for (const doc of docs) {
          const data = doc.data() || {};
          const dateVal = data[dateField] || data.createdAt || data.date || data.created_at || data.timestamp || data.dateCreated || null;
          const ts = getTimestampMs(dateVal);

          if (dateStart && ts < dateStart.getTime()) continue;
          if (dateEnd && ts >= dateEnd.getTime()) continue;

          if (statusFilter && statusFilter !== 'all') {
            const wanted = (statusAliases[statusFilter] || [statusFilter]).map(s => s.toLowerCase());
            if (!wanted.includes(String(data.status || '').toLowerCase())) continue;
          }

          const o = await normalizeAdminOrder(doc, collectionName);

          if (providerFilter && providerFilter !== 'all') {
            const wanted = providerAliases[providerFilter] || [providerFilter];
            if (!wanted.includes(String(o.provider || '').toLowerCase())) continue;
          }

          collected.push(o);
        }
      } catch (e) {
        console.warn(`[Orders] ${collectionName}:`, e.message);
      }
    }

    collected.sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt));

    // Pour une recherche par date sans filtre additionnel, le total vient des
    // agrégations Firestore de chaque collection, pas du petit lot chargé pour
    // afficher la page. Cela évite d'annoncer 3 ou 10 commandes quand il y en a
    // davantage dans la journée.
    let exactRangeTotal = null;
    if (dateStart && dateEnd && !userId && (!statusFilter || statusFilter === 'all') && (!providerFilter || providerFilter === 'all')) {
      const counts = await Promise.all(ADMIN_ORDER_COLLECTIONS.map(name => countOrdersInWindow(name, dateStart, dateEnd)));
      exactRangeTotal = counts.reduce((sum, n) => sum + Number(n || 0), 0);
    }

    if (!ordersCache.data) ordersCache.data = {};
    ordersCache.data[cacheKey] = { orders: collected, expires: Date.now() + ORDERS_CACHE_TTL_MS };

    const slice = collected.slice(offset, offset + limit);
    const enriched = await enrichAdminOrderUsers(slice);
    const response = {
      success: true, orders: enriched, total: exactRangeTotal === null ? collected.length : exactRangeTotal, offset, limit,
      hasMore: offset + limit < collected.length,
      pageSizePerCollection: pageFetchLimit, collections: ADMIN_ORDER_COLLECTIONS,
      providerFilter: providerFilter || null,
      totalIsLoadedWindow: exactRangeTotal === null,
    };
    if (!ordersCache.data) ordersCache.data = {};
    ordersCache.data[cacheKey] = { orders: collected, expires: Date.now() + ORDERS_CACHE_TTL_MS };
    await setSharedAdminCache(sharedPageKey, response, ORDERS_CACHE_TTL_MS);
    return res.json(response);
  } catch (error) {
    console.error('Erreur /api/admin/orders:', error);
    res.status(500).json({ success: false, error: 'Impossible de charger les commandes.' });
  }
});

const adminOrderUserCache = new Map();
async function enrichAdminOrderUsers(orders) {
  const ids=[...new Set(orders.map(o=>o.userId).filter(Boolean))];
  const now=Date.now(); const missing=ids.filter(id=>{const v=adminOrderUserCache.get(id);return !v||v.expires<now;});
  const snapshots=await Promise.all(missing.map(id=>db.collection('users').doc(id).get()));
  snapshots.forEach(s=>{const u=s.exists?(s.data()||{}):{};adminOrderUserCache.set(s.id,{name:u.displayName||u.username||u.name||u.fullName||null,email:u.email||null,phone:u.phone||u.whatsapp||null,expires:now+5*60*1000});});
  return orders.map(o=>{const u=adminOrderUserCache.get(o.userId)||{};return {...o,userName:u.name||null,userEmail:u.email||null,userPhone:u.phone||null};});
}


async function normalizeAdminOrder(doc, collectionName) {
  const data = (doc && typeof doc.data === 'function' ? doc.data() : {}) || {};
  const ownerId = pickOrderOwnerId(data);
  const provider = String(data.provider || data.providerName || data.fournisseur || data.vendor || data.partner || data.api || KNOWN_PROVIDER_BY_COLLECTION[collectionName] || collectionName || 'unknown').trim() || collectionName || 'unknown';
  const rawStatus = data.status || data.orderStatus || data.state || data.etat || data.paymentStatus || data.deliveryStatus || '';
  const createdAt = data.createdAt || data.created_at || data.date || data.timestamp || data.dateCreated || data.orderDate || data.order_date || null;
  const userEmail = data.customerEmail || data.customer_email || data.email || data.userEmail || null;
  const userName = data.userName || data.customerName || data.name || data.fullName || data.clientName || data.client || (userEmail ? String(userEmail).split('@')[0] : null) || (ownerId ? String(ownerId).split('@')[0] : null) || 'Client';
  const serviceName = data.serviceName || data.service || data.productName || data.itemName || data.title || data.packageName || null;
  const orderId = data.orderId || data.id || doc.id;
  const providerRef = pickOrderProviderReference(data);
  const providerOrder = normalizeAdminOrderStatus(provider, rawStatus);
  const financials = await getOrderFinancials(data, provider, collectionName);

  return {
    ...data,
    id: doc.id,
    collection: collectionName,
    orderId,
    userId: ownerId || data.userId || data.uid || data.customerId || data.customerUid || null,
    userName,
    userEmail,
    userPhone: data.phone || data.customerPhone || data.whatsapp || data.whatsappNumber || data.userPhone || null,
    serviceName,
    provider,
    providerOrderId: providerRef,
    status: providerOrder,
    createdAt,
    amount: financials.amount,
    providerCostXAF: financials.providerCostXAF,
    grossProfitXAF: financials.grossProfitXAF,
    profitMarginPct: financials.profitMarginPct,
    providerCostEstimated: financials.providerCostEstimated,
    profitEstimated: financials.profitEstimated,
    source: data.source || (data.orderedFromStore ? 'storefront' : 'direct'),
    storeId: data.storeId || data.orderedFromStore || null,
    storeName: data.storeName || null,
    storeOwnerId: data.storeOwnerId || null,
    customerEmail: data.customerEmail || null,
    revenueXAF: Number(data.revenueXAF || data.totalPaid || 0),
    profitXAF: Number(data.profitXAF || data.profit || 0),
    configuredMarginPct: Number(data.configuredMarginPct ?? data.storeMargin ?? 0),
    actualMarginPct: Number(data.actualMarginPct ?? data.profitMarginPct ?? 0),
  };
}

function normalizeAdminStatusValue(value) {
  return String(value || '').trim().normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function pickOrderOwnerId(order = {}) {
  return order.userId || order.uid || order.user_id || order.customerId || order.customerUid || order.ownerId || order.ownerUid || order.buyerId || order.buyerUid || order.clientId || order.clientUid || order.creatorId || order.createdBy || null;
}

function pickOrderProviderReference(order = {}) {
  return order.providerOrderId || order.exoOrderId || order.externalOrderId || order.providerId || order.orderId || order.reference || order.transactionId || null;
}

function normalizeAdminOrderStatus(provider, rawStatus) {
  const s = normalizeAdminStatusValue(rawStatus);
  const map = {
    pending: 'En attente',
    processing: 'En cours',
    inprogress: 'En cours',
    'in progress': 'En cours',
    completed: 'Terminé',
    complete: 'Terminé',
    done: 'Terminé',
    delivered: 'Terminé',
    success: 'Terminé',
    successful: 'Terminé',
    succeeded: 'Terminé',
    paid: 'Terminé',
    partial: 'Partiel',
    canceled: 'Annulé',
    cancelled: 'Annulé',
    reject: 'Annulé',
    rejected: 'Annulé',
    failed: 'Échoué',
    failure: 'Échoué',
    error: 'Échoué',
  };
  if (provider === 'SMMGen') return 'SMMGen fermé';
  return map[s] || (rawStatus || 'En attente');
}

function orderRefundAmountFromData(orderData = {}, status = '', remains = 0) {
  const totalCost = Number(orderData.priceXAF || orderData.totalCost || orderData.finalCost || orderData.cost || orderData.amount || 0) || 0;
  if (!totalCost) return 0;
  const qty = Number(orderData.quantity || 1) || 1;
  const friendly = normalizeAdminStatusValue(status);
  if (friendly.includes('partiel') || friendly.includes('partial')) {
    const rem = Number(remains || qty) || qty;
    return Math.max(0, Math.round((rem / qty) * totalCost));
  }
  if (friendly.includes('annul') || friendly.includes('cancel') || friendly.includes('rej') || friendly.includes('failed') || friendly.includes('échou')) {
    return totalCost;
  }
  return 0;
}

async function applyOrderRefund(orderRef, ownerId, provider, transactionLabel, refundAmount, nextStatus, extraUpdates = {}) {
  if (!refundAmount || refundAmount <= 0) {
    await orderRef.update({ ...extraUpdates, status: nextStatus, lastChecked: admin.firestore.FieldValue.serverTimestamp() });
    return false;
  }
  await db.runTransaction(async (t) => {
    const freshOrder = await t.get(orderRef);
    if (!freshOrder.exists) return;
    const freshData = freshOrder.data() || {};
    const alreadyRefunded = Boolean(freshData.refunded || freshData.isRefunded || freshData.refund);
    if (alreadyRefunded) {
      t.update(orderRef, { ...extraUpdates, status: nextStatus, lastChecked: admin.firestore.FieldValue.serverTimestamp() });
      return;
    }
    const userRef = ownerId ? db.collection('users').doc(ownerId) : null;
    let balanceBefore = 0;
    let balanceAfter = refundAmount;
    if (userRef) {
      const userDoc = await t.get(userRef);
      balanceBefore = userDoc.exists ? Number(userDoc.data().balance || 0) : 0;
      balanceAfter = balanceBefore + refundAmount;
      if (userDoc.exists) t.update(userRef, { balance: balanceAfter });
      else t.set(userRef, { balance: balanceAfter }, { merge: true });
    }
    addAdminOperationLog(t, { type: 'order_refund', category: 'remboursement', action: 'Remboursement de commande', userId: ownerId || null, amountXAF: refundAmount, provider, transactionId: transactionLabel, status: 'CONFIRMED', balanceBefore, balanceAfter, source: 'admin-status-check' });
    t.update(orderRef, { ...extraUpdates, status: nextStatus, refunded: true, refundedAmount: refundAmount, lastChecked: admin.firestore.FieldValue.serverTimestamp() });
  });
  return true;
}

async function verifyAdminOrderDocument(orderRef, orderData = {}, collectionName = '') {
  const provider = normalizeProvider(orderData.provider || orderData.fournisseur || orderData.providerName || orderData.supplier || orderData.api || KNOWN_PROVIDER_BY_COLLECTION[collectionName] || null);
  if (provider === 'SMMWiz' || provider === 'SMMGen') {
    throw new Error('Cette commande provient d’un fournisseur historique désactivé. Son ancien statut reste consultable, mais aucune requête fournisseur ne sera envoyée.');
  }
  const providerOrderId = pickOrderProviderReference(orderData);
  if (!providerOrderId && provider !== 'SMMGen') {
    throw new Error('Aucune référence fournisseur trouvée pour cette commande.');
  }
  const ownerId = pickOrderOwnerId(orderData);
  let providerStatus = null;
  let startCount = Number(orderData.providerStartCount || 0) || 0;
  let remains = Number(orderData.providerRemains || 0) || 0;
  let charge = Number(orderData.providerCharge || 0) || 0;
  let mappedStatus = 'En attente';
  let extraUpdates = {};

  if (provider === 'EXO') {
    const result = await callExo({ action: 'status', order: orderData.exoOrderId || providerOrderId });
    if (result.error) throw new Error('Erreur EXO: ' + result.error);
    providerStatus = result.status;
    mappedStatus = normalizeAdminOrderStatus(provider, providerStatus);
    remains = parseInt(result.remains) || 0;
    startCount = parseInt(result.start_count) || 0;
    extraUpdates = { providerStartCount: startCount, providerRemains: remains };
  } else if (provider === 'MTP') {
    const result = await callMTP({ action: 'status', order: providerOrderId });
    if (result.error) throw new Error('Erreur MTP: ' + result.error);
    providerStatus = result.status;
    mappedStatus = normalizeAdminOrderStatus(provider, providerStatus);
    remains = parseInt(result.remains) || 0;
    startCount = parseInt(result.start_count) || 0;
    extraUpdates = { providerStartCount: startCount, providerRemains: remains };
  } else if (provider === 'AfriqueBoost') {
    const result = await callAfriqueBoost({ action: 'status', order: providerOrderId });
    if (result.error) throw new Error('Erreur AfriqueBoost: ' + result.error);
    providerStatus = result.status;
    mappedStatus = normalizeAdminOrderStatus(provider, providerStatus);
    remains = parseInt(result.remains) || 0;
    startCount = parseInt(result.start_count) || 0;
    extraUpdates = { providerStartCount: startCount, providerRemains: remains };
  } else if (provider === 'SMMGen') {
    throw new Error('SMMGen est un ancien fournisseur inactif : aucune vérification disponible.');
  } else {
    const result = await callMTP({ action: 'status', order: providerOrderId });
    if (result.error) throw new Error('Erreur fournisseur: ' + result.error);
    providerStatus = result.status;
    mappedStatus = normalizeAdminOrderStatus(provider, providerStatus);
    remains = parseInt(result.remains) || 0;
    startCount = parseInt(result.start_count) || 0;
    extraUpdates = { providerStartCount: startCount, providerRemains: remains };
  }

  const refundAmount = orderRefundAmountFromData(orderData, mappedStatus, remains);
  const label = orderData.orderId || orderData.reference || orderData.id || providerOrderId || orderRef.id;
  if (refundAmount > 0) {
    await applyOrderRefund(orderRef, ownerId, provider, label, refundAmount, mappedStatus, extraUpdates);
  } else {
    await orderRef.update({ status: mappedStatus, lastChecked: admin.firestore.FieldValue.serverTimestamp(), ...extraUpdates });
  }

  const updated = await orderRef.get();
  return { providerStatus, status: mappedStatus, refunded: refundAmount > 0, refundAmount, order: await normalizeAdminOrder(updated, collectionName) };
}

async function creditSwychrDeposit(transRef, transData, txId, statusLabel = 'CONFIRMED') {
  const userId = transData.userId || transData.uid || transData.customerId || null;
  const amountXAF = Number(transData.amountXAF || transData.creditedAmountXAF || transData.amount || transData.total || 0) || 0;
  if (!userId || amountXAF <= 0) {
    await transRef.update({ status: statusLabel, lastChecked: admin.firestore.FieldValue.serverTimestamp() });
    return false;
  }
  let credited = false;
  let balanceBefore = 0;
  let balanceAfter = 0;
  await db.runTransaction(async (t) => {
    const freshTrans = await t.get(transRef);
    if (!freshTrans.exists) return;
    const freshData = freshTrans.data() || {};
    const alreadyCredited = Boolean(freshData.creditedAt || freshData.creditApplied || freshData.dateConfirmed);
    if (alreadyCredited) return;
    const userRef = db.collection('users').doc(userId);
    const userDoc = await t.get(userRef);
    balanceBefore = userDoc.exists ? Number(userDoc.data().balance || 0) : 0;
    balanceAfter = balanceBefore + amountXAF;
    if (userDoc.exists) t.update(userRef, { balance: balanceAfter });
    else t.set(userRef, { balance: balanceAfter }, { merge: true });
    t.update(transRef, { status: statusLabel, lastChecked: admin.firestore.FieldValue.serverTimestamp(), creditedAmountXAF: amountXAF, creditedAt: admin.firestore.FieldValue.serverTimestamp(), creditApplied: true });
    credited = true;
    if (transData.storeId && transData.email) {
      const storeCustomerRef = db.collection('stores').doc(String(transData.storeId)).collection('customers').doc(String(transData.email));
      const storeCustomerDoc = await t.get(storeCustomerRef);
      const storeBalanceBefore = storeCustomerDoc.exists ? Number(storeCustomerDoc.data().balance || 0) : 0;
      t.set(storeCustomerRef, { balance: storeBalanceBefore + amountXAF }, { merge: true });
    }
  });
  if (credited) {
    await recordDailyDepositCredit(userId, amountXAF, 'Swychr', txId, balanceBefore, balanceAfter);
    await upsertDepositOperationLog({ provider: 'Swychr', transactionId: txId, userId, amountXAF, status: 'CONFIRMED', action: 'Recharge créditée', balanceBefore, balanceAfter, source: 'admin-status-check' });
  }
  return credited;
}

async function verifyAdminDepositDocument(transRef, transData = {}, sourceName = '') {
  const source = String(sourceName || '').toLowerCase();
  const provider = String(transData.provider || transData.providerName || transData.fournisseur || transData.api || (source === 'paymenttransactions' ? 'NelsiusPay' : source === 'fapshitransactions' ? 'Fapshi' : 'Swychr')).trim() || 'Swychr';
  const txId = transData.reference || transData.transactionId || transData.transactionID || transData.transId || transRef.id;

  if (source === 'ashtechpaytransactions' || provider.toLowerCase().includes('ashtech')) {
    const ashtechId = transData.ashtechTransactionId || transData.transactionId || transData.transaction_id;
    if (!ashtechId) return { status: transData.status || 'PENDING', note: 'Aucun identifiant distant disponible : paiement non encore accepté par le réseau.' };
    const statusResp = await callAshtechPay('/v1/transaction/' + encodeURIComponent(ashtechId), 'GET');
    if (!statusResp.ok) throw new Error(statusResp.data?.message || 'Impossible de vérifier la transaction AshTech.');
    const providerData = unwrapAshtechData(statusResp.data);
    const result = await applyAshtechProviderStatus(transRef, transData, providerData);
    return { status: result.status, creditedAmountXAF: result.creditedAmountXAF || transData.creditedAmountXAF || null };
  }

  if (source === 'paymenttransactions' || provider.toLowerCase().includes('nelsius')) {
    const nelsiusStatusResp = await callNelsiusPay(`/payments/${encodeURIComponent(txId)}`, 'GET');
    if (!nelsiusStatusResp.ok) {
      throw new Error(nelsiusStatusResp.status === 404 ? 'Transaction non trouvée chez le fournisseur.' : (nelsiusStatusResp.data?.message || `Erreur de vérification (HTTP ${nelsiusStatusResp.status})`));
    }
    const nelsiusData = nelsiusStatusResp.data?.data || nelsiusStatusResp.data;
    const providerStatus = String(nelsiusData?.status || 'pending').toLowerCase();
    const internalStatus = normalizeNelsiusStatus(providerStatus);
    const providerAmount = Number(nelsiusData?.amount) || transData.providerAmount || 0;
    const providerCurrency = (nelsiusData?.currency || transData.providerCurrency || 'XAF').toUpperCase();
    const transactionCode = nelsiusData?.transaction_code || transData.transactionCode || null;
    await transRef.update({ status: internalStatus, transactionCode, providerAmount, providerCurrency, lastChecked: admin.firestore.FieldValue.serverTimestamp() });
    if (internalStatus === 'CONFIRMED') {
      await creditUserIfNeeded(transRef.id, transData.userId || transData.uid, { ...transData, creditedAmountXAF: Number(transData.creditedAmountXAF || transData.amountXAF || providerAmount || 0) });
    }
    return { status: internalStatus, transactionCode };
  }

  if (source === 'fapshitransactions' || provider.toLowerCase().includes('fapshi')) {
    const fapshiTransId = transData.fapshiTransId || txId;
    const API_USER = process.env.FAPSHI_API_USER;
    const SECRET_KEY = process.env.FAPSHI_SECRET_KEY;
    if (!API_USER || !SECRET_KEY) throw new Error('Configuration Fapshi incomplète.');
    const fapshiRes = await fetch(`https://live.fapshi.com/payment-status/${fapshiTransId}`, { headers: { 'apiuser': API_USER, 'apikey': SECRET_KEY, 'Content-Type': 'application/json' } });
    if (!fapshiRes.ok) throw new Error(`Fapshi API error: ${fapshiRes.status} - ${await fapshiRes.text()}`);
    const fapshiData = await fapshiRes.json();
    const statusUpper = String(fapshiData.status || 'PENDING').toUpperCase();
    if (statusUpper === 'SUCCESSFUL') {
      const amountToCredit = Number(transData.amount || transData.creditedAmountXAF || 0);
      if (amountToCredit > 0) {
        const userRef = db.collection('users').doc(transData.userId || transData.uid);
        let balanceBefore = 0, balanceAfter = amountToCredit;
        await db.runTransaction(async (t) => {
          const userDoc = await t.get(userRef);
          balanceBefore = userDoc.exists ? Number(userDoc.data().balance || 0) : 0;
          balanceAfter = balanceBefore + amountToCredit;
          if (userDoc.exists) t.update(userRef, { balance: balanceAfter }); else t.set(userRef, { balance: balanceAfter }, { merge: true });
          t.update(transRef, { status: 'CONFIRMED', dateConfirmed: admin.firestore.FieldValue.serverTimestamp(), lastChecked: admin.firestore.FieldValue.serverTimestamp() });
        });
        await recordDailyDepositCredit(transData.userId || transData.uid, amountToCredit, 'Fapshi', txId, balanceBefore, balanceAfter);
        await bumpDailyCounter('deposits');
        return { status: 'CONFIRMED' };
      }
      await transRef.update({ status: 'FAILED', lastChecked: admin.firestore.FieldValue.serverTimestamp() });
      return { status: 'FAILED' };
    }
    if (statusUpper === 'PENDING' || statusUpper === 'WAITING' || statusUpper === 'INITIATED') {
      await transRef.update({ status: 'PENDING', lastChecked: admin.firestore.FieldValue.serverTimestamp() });
      return { status: 'PENDING' };
    }
    if (statusUpper === 'FAILED' || statusUpper === 'EXPIRED' || statusUpper === 'CANCELED' || statusUpper === 'REVERSED') {
      await transRef.update({ status: 'FAILED', lastChecked: admin.firestore.FieldValue.serverTimestamp() });
      return { status: 'FAILED' };
    }
    await transRef.update({ status: statusUpper, lastChecked: admin.firestore.FieldValue.serverTimestamp() });
    return { status: statusUpper };
  }

  if (source === 'transactions' || source === 'payments' || source === 'rechargements' || source === 'recharges' || provider.toLowerCase().includes('swychr')) {
    const authRes = await fetch('https://api.accountpe.com/api/payin/admin/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: process.env.ACCOUNTPE_USERNAME, password: process.env.ACCOUNTPE_PASSWORD })
    });
    const authData = await authRes.json();
    if (!authData.token) throw new Error('Échec authentification Swychr : Token introuvable');
    const statusRes = await fetch('https://api.accountpe.com/api/payin/payment_link_status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${authData.token}` },
      body: JSON.stringify({ transaction_id: txId })
    });
    const textResponse = await statusRes.text();
    let statusData;
    try { statusData = JSON.parse(textResponse); } catch { throw new Error('Réponse API Swychr invalide (non JSON)'); }
    const attributes = statusData?.data?.data?.attributes || statusData?.data?.attributes || {};
    const rawStatus = String(attributes.status || 'inconnu').toLowerCase().trim();
    const statusSucces = ['1', 'success', 'completed', 'terminé', 'succès', 'reussi', 'successful', 'paid'];
    const statusEchec = ['-1', '2', 'failed', 'echec', 'annulé', 'cancelled', 'rejected', 'error'];
    let interpretedStatus = 'PENDING';
    if (statusSucces.includes(rawStatus)) interpretedStatus = 'CONFIRMED';
    else if (statusEchec.includes(rawStatus)) interpretedStatus = 'FAILED';
    else interpretedStatus = 'PENDING';
    await transRef.update({ status: interpretedStatus, verifiedBy: 'admin_direct_check', lastChecked: admin.firestore.FieldValue.serverTimestamp() });
    if (interpretedStatus === 'CONFIRMED') {
      await creditSwychrDeposit(transRef, transData, txId, 'CONFIRMED');
    }
    return { status: interpretedStatus };
  }

  throw new Error(`Source de recharge non supportée pour vérification: ${sourceName || 'inconnu'}`);
}

// ✅ STORES: ne force pas la date, tri en mémoire
adminRouter.get('/stores', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 10), 100);
    const country = String(req.query.country || '').trim();
    const snap = await db.collection('stores').limit(100).get();
    let stores = snap.docs.map(doc => {
      const d = doc.data() || {};
      const a = d.analytics || {};
      const ownerId = d.ownerId || d.userId || d.uid || d.createdBy || d.ownerUid || null;
      const revenue = Number(a.totalRevenueXAF || 0);
      const profit = Number(a.totalProfitXAF || 0);
      return {
        id: doc.id,
        name: d.name || d.storeName || d.title || d.businessName || 'Boutique sans nom',
        slug: d.slug || d.username || d.storeSlug || null,
        url: d.url || d.storeUrl || d.publicUrl || d.customDomain || null,
        logo: d.logo || d.logoUrl || d.image || d.photo || null,
        ownerId,
        ownerName: d.ownerName || d.userName || d.displayName || null,
        ownerEmail: d.email || d.ownerEmail || null,
        country: d.country || null,
        status: d.status || (d.active === false ? 'inactive' : 'active'),
        createdAt: d.createdAt || d.dateCreated || d.created_at || d.creationDate || d.date || d.timestamp || null,
        totalVisits: Number(a.totalVisits || d.totalVisits || 0),
        totalOrders: Number(a.totalOrders || d.totalOrders || 0),
        totalCustomers: Number(a.totalCustomers || d.totalCustomers || 0),
        totalRevenueXAF: revenue,
        totalProfitXAF: profit,
        configuredMarginPct: Number(d.margin || 0),
        actualMarginPct: revenue > 0 ? Math.round((profit / revenue) * 10000) / 100 : 0,
        rechargeCount: Number(a.rechargeCount || 0),
        totalRechargesXAF: Number(a.totalRechargesXAF || 0),
      };
    });
    if (country) {
      const aliases = new Set(getCountryAliases(country).map(v => String(v).toLowerCase()));
      stores = stores.filter(s => aliases.has(String(s.country || '').toLowerCase()));
    }
    stores.sort((a, b) => getTimestampMs(b.createdAt) - getTimestampMs(a.createdAt));
    const totalSnap = await db.collection('stores').count().get().catch(() => null);
    const total = Number(totalSnap?.data()?.count || snap.size);
    const visible = stores.slice(0, limit);
    const totals = visible.reduce((acc, s) => {
      acc.visits += s.totalVisits; acc.orders += s.totalOrders; acc.customers += s.totalCustomers;
      acc.revenueXAF += s.totalRevenueXAF; acc.profitXAF += s.totalProfitXAF;
      acc.rechargesXAF += s.totalRechargesXAF; acc.rechargeCount += s.rechargeCount;
      return acc;
    }, { visits: 0, orders: 0, customers: 0, revenueXAF: 0, profitXAF: 0, rechargesXAF: 0, rechargeCount: 0 });
    const top = (key, direction) => [...visible].sort((a,b) => direction * (Number(a[key]||0)-Number(b[key]||0)))[0] || null;
    return res.json({
      success: true, stores: visible, total, pageSize: limit, nextCursor: null,
      summary: {
        ...totals,
        actualMarginPct: totals.revenueXAF > 0 ? Math.round((totals.profitXAF / totals.revenueXAF) * 10000) / 100 : 0,
        topVisited: top('totalVisits', -1),
        topRevenue: top('totalRevenueXAF', -1),
        topProfit: top('totalProfitXAF', -1),
        limitedToFirst100: snap.size >= 100,
      },
      note: 'Les statistiques affichées reposent sur les compteurs agrégés des boutiques. Les totaux récapitulatifs portent sur la liste chargée (100 boutiques maximum).',
    });
  } catch (error) {
    console.error('Erreur /api/admin/stores:', error);
    return res.status(500).json({ success: false, error: 'Impossible de charger les boutiques.' });
  }
});

// ✅ DEPOSITS: support dateStart/dateEnd + tri mémoire// ✅ DEPOSITS: support dateStart/dateEnd + tri mémoire
// ✅ FIX #12 : transactions → providerFallback 'Swychr' + creditKeys priorise amountXAF
adminRouter.get('/operations', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 10), 100);
    const forceRefresh = String(req.query.refresh || '') === '1';
    const cacheKey = `operations-journal-v1-${limit}`;
    if (!forceRefresh) {
      const shared = await getSharedAdminCache(cacheKey);
      if (shared) return res.json({ success: true, operations: shared.payload.operations || [], cached: true, cacheScope: 'shared', note: 'Le journal conserve les crédits confirmés enregistrés depuis son activation.' });
    }
    const snap = await db.collection('adminOperationLogs').orderBy('createdAt', 'desc').limit(limit).get();
    const operations = snap.docs.map(doc => {
      const d = doc.data() || {};
      return {
        id: doc.id, type: d.type || 'operation', category: d.category || 'autre', action: d.action || 'Opération',
        userId: d.userId || null, amountXAF: Number(d.amountXAF || 0), provider: d.provider || null,
        transactionId: d.transactionId || d.reference || null, status: d.status || 'UNKNOWN',
        isStoreRecharge: d.isStoreRecharge === true, storeId: d.storeId || null,
        storeName: d.storeName || null, storeOwnerId: d.storeOwnerId || null,
        customerEmail: d.customerEmail || null,
        balanceBefore: d.balanceBefore == null ? null : Number(d.balanceBefore),
        balanceAfter: d.balanceAfter == null ? null : Number(d.balanceAfter), createdAt: d.createdAt || null,
      };
    });
    const userIds = [...new Set(operations.map(x => x.userId).filter(Boolean))];
    if (userIds.length) {
      // L'index partagé remplace N lectures de profils par quelques lectures de shards
      // réutilisées par la rubrique Clients et les autres instances Vercel.
      const indexedUsers = await getAllUsersSorted(false);
      const users = new Map(indexedUsers.map(u => [u.id, {
        name: u.displayName || u.username || u.name || 'Client',
        email: u.email || null, country: u.country || null,
      }]));
      operations.forEach(op => { const user = users.get(op.userId); if (user) Object.assign(op, { userName: user.name, userEmail: user.email, country: user.country }); });
    }
    await setSharedAdminCache(cacheKey, { operations }, 5 * 60 * 1000);
    return res.json({ success: true, operations, cached: false, note: 'Le journal conserve les crédits confirmés enregistrés depuis son activation.' });
  } catch (error) {
    console.error('Erreur /operations:', error);
    return res.status(500).json({ success: false, error: 'Impossible de charger le journal des opérations.' });
  }
});


adminRouter.post('/orders/:collection/:docId/verify-status', async (req, res) => {
  try {
    const collection = String(req.params.collection || '').trim();
    const docId = String(req.params.docId || '').trim();
    if (!collection || !docId) return res.status(400).json({ success: false, error: 'Commande invalide.' });
    const orderRef = db.collection(collection).doc(docId);
    const orderDoc = await orderRef.get();
    if (!orderDoc.exists) return res.status(404).json({ success: false, error: 'Commande introuvable.' });
    const result = await verifyAdminOrderDocument(orderRef, orderDoc.data() || {}, collection);
    return res.json({ success: true, ...result, message: `Commande ${docId} vérifiée.` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

adminRouter.get('/deposits', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 10), 100);
    const status = String(req.query.status || 'all').toUpperCase();
    const providerFilter = String(req.query.provider || 'all').toLowerCase();
    const dateStartRaw = req.query.dateStart ? new Date(req.query.dateStart) : null;
    const dateEndRaw = req.query.dateEnd ? new Date(req.query.dateEnd) : null;
    const dateStart = dateStartRaw && !isNaN(dateStartRaw.getTime()) ? dateStartRaw : null;
    const dateEnd = dateEndRaw && !isNaN(dateEndRaw.getTime()) ? dateEndRaw : null;
    const forceRefresh = String(req.query.refresh || '') === '1';

    const cacheKey = `deposits:v2:${status}:${providerFilter}:${dateStart?.getTime() || 'x'}:${dateEnd?.getTime() || 'x'}:${limit}`;
    const sharedKey = `deposits-page-${sha256Short(cacheKey)}`;
    if (!forceRefresh && depositsCache.data && depositsCache.data[cacheKey] && Date.now() < depositsCache.data[cacheKey].expires) {
      return res.json({ success: true, ...depositsCache.data[cacheKey].payload, cached: true, cacheScope: 'instance' });
    }
    if (!forceRefresh) {
      const shared = await getSharedAdminCache(sharedKey);
      if (shared) {
        if (!depositsCache.data) depositsCache.data = {};
        depositsCache.data[cacheKey] = { payload: shared.payload, expires: shared.expiresAtMs };
        return res.json({ success: true, ...shared.payload, cached: true, cacheScope: 'shared' });
      }
    }

    const sources = [
      { name: 'paymentTransactions', providerFallback: 'NelsiusPay', amountKeys: ['requestedAmount','amount'], currencyKeys: ['requestedCurrency','currency'], creditKeys: ['creditedAmountXAF','amountXAF'] },
      { name: 'ashtechpayTransactions', providerFallback: 'AshTech Pay', amountKeys: ['requestedAmount','amount'], currencyKeys: ['requestedCurrency','currency'], creditKeys: ['creditedAmountXAF'] },
      { name: 'fapshiTransactions', providerFallback: 'Fapshi', amountKeys: ['amount','requestedAmount'], currencyKeys: ['currency','requestedCurrency'], creditKeys: ['creditedAmountXAF','creditedAmount','amountCreditedXAF','amount'] },
      { name: 'payments', providerFallback: 'Swychr', amountKeys: ['amount','amountXAF','total','montant'], currencyKeys: ['currency','devise'], creditKeys: ['creditedAmountXAF','amountXAF','amountCredited','amount'] },
      { name: 'rechargements', providerFallback: 'Rechargement', amountKeys: ['amount','amountXAF','total','montant','requestedAmount'], currencyKeys: ['currency','devise'], creditKeys: ['creditedAmountXAF','amountXAF','amountCredited','amount'] },
      { name: 'recharges', providerFallback: 'Recharge', amountKeys: ['amount','amountXAF','total','montant','requestedAmount'], currencyKeys: ['currency','devise'], creditKeys: ['creditedAmountXAF','amountXAF','amountCredited','amount'] },
      { name: 'transactions', providerFallback: 'Swychr', amountKeys: ['amount','amountXAF','total','montant','requestedAmount'], currencyKeys: ['currency','devise'], creditKeys: ['amountXAF','creditedAmountXAF','amountCredited','amount'] },
    ];
    const statusVariants = {
      CONFIRMED: ['CONFIRMED','confirmed','SUCCESS','success','SUCCEEDED','succeeded','PAID','paid','SUCCESSFUL','successful','completed','COMPLETED'],
      PENDING: ['PENDING','pending','PROCESSING','processing','INITIATED','initiated','WAITING','waiting','OTP_REQUIRED','otp_required','INITIATING','initiating'],
      FAILED: ['FAILED','failed','FAILURE','failure','CANCELLED','cancelled','REJECTED','rejected','EXPIRED','expired'],
    };

    const results = [];
    for (const source of sources) {
      if (providerFilter !== 'all') {
        const srcName = source.providerFallback.toLowerCase();
        const srcId = source.name.toLowerCase();
        if (!srcName.includes(providerFilter) && !srcId.includes(providerFilter)) continue;
      }
      try {
        const dateField = await detectDateField(source.name).catch(() => 'createdAt');
        const ref = db.collection(source.name);
        const dateTypes = (dateStart || dateEnd) ? await getCollectionDateTypes(source.name, dateField) : [];
        const modes = (dateStart || dateEnd)
          ? buildDateRangeQueries(ref, dateField, dateStart, dateEnd, dateTypes)
          : [{ type: 'all', query: ref }];
        const docsMap = new Map();
        for (const mode of modes) {
          const q = mode.query;
          if (status !== 'ALL' && statusVariants[status]) {
            // Filtre sur le serveur quand l'index existe, avec repli borné si non disponible.
            try {
              const statusQuery = q.where('status', 'in', statusVariants[status]);
              const snap = await statusQuery.orderBy(dateField, 'desc').limit(limit).get();
              snap.docs.forEach(doc => docsMap.set(doc.id, doc));
              continue;
            } catch (_) {}
          }
          const snap = await q.orderBy(dateField, 'desc').limit(limit).get().catch(async () => q.limit(limit).get());
          snap.docs.forEach(doc => docsMap.set(doc.id, doc));
        }

        const items = [...docsMap.values()].map(doc => {
          const d = doc.data() || {};
          const pick = keys => { for (const k of keys) if (d[k] !== undefined && d[k] !== null && d[k] !== '') return d[k]; return null; };
          const rawStatus = String(d.status || d.paymentStatus || d.state || 'UNKNOWN');
          const amount = Number(pick(source.amountKeys) || 0);
          const creditedRaw = pick(source.creditKeys);
          const createdAtRaw = d[dateField] || d.createdAt || d.dateInitiated || d.created_at || d.dateCreated || d.timestamp || d.date || d.paidAt || null;
          const createdAtMs = getTimestampMs(createdAtRaw);
          if (dateStart && createdAtMs < dateStart.getTime()) return null;
          if (dateEnd && createdAtMs >= dateEnd.getTime()) return null;
          if (status !== 'ALL' && statusVariants[status] && !statusVariants[status].some(v => v.toLowerCase() === rawStatus.toLowerCase())) return null;
          return {
            id: doc.id, source: source.name,
            reference: d.reference || d.transId || d.fapshiTransId || d.transactionId || d.transaction_id || doc.id,
            userId: d.userId || d.uid || d.user_id || null,
            userName: d.userName || d.displayName || d.name || d.customer_name || d.username || null,
            userEmail: d.email || d.userEmail || d.customer_email || null,
            isStoreRecharge: d.isStoreRecharge === true || !!d.storeId,
            storeId: d.storeId || null,
            storeName: d.storeName || null,
            storeOwnerId: d.storeOwnerId || (d.isStoreRecharge ? d.userId : null),
            customerEmail: d.customerEmail || (d.isStoreRecharge ? d.email : null),
            provider: d.provider || d.paymentProvider || source.providerFallback,
            status: rawStatus, requestedAmount: amount,
            requestedCurrency: pick(source.currencyKeys) || 'XAF',
            creditedAmountXAF: creditedRaw === null ? null : Number(creditedRaw),
            createdAt: createdAtRaw,
            completedAt: d.completedAt || d.dateConfirmed || d.creditedAt || d.updatedAt || d.paidAt || null,
            failureReason: d.failureReason || d.error || d.message || null,
            _createdMs: createdAtMs,
          };
        }).filter(Boolean);
        results.push({ source: source.name, items });
      } catch (err) {
        console.warn(`Deposits ${source.name}:`, err.message);
        results.push({ source: source.name, items: [] });
      }
    }

    let transactions = results.flatMap(r => r.items);
    transactions.sort((a, b) => b._createdMs - a._createdMs);
    const totalCandidates = transactions.length;
    transactions = transactions.slice(0, limit);
    const userIds = [...new Set(transactions.filter(t => t.userId && (!t.userName || !t.userEmail)).map(t => t.userId))];
    if (userIds.length) {
      const userSnaps = await Promise.all(userIds.map(id => db.collection('users').doc(id).get()));
      const users = new Map(userSnaps.filter(s => s.exists).map(s => {
        const u = s.data() || {}; return [s.id, { name: u.displayName || u.username || u.name || null, email: u.email || null }];
      }));
      for (const t of transactions) { const u = users.get(t.userId); if (u) { t.userName = t.userName || u.name; t.userEmail = t.userEmail || u.email; } }
    }
    transactions.forEach(t => { delete t._createdMs; });
    const response = { transactions, total: totalCandidates, pageSize: limit, sources: results.map(s => s.source), providerFilter, note: 'Lecture bornée : au plus une page par collection, puis fusion et tri global.' };
    if (!depositsCache.data) depositsCache.data = {};
    depositsCache.data[cacheKey] = { payload: response, expires: Date.now() + DEPOSITS_CACHE_TTL_MS };
    await setSharedAdminCache(sharedKey, response, DEPOSITS_CACHE_TTL_MS);
    return res.json({ success: true, ...response, cached: false });
  } catch (error) {
    console.error('Erreur /api/admin/deposits:', error);
    return res.status(500).json({ success: false, error: 'Impossible de charger les recharges.' });
  }
});

adminRouter.get('/customers', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 10), 100);
    const search = String(req.query.q || '').trim();
    const country = String(req.query.country || '').trim();
    const segment = String(req.query.segment || 'all').trim();
    const sort = String(req.query.sort || 'recent').trim();
    const dateStartRaw = req.query.dateStart ? new Date(req.query.dateStart) : null;
    const dateEndRaw = req.query.dateEnd ? new Date(req.query.dateEnd) : null;
    const dateStart = dateStartRaw && !isNaN(dateStartRaw.getTime()) ? dateStartRaw : null;
    const dateEnd = dateEndRaw && !isNaN(dateEndRaw.getTime()) ? dateEndRaw : null;
    const forceRefresh = String(req.query.refresh || '') === '1';
    const cursorIdx = req.query.cursor ? Math.max(0, parseInt(req.query.cursor, 10) || 0) : 0;

    const metricsState = await getSharedAdminCache('customerOrderMetricsState');
    const metricsReady = isCustomerMetricsStateReady(metricsState);

    const allUsers = await getAllUsersSorted(forceRefresh);

    let filtered = allUsers;

    if (dateStart) filtered = filtered.filter(u => u._createdAtMs >= dateStart.getTime());
    if (dateEnd) filtered = filtered.filter(u => u._createdAtMs < dateEnd.getTime());

    if (search) {
      let matched;
      if (search.includes('@')) {
        matched = filtered.filter(u => String(u.email || '').toLowerCase() === search.toLowerCase());
      } else {
        const q = search.toLowerCase();
        matched = filtered.filter(u =>
          String(u.id).toLowerCase() === q ||
          String(u.displayName || u.username || u.name || '').toLowerCase().includes(q) ||
          String(u.email || '').toLowerCase().includes(q)
        );
      }
      const customers = matched.slice(0, limit).map(u => formatCustomerFromUser(u, metricsReady));
      return res.json({ success: true, customers, total: matched.length, page: 1, totalPages: 1, pageSize: limit, nextCursor: null, metricsReady, metricsAsOf: metricsState?.payload?.completedAt || null });
    }

    if (country) {
      const aliases = new Set(getCountryAliases(country).map(v => String(v).toLowerCase()));
      filtered = filtered.filter(u => aliases.has(String(u.country || '').trim().toLowerCase()));
    }

    const orderMetric = u => Number(metricsReady ? (u.adminOrderCount ?? u.totalOrders ?? 0) : (u.totalOrders ?? u.adminOrderCount ?? 0));
    const spendMetric = u => Number(metricsReady ? (u.adminTotalSpent ?? u.totalSpent ?? 0) : (u.totalSpent ?? u.adminTotalSpent ?? 0));
    const profitMetric = u => Number(metricsReady ? (u.adminTotalProfit ?? u.totalProfit ?? 0) : (u.totalProfit ?? u.adminTotalProfit ?? 0));
    const nowMs = Date.now();
    const lastOrderMs = u => Number(u.adminLastOrderAtMs || getTimestampMs(u.adminLastOrderAt) || 0);
    const daysSinceOrder = u => lastOrderMs(u) > 0 ? Math.floor((nowMs - lastOrderMs(u)) / 86400000) : null;
    const signupAgeDays = u => Math.floor((nowMs - Number(u._createdAtMs || 0)) / 86400000);
    const orderedUsers = filtered.filter(u => orderMetric(u) > 0 && spendMetric(u) > 0);
    const vipThreshold = orderedUsers.length ? [...orderedUsers].sort((a,b) => spendMetric(b)-spendMetric(a))[Math.max(0, Math.ceil(orderedUsers.length * 0.10)-1)] : null;
    const vipMinimumSpend = vipThreshold ? spendMetric(vipThreshold) : Number.MAX_SAFE_INTEGER;

    if (segment === 'ordered') filtered = filtered.filter(u => orderMetric(u) > 0);
    else if (segment === 'neverOrdered') filtered = filtered.filter(u => orderMetric(u) === 0);
    else if (segment === 'vip') filtered = filtered.filter(u => orderMetric(u) > 0 && spendMetric(u) >= vipMinimumSpend);
    else if (segment === 'loyal') filtered = filtered.filter(u => orderMetric(u) >= 5 && daysSinceOrder(u) !== null && daysSinceOrder(u) <= 30);
    else if (segment === 'new') filtered = filtered.filter(u => u._createdAtMs > 0 && signupAgeDays(u) <= 30);
    else if (segment === 'atRisk') filtered = filtered.filter(u => orderMetric(u) > 0 && daysSinceOrder(u) !== null && daysSinceOrder(u) >= 7 && daysSinceOrder(u) <= 9);
    else if (segment === 'inactive10') filtered = filtered.filter(u => orderMetric(u) > 0 && daysSinceOrder(u) !== null && daysSinceOrder(u) >= 10 && daysSinceOrder(u) <= 20);
    else if (segment === 'inactive21') filtered = filtered.filter(u => orderMetric(u) > 0 && daysSinceOrder(u) !== null && daysSinceOrder(u) >= 21 && daysSinceOrder(u) <= 29);
    else if (segment === 'inactive30') filtered = filtered.filter(u => orderMetric(u) > 0 && daysSinceOrder(u) !== null && daysSinceOrder(u) >= 30 && daysSinceOrder(u) <= 89);
    else if (segment === 'inactive90') filtered = filtered.filter(u => orderMetric(u) > 0 && daysSinceOrder(u) !== null && daysSinceOrder(u) >= 90 && daysSinceOrder(u) <= 149);
    else if (segment === 'inactive150') filtered = filtered.filter(u => orderMetric(u) > 0 && daysSinceOrder(u) !== null && daysSinceOrder(u) >= 150);

    // Le segment de classement doit primer sur le tri récent par défaut.
    if (sort === 'orders' || segment === 'highOrders' || segment === 'loyal') filtered.sort((a, b) => orderMetric(b) - orderMetric(a));
    else if (sort === 'spent' || segment === 'highSpent' || segment === 'vip') filtered.sort((a, b) => spendMetric(b) - spendMetric(a));
    else if (sort === 'profit' || segment === 'highProfit') filtered.sort((a, b) => profitMetric(b) - profitMetric(a));
    else if (sort === 'balance' || segment === 'highBalance') filtered.sort((a, b) => Number(b.balance || 0) - Number(a.balance || 0));
    else if (['atRisk','inactive10','inactive21','inactive30','inactive90','inactive150'].includes(segment)) filtered.sort((a, b) => lastOrderMs(a) - lastOrderMs(b));
    else if (segment === 'new') filtered.sort((a, b) => b._createdAtMs - a._createdAtMs);
    else filtered.sort((a, b) => b._createdAtMs - a._createdAtMs);

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const startIdx = cursorIdx;
    const paginatedUsers = filtered.slice(startIdx, startIdx + limit);
    const nextCursor = (startIdx + limit) < total ? String(startIdx + limit) : null;
    const customers = paginatedUsers.map(u => formatCustomerFromUser(u, metricsReady));

    return res.json({
      success: true,
      customers,
      nextCursor,
      pageSize: limit,
      total,
      totalPages,
      metricsReady,
      metricsAsOf: metricsState?.payload?.completedAt || null,
      note: metricsReady ? 'Statistiques de commandes recalculées depuis les six collections.' : 'Cliquez sur « Recalculer » pour corriger les anciens comptes.'
    });
  } catch (error) {
    console.error('Erreur /api/admin/customers:', error);
    return res.status(500).json({ success: false, error: 'Impossible de charger les utilisateurs.' });
  }
});

function formatCustomerFromUser(u, metricsReady) {
  // Après recalcul, les compteurs admin ont été reconstruits à partir des commandes
  // de toutes les collections ; avant cela, on conserve les compteurs du profil.
  const orderCount = Number(metricsReady ? (u.adminOrderCount ?? u.totalOrders ?? 0) : (u.totalOrders ?? u.adminOrderCount ?? 0));
  const spent = Number(metricsReady ? (u.adminTotalSpent ?? u.totalSpent ?? 0) : (u.totalSpent ?? u.adminTotalSpent ?? 0));
  const profit = Number(metricsReady ? (u.adminTotalProfit ?? u.totalProfit ?? 0) : (u.totalProfit ?? u.adminTotalProfit ?? 0));
  return {
    id: u.id,
    name: u.displayName || u.username || u.name || 'Utilisateur',
    email: u.email || null,
    photoURL: u.photoURL || u.avatarUrl || null,
    phone: u.phone || u.whatsapp || null,
    country: u.country || null,
    balance: Number(u.balance || 0),
    totalOrders: orderCount,
    totalSpent: spent,
    totalProfit: profit,
    lastOrderAt: u.adminLastOrderAt || null,
    lastOrderAtMs: Number(u.adminLastOrderAtMs || 0),
    createdAt: u.createdAt || u.created_at || null,
    lastSignIn: u.lastSignIn || u.lastLoginAt || null,
    lastActivityAt: u.lastActivityAt || u.lastSeenAt || u.lastDashboardVisit || u.lastSignIn || u.lastLoginAt || null,
    lastOrderAt: u.adminLastOrderAt || null,
    lastOrderAtMs: Number(u.adminLastOrderAtMs || 0),
    resellerLevel: u.resellerLevel || null,
    hasOrdered: orderCount > 0,
    metricsReady,
  };
}

adminRouter.post('/customers/rebuild-order-metrics', async (req, res) => {
  let rebuildLockRef = null;
  let rebuildDayKey = localDateKey(new Date());
  try {
    if (req.body?.confirm !== true) return res.status(400).json({ success: false, error: 'Confirmation explicite requise.' });

    // La reconstruction complète peut parcourir tout l'historique. Une
    // transaction Firestore interdit une seconde tentative le même jour,
    // même si une autre instance Vercel reçoit la requête.
    rebuildLockRef = db.collection('adminDashboardSettings').doc('customerOrderMetricsRebuildLock');
    let alreadyAttemptedToday = false;
    await db.runTransaction(async tx => {
      const lockSnap = await tx.get(rebuildLockRef);
      const lockData = lockSnap.exists ? (lockSnap.data() || {}) : {};
      if (lockData.dayKey === rebuildDayKey) {
        alreadyAttemptedToday = true;
        return;
      }
      tx.set(rebuildLockRef, {
        dayKey: rebuildDayKey,
        status: 'running',
        startedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    });
    if (alreadyAttemptedToday) {
      return res.status(429).json({
        success: false,
        code: 'DAILY_REBUILD_LIMIT',
        error: 'Le recalcul historique a déjà été lancé aujourd’hui. Pour protéger le quota Firestore, une seule tentative est autorisée par jour. Réessayez demain.',
      });
    }
    // Empêche de présenter un ancien classement comme exact pendant un recalcul.
    await setSharedAdminCache('customerOrderMetricsState', {
      version: 1, rebuilding: true, startedAt: new Date().toISOString(),
    }, 60 * 60 * 1000);
    adminMemoryCache.topUsers.data = null; adminMemoryCache.topUsers.expires = 0;
    const metricMap = new Map();
    let ordersRead = 0, unattributedOrders = 0, unattributedAmounts = 0, excludedOrders = 0;

    // Une lecture séquentielle paginée par collection. Chaque document est lu
    // une seule fois, puis attribué à toutes les identités utilisateur qu'il
    // porte, exactement comme la fiche client qui recherche les cinq champs.
    for (const collectionName of ADMIN_ORDER_COLLECTIONS) {
      let last = null;
      while (true) {
        let q = db.collection(collectionName).orderBy(admin.firestore.FieldPath.documentId()).limit(500);
        if (last) q = q.startAfter(last);
        const page = await q.get();
        if (page.empty) break;
        for (const doc of page.docs) {
          ordersRead++;
          const order = doc.data() || {};
          const ownerIds = getCustomerOrderOwnerIds(order);
          const contribution = await getCustomerOrderContribution(order, collectionName);
          if (!ownerIds.length) {
            if (contribution.included) unattributedOrders++;
            continue;
          }
          if (!contribution.included) {
            excludedOrders++;
            continue;
          }
          if (contribution.amount === null) unattributedAmounts++;
          ownerIds.forEach(uid => {
            const current = metricMap.get(uid) || { count: 0, spent: 0, profit: 0, lastOrderAtMs: 0 };
            current.count++;
            const orderTimeMs = getTimestampMs(order.createdAt || order.date || order.created_at || order.dateCreated || order.timestamp);
            if (orderTimeMs > current.lastOrderAtMs) current.lastOrderAtMs = orderTimeMs;
            if (contribution.amount !== null) current.spent += Number(contribution.amount || 0);
            if (contribution.profit !== null) current.profit += contribution.profit;
            metricMap.set(uid, current);
          });
        }
        last = page.docs[page.docs.length - 1];
        if (page.size < 500) break;
      }
    }

    let usersRead = 0, changed = 0, userLast = null;
    const rebuiltUsersCache = [];
    while (true) {
      let q = db.collection('users').orderBy(admin.firestore.FieldPath.documentId()).limit(500);
      if (userLast) q = q.startAfter(userLast);
      const page = await q.get();
      if (page.empty) break;
      usersRead += page.size;
      let batch = db.batch(), writes = 0;
      for (const doc of page.docs) {
        const expected = metricMap.get(doc.id) || { count: 0, spent: 0, profit: 0, lastOrderAtMs: 0 };
        const u = doc.data() || {};
        const oldCount = Number(u.adminOrderCount);
        const oldSpent = Number(u.adminTotalSpent);
        const oldProfit = Number(u.adminTotalProfit);
        const oldVersion = Number(u.adminOrderMetricsVersion || 0);
        const rebuiltUser = {
          ...u,
          id: doc.id,
          adminOrderCount: expected.count,
          adminTotalSpent: Math.round(expected.spent),
          adminTotalProfit: Math.round(expected.profit),
          adminLastOrderAtMs: Number(expected.lastOrderAtMs || 0),
          adminLastOrderAt: expected.lastOrderAtMs ? admin.firestore.Timestamp.fromMillis(expected.lastOrderAtMs) : null,
          adminOrderMetricsVersion: CUSTOMER_ORDER_METRICS_VERSION,
          _createdAtMs: getTimestampMs(u.createdAt || u.created_at || u.dateCreated || u.timestamp),
        };
        rebuiltUsersCache.push(rebuiltUser);
        const changedNow = oldCount !== expected.count || oldVersion !== CUSTOMER_ORDER_METRICS_VERSION
          || !Number.isFinite(oldSpent) || Math.round(oldSpent) !== Math.round(expected.spent)
          || !Number.isFinite(oldProfit) || Math.round(oldProfit) !== Math.round(expected.profit)
          || Number(u.adminLastOrderAtMs || 0) !== Number(expected.lastOrderAtMs || 0);
        if (changedNow) {
          batch.set(doc.ref, {
            adminOrderCount: expected.count,
            adminTotalSpent: Math.round(expected.spent),
            adminTotalProfit: Math.round(expected.profit),
            adminLastOrderAtMs: Number(expected.lastOrderAtMs || 0),
            adminLastOrderAt: expected.lastOrderAtMs ? admin.firestore.Timestamp.fromMillis(expected.lastOrderAtMs) : null,
            adminOrderMetricsVersion: CUSTOMER_ORDER_METRICS_VERSION,
            adminOrderMetricsUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
          }, { merge: true });
          writes++; changed++;
        }
        if (writes >= 400) { await batch.commit(); batch = db.batch(); writes = 0; }
      }
      if (writes) await batch.commit();
      userLast = page.docs[page.docs.length - 1];
      if (page.size < 500) break;
    }

    const completedAt = new Date().toISOString();
    await setSharedAdminCache('customerOrderMetricsState', {
      version: CUSTOMER_ORDER_METRICS_VERSION, completedAt, ordersRead, usersRead, changed,
      unattributedOrders, unattributedAmounts, excludedOrders,
      rule: 'Commandes payées en attente, en cours et terminées incluses dans le volume, les dépenses et la marge ; annulations/rejets exclus. Les coûts manquants sont estimés avec le multiplicateur fournisseur connu.',
    }, 60 * 60 * 24 * 365 * 1000);

    await rebuildLockRef.set({
      dayKey: rebuildDayKey, status: 'completed', completedAt,
      ordersRead, usersRead, changed,
    }, { merge: true });

    await Promise.all(['overview','topUsers','usersStats'].map(key => setSharedAdminCache(key, null, 1000)));
    rebuiltUsersCache.sort((a, b) => b._createdAtMs - a._createdAtMs);
    allUsersCache.data = rebuiltUsersCache;
    allUsersCache.expires = Date.now() + ALL_USERS_CACHE_TTL_MS;
    allUsersCache.lastRefresh = Date.now();
    const rebuiltShardKeys = [];
    for (let i = 0; i < rebuiltUsersCache.length; i += CUSTOMER_INDEX_SHARD_SIZE) {
      const key = `customer-index-v${CUSTOMER_INDEX_VERSION}-part-${String(i / CUSTOMER_INDEX_SHARD_SIZE).padStart(3, '0')}`;
      rebuiltShardKeys.push(key);
      await setSharedAdminCache(key, rebuiltUsersCache.slice(i, i + CUSTOMER_INDEX_SHARD_SIZE).map(u => ({
        id: u.id, displayName: u.displayName || null, username: u.username || null, name: u.name || null,
        email: u.email || null, phone: u.phone || null, whatsapp: u.whatsapp || null,
        country: u.country || u.countryCode || u.country_code || null, balance: Number(u.balance || 0),
        totalOrders: Number(u.totalOrders || 0), totalSpent: Number(u.totalSpent || 0), totalProfit: Number(u.totalProfit || 0),
        adminOrderCount: Number(u.adminOrderCount || 0), adminTotalSpent: Number(u.adminTotalSpent || 0),
        adminTotalProfit: Number(u.adminTotalProfit || 0), adminOrderMetricsVersion: Number(u.adminOrderMetricsVersion || 0),
        adminLastOrderAt: u.adminLastOrderAt || null, adminLastOrderAtMs: Number(u.adminLastOrderAtMs || 0),
        createdAt: u.createdAt || null, created_at: u.created_at || null, dateCreated: u.dateCreated || null, timestamp: u.timestamp || null,
        lastSignIn: u.lastSignIn || null, lastLoginAt: u.lastLoginAt || null, lastActivityAt: u.lastActivityAt || null,
        lastSeenAt: u.lastSeenAt || null, lastDashboardVisit: u.lastDashboardVisit || null,
        resellerLevel: u.resellerLevel || null,
        _createdAtMs: getTimestampMs(u.createdAt || u.created_at || u.dateCreated || u.timestamp),
      })), CUSTOMER_INDEX_TTL_MS);
    }
    await setSharedAdminCache('customer-index-v3-meta', {
      version: CUSTOMER_INDEX_VERSION, count: rebuiltUsersCache.length, shards: rebuiltShardKeys,
      generatedAt: new Date().toISOString(),
    }, CUSTOMER_INDEX_TTL_MS);
    for (const key of ['overview', 'topUsers', 'usersStats']) {
      if (adminMemoryCache[key]) { adminMemoryCache[key].data = null; adminMemoryCache[key].expires = 0; }
    }
    topUsersTodayCache.data = null; topUsersTodayCache.expires = 0;
    topUsersCustomRangeCache.clear();

    return res.json({
      success: true, metricsReady: true, version: CUSTOMER_ORDER_METRICS_VERSION, completedAt,
      ordersRead, usersRead, changed, unattributedOrders, unattributedAmounts, excludedOrders,
      message: `Historique recalculé à partir de ${ordersRead.toLocaleString('fr-FR')} commandes.`,
    });
  } catch (error) {
    console.error('Erreur rebuild adminOrderMetrics:', error);
    if (rebuildLockRef) {
      try {
        await rebuildLockRef.set({ dayKey: rebuildDayKey, status: 'failed', failedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      } catch (_) {}
    }
    return res.status(500).json({ success: false, error: 'Le recalcul historique a échoué. Pour protéger le quota, une nouvelle tentative ne sera possible que demain.' });
  }
});

adminRouter.post('/customers/:id/email', async (req, res) => {
  try {
    if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
      return res.status(503).json({ success: false, error: 'RESEND_API_KEY et RESEND_FROM_EMAIL doivent être configurés.' });
    }
    const userId = String(req.params.id || '').trim();
    const userSnap = await db.collection('users').doc(userId).get();
    if (!userSnap.exists) return res.status(404).json({ success: false, error: 'Utilisateur introuvable.' });
    const user = userSnap.data() || {};
    const email = String(user.email || '').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Cet utilisateur ne possède pas d’adresse email valide.' });
    }
    const subject = String(req.body?.subject || '').trim().slice(0, 180);
    const message = String(req.body?.message || '').trim().slice(0, 12000);
    if (!subject || !message) return res.status(400).json({ success: false, error: 'Objet et message obligatoires.' });

    const result = await sendAdminUserMessage({
      to: email,
      subject,
      bodyText: message,
      ctaLabel: 'Accéder à mon tableau de bord',
      ctaUrl: SBH_DASHBOARD,
    });

    if (!result.success) {
      return res.status(502).json({ success: false, error: result.error || 'Le fournisseur email a refusé l’envoi.' });
    }

    return res.json({
      success: true,
      status: 'accepted',
      providerId: result.id || null,
      recipient: email.replace(/^(.).+(@.*)$/, '$1***$2'),
    });
  } catch (error) {
    console.error('Erreur /api/admin/customers/:id/email:', error);
    return res.status(500).json({ success: false, error: 'Impossible d’envoyer cet email.' });
  }
});


adminRouter.post('/deposits/:source/:docId/verify-status', async (req, res) => {
  try {
    const source = String(req.params.source || '').trim();
    const docId = String(req.params.docId || '').trim();
    if (!source || !docId) return res.status(400).json({ success: false, error: 'Recharge invalide.' });
    const transRef = db.collection(source).doc(docId);
    const transDoc = await transRef.get();
    if (!transDoc.exists) return res.status(404).json({ success: false, error: 'Transaction introuvable.' });
    const result = await verifyAdminDepositDocument(transRef, transDoc.data() || {}, source);
    return res.json({ success: true, ...result, transaction: { id: transDoc.id, ...transDoc.data() }, message: `Recharge ${docId} vérifiée.` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

adminRouter.get('/customers/:id', async (req, res) => {
  try {
    const userId = String(req.params.id || '').trim();
    if (!userId) return res.status(400).json({ success: false, error: 'Identifiant utilisateur requis.' });
    const userDoc = await db.collection('users').doc(userId).get();
    if (!userDoc.exists) return res.status(404).json({ success: false, error: 'Utilisateur introuvable.' });
    const u = userDoc.data() || {};

    const collectionRows = await fetchCustomerOrderDocuments(userId);
    const all = [];
    const countsByCollection = {};
    const excludedOrdersByCollection = {};
    let derivedSpendPriceXAF = 0, exactOrderCount = 0, unattributedAmountCount = 0;
    let totalGrossProfitXAF = 0, profitEligibleOrders = 0, profitUnavailableOrders = 0, excludedOrderCount = 0;
    let lastOrderAt = null;

    for (const row of collectionRows) {
      let includedCount = 0, excludedCount = 0;
      for (const doc of row.docs) {
        const order = doc.data() || {};
        const contribution = await getCustomerOrderContribution(order, row.collectionName);
        const financials = contribution.financials || await getOrderFinancials(
          order,
          order.provider || order.fournisseur || order.providerName || order.supplier || (row.collectionName === 'commandes' ? 'EXO' : null),
          row.collectionName
        );
        const createdAt = order.createdAt || order.date || order.created_at || order.dateCreated || order.timestamp || null;
        const included = contribution.included;
        if (included) {
          includedCount++;
          exactOrderCount++;
          if (contribution.amount === null) unattributedAmountCount++;
          else derivedSpendPriceXAF += Number(contribution.amount || 0);
          if (contribution.profitEligible) {
            if (contribution.profit !== null) {
              totalGrossProfitXAF += contribution.profit;
              profitEligibleOrders++;
            } else {
              profitUnavailableOrders++;
            }
          }
          if (!lastOrderAt || getTimestampMs(createdAt) > getTimestampMs(lastOrderAt)) lastOrderAt = createdAt;
        } else {
          excludedCount++;
          excludedOrderCount++;
        }
        all.push({
          id: doc.id,
          source: row.collectionName,
          ...order,
          normalizedAmount: financials.amount,
          normalizedProvider: financials.provider,
          normalizedProviderCost: financials.providerCostXAF,
          normalizedProfit: contribution.profit,
          normalizedMarginPct: contribution.profit !== null && financials.amount > 0
            ? Math.round((contribution.profit / financials.amount) * 10000) / 100 : null,
          providerCostEstimated: financials.providerCostEstimated,
          profitEstimated: financials.profitEstimated,
          includedInCustomerMetrics: included,
        });
      }
      countsByCollection[row.collectionName] = includedCount;
      excludedOrdersByCollection[row.collectionName] = excludedCount;
    }

    all.sort((a, b) => getTimestampMs(b.createdAt || b.date || b.created_at || b.dateCreated || b.timestamp) - getTimestampMs(a.createdAt || a.date || a.created_at || a.dateCreated || a.timestamp));
    const orders = all.slice(0, 50).map(o => ({
      id: o.id, source: o.source, orderId: o.orderId || o.reference || o.order_id || o.id,
      serviceName: o.serviceName || o.service_name || o.name || 'Service',
      quantity: Number(o.quantity || o.qty || o.count || 0),
      provider: o.normalizedProvider || null,
      status: o.status || o.orderStatus || o.state || 'Inconnu',
      amount: o.normalizedAmount,
      providerCostXAF: o.normalizedProviderCost,
      grossProfitXAF: o.includedInCustomerMetrics ? o.normalizedProfit : null,
      profitMarginPct: o.includedInCustomerMetrics ? o.normalizedMarginPct : null,
      providerCostEstimated: o.providerCostEstimated,
      profitEstimated: o.profitEstimated,
      includedInCustomerMetrics: o.includedInCustomerMetrics,
      createdAt: o.createdAt || o.date || o.dateCreated || o.created_at || o.timestamp || null,
    }));

    const lastActivityAt = u.lastActivityAt || u.lastSeenAt || u.lastDashboardVisit || u.lastSignIn || u.lastLoginAt || null;
    const signupAt = u.createdAt || u.created_at || u.dateCreated || u.timestamp || null;
    const customer = {
      id: userDoc.id,
      name: u.displayName || u.username || u.name || 'Utilisateur',
      email: u.email || null,
      photoURL: u.photoURL || u.avatarUrl || null,
      phone: u.phone || u.whatsapp || null,
      country: u.country || null,
      balance: Number(u.balance || 0),
      totalOrders: exactOrderCount,
      totalSpent: Math.round(derivedSpendPriceXAF),
      totalGrossProfitXAF: Math.round(totalGrossProfitXAF),
      profitEligibleOrders,
      profitUnavailableOrders,
      createdAt: signupAt,
      lastSignIn: u.lastSignIn || u.lastLoginAt || null,
      lastActivityAt,
      lastOrderAt,
      resellerLevel: u.resellerLevel || null,
    };
    return res.json({
      success: true, customer, orders,
      exactOrderCount,
      derivedSpendPriceXAF: Math.round(derivedSpendPriceXAF),
      totalGrossProfitXAF: Math.round(totalGrossProfitXAF),
      profitEligibleOrders,
      profitUnavailableOrders,
      storedTotalSpent: Number(u.totalSpent || 0),
      countsByCollection,
      excludedOrdersByCollection,
      excludedOrderCount,
      ordersReturned: orders.length,
      capped: all.length > orders.length,
      unattributedAmountCount,
      spendNote: 'Le volume et les dépenses incluent les commandes en attente, en cours et terminées ; les commandes annulées ou rejetées sont exclues. La marge brute est calculée sur les commandes réussies, terminées ou en cours, comme dans le classement.',
    });
  } catch (error) {
    console.error('Erreur /api/admin/customers/:id:', error);
    return res.status(500).json({ success: false, error: 'Impossible de charger la fiche utilisateur.' });
  }
});

function escapeHtmlEmail(value) {
  return String(value == null ? '' : value).slice(0, 5000)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

adminRouter.get('/gifts/:id/recipient', async (req, res) => {
  try {
    const giftDoc = await db.collection('welcomeGiftClaims').doc(String(req.params.id)).get();
    if (!giftDoc.exists) return res.status(404).json({ success: false, error: 'Demande de cadeau introuvable.' });
    const gift = giftDoc.data() || {};
    let email = String(gift.email || '').trim();
    if (!email && gift.userId) {
      const userDoc = await db.collection('users').doc(String(gift.userId)).get();
      if (userDoc.exists) email = String(userDoc.data().email || '').trim();
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(404).json({ success: false, error: 'Aucune adresse email valide associée à ce cadeau.' });
    }
    return res.json({ success: true, email, userName: gift.userName || null });
  } catch (error) {
    console.error('Erreur /api/admin/gifts/:id/recipient:', error);
    return res.status(500).json({ success: false, error: 'Impossible de résoudre le destinataire.' });
  }
});

function buildGiftEmailServerTemplate(gift, type) {
  const name = String(gift.userName || 'cher client').slice(0, 120);
  const gt = giftPlainLabel(gift.giftType);
  const createdAtFormatted = gift.createdAt
    ? new Date(getTimestampMs(gift.createdAt)).toLocaleString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' })
    : 'date récente';
  const ageLabel = giftAgeLabel(gift.createdAt);
  const needsLink = giftNeedsLinkConfirmation(gift.giftType);
  const link = gift.link || '(non fourni)';
  const country = gift.country ? `🌍 Pays : ${gift.country}\n` : '';
  const dashboardLine = `🔗 Votre tableau de bord : ${SBH_DASHBOARD}`;
  const waLine = `💬 Besoin d'aide ? Contactez-nous sur WhatsApp : ${SBH_WA_DISPLAY}\n   ${SBH_WA_LINK}`;

  if (type === 'confirmation') {
    if (!needsLink) {
      return `Bonjour ${name},

Nous espérons sincèrement que vous allez bien et que vous profitez pleinement de votre expérience sur Social Boost Horizon.

NOUS AVONS UNE BONNE NOUVELLE POUR VOUS !
Votre cadeau de bienvenue a bien été enregistré :

🎁 Cadeau : ${gt}
📅 Demandé le : ${createdAtFormatted} (${ageLabel})
${country}
Nous avons bien noté votre demande et notre équipe est en train de finaliser le crédit sur votre compte. Aucune action n'est requise de votre part — nous nous occupons de tout.

UNE FOIS LE CRÉDIT EFFECTUÉ
• Votre solde sera automatiquement mis à jour
• Vous pourrez consulter votre nouveau solde en vous connectant à votre tableau de bord
• Vous pourrez utiliser ce crédit pour passer des commandes ou recharger davantage

${dashboardLine}

DÉCOUVREZ NOS NOUVEAUTÉS
Boost de vos réseaux sociaux (Instagram, TikTok, Facebook, YouTube…), création de boutique en ligne personnalisée, accompagnement digital et bien plus encore. Notre équipe est là pour vous accompagner dans tous vos projets digitaux.

${waLine}

Merci de votre confiance et à très bientôt sur Social Boost Horizon.

Cordialement,
L'équipe Social Boost Horizon`;
    }
    return `Bonjour ${name},

Nous espérons sincèrement que vous allez bien. Nous vous contactons au sujet de votre demande de cadeau de bienvenue enregistrée le ${createdAtFormatted}.

RÉCAPITULATIF DE VOTRE DEMANDE :
• Type de cadeau : ${gt}
• Date de la demande : ${createdAtFormatted} (${ageLabel})
${gift.country ? `• Pays : ${gift.country}\n` : ''}• Lien à créditer : ${link}

⚠️ ACTION REQUISE : Nous avons besoin que vous CONFIRMIEZ le lien ci-dessus avant de pouvoir lancer votre cadeau. Sans cette confirmation, nous ne serons pas en mesure de procéder à la livraison.

Merci de répondre simplement à cet email avec « OUI » pour confirmer, ou de nous envoyer le bon lien si celui-ci est incorrect.

Une fois votre confirmation reçue, votre cadeau sera traité en PRIORITÉ par notre équipe.

${dashboardLine}

DÉCOUVREZ NOS NOUVEAUTÉS
Boost réseaux sociaux, création de boutique en ligne, accompagnement digital… Il y a beaucoup à découvrir sur Social Boost Horizon. Nous serions ravis de vous y retrouver.

${waLine}

Merci de votre confiance et à très bientôt sur Social Boost Horizon.

Cordialement,
L'équipe Social Boost Horizon`;
  }

  if (type === 'launched') {
    if (!needsLink) {
      return `Bonjour ${name},

Bonne nouvelle ! Votre cadeau de bienvenue a été TRAITÉ avec succès par notre équipe.

🎁 Cadeau : ${gt}
📅 Demandé le : ${createdAtFormatted} (${ageLabel})
${country}
VÉRIFIEZ VOTRE SOLDE MAINTENANT
Votre crédit a été ajouté à votre compte. Rendez-vous sur votre tableau de bord pour vérifier votre nouveau solde et commencer à passer vos commandes :

${dashboardLine}

VOUS AVEZ BESOIN D'AUTRE CHOSE ?
• Recharger votre solde pour commander davantage
• Découvrir nos services de boost réseaux sociaux (Instagram, TikTok, Facebook, YouTube…)
• Créer votre boutique en ligne personnalisée
• Profiter de notre accompagnement digital

${waLine}

Merci de votre confiance et à très bientôt sur Social Boost Horizon.

Cordialement,
L'équipe Social Boost Horizon`;
    }
    return `Bonjour ${name},

Nous avons le plaisir de vous informer que votre cadeau de bienvenue est désormais en cours de traitement par notre équipe.

RÉCAPITULATIF :
• Cadeau : ${gt}
• Demandé le : ${createdAtFormatted} (${ageLabel})
${country}• Lien crédité : ${link}

Notre équipe met tout en œuvre pour finaliser votre commande dans les meilleurs délais. Vous recevrez votre cadeau très prochainement.

DÉCOUVREZ NOS NOUVEAUTÉS
Boost réseaux sociaux, création de boutique en ligne, accompagnement digital et bien plus encore. Nous serions ravis de vous accompagner dans tous vos projets digitaux.

${waLine}

Merci de votre patience et de votre confiance.

Cordialement,
L'équipe Social Boost Horizon`;
  }

  if (type === 'delay') {
    if (!needsLink) {
      return `Bonjour ${name},

Nous vous contactons concernant votre demande de cadeau de bienvenue effectuée le ${createdAtFormatted}, soit ${ageLabel}.

Nous tenons à vous présenter nos plus sincères excuses pour ce retard. Nous comprenons parfaitement votre impatience et nous mettons tout en œuvre pour résoudre cette situation dans les plus brefs délais.

RÉCAPITULATIF DE VOTRE DEMANDE :
• Cadeau : ${gt}
• Demandé le : ${createdAtFormatted} (${ageLabel})
${country}
BONNE NOUVELLE : Aucune action n'est requise de votre part. Notre équipe traite votre demande en PRIORITÉ et votre crédit sera automatiquement ajouté à votre compte. Vous pourrez vérifier votre solde depuis votre tableau de bord :

${dashboardLine}

${waLine}

Merci de votre compréhension et de votre patience.

Cordialement,
L'équipe Social Boost Horizon`;
    }
    return `Bonjour ${name},

Nous vous contactons concernant votre demande de cadeau de bienvenue effectuée le ${createdAtFormatted}, soit ${ageLabel}.

Nous tenons à vous présenter nos plus sincères excuses pour ce retard. Nous comprenons parfaitement votre impatience et nous mettons tout en œuvre pour résoudre cette situation dans les plus brefs délais.

RÉCAPITULATIF :
• Cadeau : ${gt}
• Demandé le : ${createdAtFormatted} (${ageLabel})
${country}• Lien à créditer : ${link}

⚠️ ACTION REQUISE : Pour que nous puissions lancer immédiatement votre cadeau, nous avons besoin que vous CONFIRMIEZ que le lien suivant est bien celui à créditer :
${link}

Merci de répondre à cet email avec « OUI » pour confirmer, ou de nous envoyer le bon lien si celui-ci n'est pas correct. Sans cette confirmation, nous ne serons pas en mesure de finaliser votre cadeau.

Dès réception de votre confirmation, votre demande sera traitée en PRIORITÉ ABSOLUE par notre équipe.

${waLine}

Nous vous remercions de votre compréhension et de votre patience.

Cordialement,
L'équipe Social Boost Horizon`;
  }

  if (type === 'delivered') {
    if (!needsLink) {
      return `Bonjour ${name},

C'est avec plaisir que nous vous confirmons que votre cadeau de bienvenue a été LIVRÉ AVEC SUCCÈS.

🎁 Cadeau : ${gt}
📅 Demandé le : ${createdAtFormatted} (${ageLabel})
${country}
VÉRIFIEZ MAINTENANT
Votre crédit a bien été ajouté à votre solde. Connectez-vous à votre tableau de bord pour confirmer votre nouveau solde :

${dashboardLine}

ET MAINTENANT, PLACE À L'ACTION !
• Recharger votre solde pour passer plus de commandes
• Commander du boost pour vos réseaux sociaux (Instagram, TikTok, Facebook, YouTube…)
• Créer votre propre boutique en ligne personnalisée
• Bénéficier de notre accompagnement digital

${waLine}

Merci de votre confiance et à très bientôt sur Social Boost Horizon.

Cordialement,
L'équipe Social Boost Horizon`;
    }
    return `Bonjour ${name},

C'est avec plaisir que nous vous confirmons que votre cadeau de bienvenue a été LIVRÉ AVEC SUCCÈS.

🎁 Cadeau : ${gt}
📅 Demandé le : ${createdAtFormatted} (${ageLabel})
${country}• Lien crédité : ${link}

VÉRIFIEZ MAINTENANT
Votre cadeau a bien été appliqué sur le lien fourni. Nous vous invitons à vérifier votre compte concerné pour constater le résultat :

${dashboardLine}

ET MAINTENANT, PLACE À L'ACTION !
• Recharger votre solde pour passer plus de commandes
• Découvrir nos services de boost réseaux sociaux
• Créer votre propre boutique en ligne
• Profiter de notre accompagnement digital

${waLine}

Merci de votre confiance et à très bientôt sur Social Boost Horizon.

Cordialement,
L'équipe Social Boost Horizon`;
  }

  return '';
}

adminRouter.post('/gifts/:id/email', async (req, res) => {
  try {
    const { type, customMessage } = req.body || {};
    const validTypes = ['confirmation', 'launched', 'delay', 'delivered', 'custom'];
    if (!validTypes.includes(type)) return res.status(400).json({ success: false, error: 'Type de message invalide.' });
    if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) {
      return res.status(503).json({ success: false, error: 'Configurez RESEND_API_KEY et RESEND_FROM_EMAIL avant l’envoi.' });
    }
    const giftRef = db.collection('welcomeGiftClaims').doc(String(req.params.id));
    const giftDoc = await giftRef.get();
    if (!giftDoc.exists) return res.status(404).json({ success: false, error: 'Demande de cadeau introuvable.' });
    const gift = giftDoc.data() || {};
    let email = String(gift.email || '').trim();
    if (!email && gift.userId) {
      const userDoc = await db.collection('users').doc(String(gift.userId)).get();
      if (userDoc.exists) email = String(userDoc.data().email || '').trim();
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Aucune adresse email valide associée à ce cadeau.' });
    }

    let bodyText;
    if (customMessage && String(customMessage).trim().length > 0) {
      bodyText = String(customMessage).trim();
    } else {
      bodyText = buildGiftEmailServerTemplate(gift, type);
      if (!bodyText) {
        return res.status(400).json({ success: false, error: 'Le message est vide et aucun template n\'a pu être généré.' });
      }
    }

    const subjectBase = {
      confirmation: giftNeedsLinkConfirmation(gift.giftType)
        ? 'Confirmation requise : votre cadeau de bienvenue — Social Boost Horizon'
        : 'Votre cadeau de bienvenue a bien été enregistré — Social Boost Horizon',
      launched: giftNeedsLinkConfirmation(gift.giftType)
        ? 'Bonne nouvelle : votre cadeau est en cours de traitement — Social Boost Horizon'
        : 'Bonne nouvelle : votre cadeau a été traité — Social Boost Horizon',
      delay: giftNeedsLinkConfirmation(gift.giftType)
        ? 'Nos excuses pour le retard + confirmation requise — Social Boost Horizon'
        : 'Nos excuses pour le retard — Social Boost Horizon',
      delivered: giftNeedsLinkConfirmation(gift.giftType)
        ? 'Votre cadeau a été livré avec succès — Social Boost Horizon'
        : 'Votre solde a été crédité avec succès — Social Boost Horizon',
      custom: 'Message de Social Boost Horizon',
    };
    const subject = subjectBase[type] || 'Message de Social Boost Horizon';

    const result = await sendAdminUserMessage({
      to: email,
      subject,
      bodyText,
      ctaLabel: 'Accéder à mon tableau de bord',
      ctaUrl: SBH_DASHBOARD,
    });

    if (!result.success) {
      return res.status(502).json({ success: false, error: result.error || 'Le fournisseur email a refusé l’envoi.' });
    }

    await giftRef.update({
      lastEmailAt: admin.firestore.FieldValue.serverTimestamp(),
      lastEmailType: type,
      lastEmailStatus: 'accepted',
      lastEmailProviderId: result.id || null,
    });
    clearGiftsCache();

    res.json({
      success: true,
      email: email.replace(/^(.).+(@.*)$/, '$1***$2'),
      providerId: result.id || null,
      status: 'accepted',
      messageLength: bodyText.length,
    });
  } catch (error) {
    console.error('Erreur /api/admin/gifts/:id/email:', error);
    res.status(500).json({ success: false, error: 'Erreur pendant l’envoi du message.' });
  }
});

function financialWindow(range) {
  const now = new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  const businessOffsetMs = 60 * 60 * 1000;
  const localNow = new Date(now.getTime() + businessOffsetMs);
  const startOfToday = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()) - businessOffsetMs);
  if (range === 'all') return { start: null, end: null, previousStart: null, previousEnd: null };
  if (range === 'today') return { start: startOfToday, end: now, previousStart: new Date(startOfToday.getTime() - dayMs), previousEnd: new Date(now.getTime() - dayMs) };
  if (range === 'yesterday') {
    const start = new Date(startOfToday.getTime() - dayMs);
    return { start, end: startOfToday, previousStart: new Date(start.getTime() - dayMs), previousEnd: start };
  }
  if (range === 'dayBefore') {
    const start = new Date(startOfToday.getTime() - 2 * dayMs);
    const end = new Date(startOfToday.getTime() - dayMs);
    return { start, end, previousStart: new Date(start.getTime() - dayMs), previousEnd: start };
  }
  if (range === 'year') {
    const start = new Date(Date.UTC(localNow.getUTCFullYear(), 0, 1) - businessOffsetMs);
    const previousStart = new Date(Date.UTC(localNow.getUTCFullYear() - 1, 0, 1) - businessOffsetMs);
    const previousEnd = new Date(Date.UTC(localNow.getUTCFullYear() - 1, localNow.getUTCMonth(), localNow.getUTCDate(), localNow.getUTCHours(), localNow.getUTCMinutes(), localNow.getUTCSeconds()) - businessOffsetMs);
    return { start, end: now, previousStart, previousEnd };
  }
  if (range === 'month') {
    const start = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), 1) - businessOffsetMs);
    const elapsed = now.getTime() - start.getTime();
    return { start, end: now, previousStart: new Date(start.getTime() - elapsed), previousEnd: start };
  }
  const durationDays = range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const durationMs = durationDays * 24 * 60 * 60 * 1000;
  return { start: new Date(now.getTime() - durationMs), end: now, previousStart: new Date(now.getTime() - 2 * durationMs), previousEnd: new Date(now.getTime() - durationMs) };
}

// Les champs type=date du panneau sont interprétés en heure locale UTC+1
// (Cameroun). La borne de fin est exclusive pour inclure toute la journée choisie.
function parseBusinessDate(value, endExclusive = false) {
  const match = String(value || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day + (endExclusive ? 1 : 0)) - 60 * 60 * 1000);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return date;
}

function periodPayloadFromAggregate(range, start, end, agg) {
  const grossMarginAfterRefunds = Number(agg.netSales || 0) - Number(agg.totalSupplierCost || 0);
  return {
    range,
    start: start ? start.toISOString() : null,
    end: end ? end.toISOString() : new Date().toISOString(),
    autoOrdersCount: Number(agg.totalOrders || 0),
    legacyOrdersCount: 0,
    totalOrders: Number(agg.totalOrders || 0),
    autoOrdersGrossSales: Number(agg.totalSales || 0),
    autoOrdersRefunds: Number(agg.totalRefunds || 0),
    autoOrdersNetSales: Number(agg.netSales || 0),
    supplierCostWithSnapshots: Number(agg.totalSupplierCost || 0),
    // Marge de gestion demandée : ventes nettes - coût fournisseur.
    // Les remboursements sont déjà retirés des ventes nettes.
    grossMarginAfterRefunds,
    recordedGrossProfitBeforeRefunds: grossMarginAfterRefunds,
    providerRecordedProfitBeforeRefunds: Number(agg.totalProfit || 0),
    financialScope: 'Les ventes, coûts et marges couvrent toutes les collections de commandes (autoOrders, commandes EXO, etc.).',
  };
}

async function getDashboardVisitsInWindow(start, end) {
  if (!start || !end) return 0;
  const startKey = localDateKey(start);
  const endKey = localDateKey(end);
  const collection = db.collection('dailyCounters');
  const query = collection
    .where(admin.firestore.FieldPath.documentId(), '>=', startKey)
    .where(admin.firestore.FieldPath.documentId(), '<', endKey);
  try {
    const result = await query.aggregate({ total: admin.firestore.AggregateField.sum('dashboardVisits') }).get();
    return Number(result.data()?.total || 0);
  } catch (error) {
    // Compatibilité si l'agrégation sur les IDs de documents n'est pas disponible.
    try {
      const snap = await query.get();
      return snap.docs.reduce((sum, doc) => sum + Number(doc.data()?.dashboardVisits || 0), 0);
    } catch (_) {
      console.warn('Agrégation des visites dashboard indisponible :', error.message);
      return 0;
    }
  }
}

async function buildOverviewRange(start, end, forceRefresh = false) {
  const [financials, newUsersCount, dashboardVisits] = await Promise.all([
    getCachedFinancialAggregate(start, end, forceRefresh),
    countUsersInWindow(start, end),
    getDashboardVisitsInWindow(start, end),
  ]);
  const grossMargin = Number(financials.netSales || 0) - Number(financials.totalSupplierCost || 0);
  return {
    totalOrders: Number(financials.totalOrders || 0),
    autoOrdersNetSales: Number(financials.netSales || 0),
    autoOrdersRefunds: Number(financials.totalRefunds || 0),
    supplierCostWithSnapshots: Number(financials.totalSupplierCost || 0),
    recordedGrossProfitBeforeRefunds: grossMargin,
    grossMarginAfterRefunds: grossMargin,
    newUsersCount: Number(newUsersCount || 0),
    _newUsersCount: Number(newUsersCount || 0),
    dashboardVisits: Number(dashboardVisits || 0),
    start: start.toISOString(),
    end: end.toISOString(),
  };
}

function applyTimeWindow(query, start, end) {
  if (start) query = query.where('createdAt', '>=', admin.firestore.Timestamp.fromDate(start));
  if (end) query = query.where('createdAt', '<', admin.firestore.Timestamp.fromDate(end));
  return query;
}
function applyIsoTimeWindow(query, start, end) {
  if (start) query = query.where('createdAt', '>=', start.toISOString());
  if (end) query = query.where('createdAt', '<', end.toISOString());
  return query;
}
async function countInWindow(collectionRef, start, end) {
  if (!start && !end) {
    const result = await collectionRef.count().get();
    return result.data().count || 0;
  }
  const [timestampResult, isoResult] = await Promise.all([
    applyTimeWindow(collectionRef, start, end).count().get().catch(() => ({ data: () => ({ count: 0 }) })),
    applyIsoTimeWindow(collectionRef, start, end).count().get().catch(() => ({ data: () => ({ count: 0 }) })),
  ]);
  return (timestampResult.data().count || 0) + (isoResult.data().count || 0);
}

async function countCreatedBetween(collectionRef, start, end) {
  return countInWindow(collectionRef, start, end);
}

async function readFinancialPeriod(range, forceRefresh = false) {
  const bounds = financialWindow(range);
  const agg = await getCachedFinancialAggregate(bounds.start, bounds.end, forceRefresh);
  return {
    range,
    start: bounds.start ? bounds.start.toISOString() : null,
    end: bounds.end ? bounds.end.toISOString() : new Date().toISOString(),
    autoOrdersCount: agg.totalOrders,
    legacyOrdersCount: 0,
    totalOrders: agg.totalOrders,
    autoOrdersGrossSales: agg.totalSales,
    autoOrdersRefunds: agg.totalRefunds,
    autoOrdersNetSales: agg.netSales,
    supplierCostWithSnapshots: agg.totalSupplierCost,
    recordedGrossProfitBeforeRefunds: agg.totalProfit,
    financialScope: 'Les ventes, coûts et marges couvrent toutes les collections de commandes (autoOrders, commandes EXO, etc.).',
  };
}

adminRouter.get('/financials', async (req, res) => {
  try {
    const acceptedRanges = ['today', 'yesterday', 'dayBefore', '7d', '30d', '90d', 'month', 'year', 'all'];
    const requestedRange = String(req.query.range || '30d');
    const isCustom = requestedRange === 'custom' || Boolean(req.query.dateStart || req.query.dateEnd);
    const range = isCustom ? 'custom' : (acceptedRanges.includes(requestedRange) ? requestedRange : '30d');
    const forceRefresh = String(req.query.refresh || '') === '1';

    let bounds;
    if (isCustom) {
      const start = parseBusinessDate(req.query.dateStart, false);
      const end = parseBusinessDate(req.query.dateEnd, true);
      if (!start || !end || start >= end) {
        return res.status(400).json({ success: false, error: 'Sélectionnez une date de début et une date de fin valides.' });
      }
      let previousStart = null, previousEnd = null;
      const hasCompareStart = Boolean(req.query.compareStart);
      const hasCompareEnd = Boolean(req.query.compareEnd);
      if (hasCompareStart !== hasCompareEnd) {
        return res.status(400).json({ success: false, error: 'Pour comparer, renseignez les deux dates de la période de comparaison.' });
      }
      if (hasCompareStart && hasCompareEnd) {
        previousStart = parseBusinessDate(req.query.compareStart, false);
        previousEnd = parseBusinessDate(req.query.compareEnd, true);
        if (!previousStart || !previousEnd || previousStart >= previousEnd) {
          return res.status(400).json({ success: false, error: 'Les dates de comparaison sont invalides.' });
        }
      } else {
        const duration = end.getTime() - start.getTime();
        previousEnd = new Date(start.getTime());
        previousStart = new Date(start.getTime() - duration);
      }
      bounds = { start, end, previousStart, previousEnd };
    } else {
      bounds = financialWindow(range);
    }

    const cacheKey = isCustom
      ? `financials:custom:${bounds.start.toISOString()}:${bounds.end.toISOString()}:${bounds.previousStart.toISOString()}:${bounds.previousEnd.toISOString()}`
      : `financials:${range}`;
    const sharedKey = `financials-response-v3-${sha256Short(cacheKey)}`;
    const cached = adminMemoryCache.financialsMap.get(cacheKey);
    if (!forceRefresh && cached && Date.now() < cached.expires) {
      return res.json({ success: true, data: cached.data, previous: cached.previous, cached: true, cacheScope: 'instance' });
    }
    if (!forceRefresh) {
      const shared = await getSharedAdminCache(sharedKey);
      if (shared) {
        const ttl = Math.max(1000, shared.expiresAtMs - Date.now());
        adminMemoryCache.financialsMap.set(cacheKey, { ...shared.payload, expires: Date.now() + ttl });
        return res.json({ success: true, data: shared.payload.data, previous: shared.payload.previous, cached: true, cacheScope: 'shared' });
      }
    }

    let current, previous = null;
    if (isCustom) {
      const [currentAgg, previousAgg] = await Promise.all([
        getCachedFinancialAggregate(bounds.start, bounds.end, forceRefresh),
        getCachedFinancialAggregate(bounds.previousStart, bounds.previousEnd, forceRefresh),
      ]);
      current = periodPayloadFromAggregate('custom', bounds.start, bounds.end, currentAgg);
      previous = periodPayloadFromAggregate('custom-comparison', bounds.previousStart, bounds.previousEnd, previousAgg);
    } else {
      current = await readFinancialPeriod(range, forceRefresh);
      if (bounds.previousStart && bounds.previousEnd) {
        const pAgg = await getCachedFinancialAggregate(bounds.previousStart, bounds.previousEnd, forceRefresh);
        previous = periodPayloadFromAggregate('previous', bounds.previousStart, bounds.previousEnd, pAgg);
      }
      current.grossMarginAfterRefunds = Number(current.autoOrdersNetSales || 0) - Number(current.supplierCostWithSnapshots || 0);
      current.recordedGrossProfitBeforeRefunds = current.grossMarginAfterRefunds;
    }

    const [allAutoOrders, marginSnapshotOrders] = await Promise.all([
      db.collection('autoOrders').count().get(),
      db.collection('autoOrders').where('profitCalculationVersion', '==', 1).count().get(),
    ]);
    current.profitSnapshotOrdersAllTime = marginSnapshotOrders.data().count || 0;
    current.autoOrdersAllTime = allAutoOrders.data().count || 0;
    current.profitSnapshotCoveragePctAllTime = current.autoOrdersAllTime
      ? Math.round(current.profitSnapshotOrdersAllTime / current.autoOrdersAllTime * 1000) / 10
      : 0;
    const salesBase = previous && previous.autoOrdersNetSales > 0 ? previous.autoOrdersNetSales : 0;
    current.netSalesChangePct = previous && salesBase > 0
      ? Math.round(((current.autoOrdersNetSales - previous.autoOrdersNetSales) / salesBase) * 1000) / 10
      : null;
    const orderBase = previous && previous.totalOrders > 0 ? previous.totalOrders : 0;
    current.ordersChangePct = previous && orderBase > 0
      ? Math.round(((current.totalOrders - previous.totalOrders) / orderBase) * 1000) / 10
      : null;
    if (previous) {
      previous.grossMarginAfterRefunds = Number(previous.autoOrdersNetSales || 0) - Number(previous.supplierCostWithSnapshots || 0);
      previous.recordedGrossProfitBeforeRefunds = previous.grossMarginAfterRefunds;
    }

    adminMemoryCache.financialsMap.set(cacheKey, { data: current, previous, expires: Date.now() + 60 * 60 * 1000 });
    await setSharedAdminCache(sharedKey, { data: current, previous }, 60 * 60 * 1000);
    res.json({ success: true, data: current, previous, cached: false, custom: isCustom });
  } catch (error) {
    console.error('Erreur /api/admin/financials:', error);
    res.status(500).json({ success: false, error: 'Impossible de charger les données financières. Vérifiez les index Firestore et les données de commandes.' });
  }
});

// Vue d'ensemble sur une période manuelle : mêmes agrégats financiers, plus
// inscriptions et visites du tableau de bord, avec cache mémoire 15 minutes.
adminRouter.get('/overview-range', async (req, res) => {
  try {
    const start = parseBusinessDate(req.query.dateStart, false);
    const end = parseBusinessDate(req.query.dateEnd, true);
    if (!start || !end || start >= end) {
      return res.status(400).json({ success: false, error: 'Sélectionnez une plage de dates valide.' });
    }
    const hasCompareStart = Boolean(req.query.compareStart);
    const hasCompareEnd = Boolean(req.query.compareEnd);
    if (hasCompareStart !== hasCompareEnd) {
      return res.status(400).json({ success: false, error: 'Pour comparer, renseignez les deux dates de comparaison.' });
    }
    let previousStart = null, previousEnd = null;
    if (hasCompareStart && hasCompareEnd) {
      previousStart = parseBusinessDate(req.query.compareStart, false);
      previousEnd = parseBusinessDate(req.query.compareEnd, true);
      if (!previousStart || !previousEnd || previousStart >= previousEnd) {
        return res.status(400).json({ success: false, error: 'La plage de comparaison est invalide.' });
      }
    } else {
      const duration = end.getTime() - start.getTime();
      previousEnd = new Date(start.getTime());
      previousStart = new Date(start.getTime() - duration);
    }
    const forceRefresh = String(req.query.refresh || '') === '1';
    const key = `${start.toISOString()}|${end.toISOString()}|${previousStart.toISOString()}|${previousEnd.toISOString()}`;
    const sharedKey = `overview-range-response-v3-${sha256Short(key)}`;
    const cached = overviewRangeResponseCache.get(key);
    if (!forceRefresh && cached && Date.now() < cached.expires) {
      return res.json({ success: true, data: cached.data, previous: cached.previous, cached: true, cacheScope: 'instance' });
    }
    if (!forceRefresh) {
      const shared = await getSharedAdminCache(sharedKey);
      if (shared) {
        const ttl = Math.max(1000, shared.expiresAtMs - Date.now());
        overviewRangeResponseCache.set(key, { ...shared.payload, expires: Date.now() + ttl });
        return res.json({ success: true, ...shared.payload, cached: true, cacheScope: 'shared' });
      }
    }
    if (!forceRefresh && OVERVIEW_RANGE_INFLIGHT.has(key)) {
      const result = await OVERVIEW_RANGE_INFLIGHT.get(key);
      return res.json({ success: true, ...result, cached: true, cacheScope: 'inflight' });
    }
    const computePromise = (async () => {
      const [data, previous] = await Promise.all([
        buildOverviewRange(start, end, forceRefresh),
        buildOverviewRange(previousStart, previousEnd, forceRefresh),
      ]);
      const result = { data, previous };
      overviewRangeResponseCache.set(key, { ...result, expires: Date.now() + CUSTOM_RANGE_CACHE_TTL_MS });
      await setSharedAdminCache(sharedKey, result, CUSTOM_RANGE_CACHE_TTL_MS);
      return result;
    })();
    if (!forceRefresh) OVERVIEW_RANGE_INFLIGHT.set(key, computePromise);
    try {
      const result = await computePromise;
      return res.json({ success: true, ...result, cached: false });
    } finally {
      OVERVIEW_RANGE_INFLIGHT.delete(key);
    }
  } catch (error) {
    console.error('Erreur /api/admin/overview-range:', error);
    res.status(500).json({ success: false, error: 'Impossible de calculer les indicateurs de cette période.' });
  }
});

adminRouter.post('/cache/clear', (req, res) => {
  adminMemoryCache.overview.data = null;   adminMemoryCache.overview.expires = 0;
  adminMemoryCache.topUsers.data = null;   adminMemoryCache.topUsers.expires = 0;
  adminMemoryCache.usersStats.data = null; adminMemoryCache.usersStats.expires = 0;
  adminMemoryCache.financialsMap.clear();
  financialRangeAggregateCache.clear();
  overviewRangeResponseCache.clear();
  OVERVIEW_RANGE_INFLIGHT.clear();
  adminMemoryCache.orderSummary.data = null; adminMemoryCache.orderSummary.expires = 0;
  adminMemoryCache.giftsMap.clear();
  allUsersCache.data = null;
  allUsersCache.expires = 0;
  usersCountRangeCache.clear();
  topUsersTodayCache.data = null;
  topUsersTodayCache.expires = 0;
  topUsersCustomRangeCache.clear(); // ✅ FIX : vide aussi le cache custom
  depositsCache.data = null;
  depositsCache.expires = 0;
  ordersCache.data = null;
  ordersCache.expires = 0;
  Object.keys(DATE_FIELD_CACHE).forEach(k => delete DATE_FIELD_CACHE[k]);
  DATE_TYPE_CACHE.clear();
  FINANCIAL_SCHEMA_CACHE.clear();
  PAYMENT_SCHEMA_CACHE.clear();
  res.json({ success: true, message: 'Cache vidé.' });
});


// Les routes financières utilisent le jeton de session signé de mc.html.
function financeTimestampIso(value){const ms=getTimestampMs(value);return ms>0?new Date(ms).toISOString():null;}
function financeDepositStatus(status){
 const value=String(status||'').toLowerCase().trim();
 if(['confirmed','completed','success','successful','succeeded','paid','validated','1'].includes(value))return 'CONFIRMED';
 if(['failed','failure','rejected','cancelled','canceled','expired','error','reversed','-1','2'].includes(value))return 'FAILED';
 if(['pending','processing','initiated','waiting','otp_required','in_progress'].includes(value))return 'PENDING';
 return String(status||'UNKNOWN').toUpperCase();
}
// Normalise les soldes FCFA enregistrés sous forme numérique ou de chaîne monétaire.
function readStoredXafBalance(raw){
  if(raw===null||raw===undefined||raw==='')return {valid:true,value:0};
  let value=raw;
  if(typeof value==='string'){
    let input=value.trim();try{input=input.normalize('NFKC');}catch(_){}
    input=input.replace(/(?:F\s*CFA|FCFA|XAF|CFA)/gi,'').replace(/[\s\u00a0\u202f\u2007\u2009\u200b\ufeff'’]/g,'').trim();
    if(!input)return {valid:true,value:0};
    const sm=input.match(/^([+-]?)/),sign=sm?sm[1]:'';
    if(sign)input=input.slice(sign.length);if(!input)return {valid:false,error:'format monétaire non reconnu'};
    const c=(input.match(/,/g)||[]).length,d=(input.match(/\./g)||[]).length;let num=input;
    if(c&&d){const k=Math.max(input.lastIndexOf(','),input.lastIndexOf('.')),w=input.slice(0,k).replace(/[.,]/g,''),f=input.slice(k+1);if(!/^\d+$/.test(w)||!/^\d+$/.test(f))return {valid:false,error:'format monétaire non reconnu'};num=w+'.'+f;}
    else if(c===1){const p=input.split(',');if(!/^\d+$/.test(p[0])||!/^\d+$/.test(p[1]||''))return {valid:false,error:'format monétaire non reconnu'};num=p[0]+'.'+p[1];}
    else if(c>1){if(!/^\d{1,3}(?:,\d{3})+$/.test(input))return {valid:false,error:'format monétaire non reconnu'};num=input.replace(/,/g,'');}
    else if(d>1){if(!/^\d{1,3}(?:\.\d{3})+$/.test(input))return {valid:false,error:'format monétaire non reconnu'};num=input.replace(/\./g,'');}
    else if(d===1){const p=input.split('.');if(!/^\d+$/.test(p[0])||!/^\d+$/.test(p[1]||''))return {valid:false,error:'format monétaire non reconnu'};num=p[0]+'.'+p[1];}
    else if(!/^\d+$/.test(input))return {valid:false,error:'format monétaire non reconnu'};
    value=Number(sign+num);
  }else if(typeof value==='bigint'){if(value>BigInt(Number.MAX_SAFE_INTEGER)||value<BigInt(Number.MIN_SAFE_INTEGER))return {valid:false,error:'montant hors plage'};value=Number(value);}
  else if(value&&typeof value.toNumber==='function'){try{value=value.toNumber();}catch(_){return {valid:false,error:'valeur numérique illisible'};}}
  if(typeof value!=='number'||!Number.isFinite(value))return {valid:false,error:'valeur non numérique'};
  if(value<0)return {valid:false,error:'un solde ne peut pas être négatif'};
  if(Math.abs(value)>Number.MAX_SAFE_INTEGER)return {valid:false,error:'montant hors plage'};
  return {valid:true,value:Number(value.toPrecision(15))};
}
function normalizeXafAmount(value){const amount=Number(value);if(!Number.isFinite(amount)||Math.abs(amount)>Number.MAX_SAFE_INTEGER)return NaN;return Number(amount.toPrecision(15));}
adminRouter.post('/finance/users/:userId/balance',async(req,res)=>{
 const userId=String(req.params.userId||'').trim();
 const operation=String(req.body?.operation||'').trim();
 const amount=normalizeXafAmount(req.body?.amount);
 const reason=String(req.body?.reason||'').trim().slice(0,500);
 const requestId=String(req.body?.requestId||'').trim();
 if(!userId)return res.status(400).json({success:false,error:'Utilisateur invalide.'});
 if(!['add','subtract','set'].includes(operation))return res.status(400).json({success:false,error:'Opération invalide.'});
 if(!Number.isFinite(amount)||amount<0||amount>100000000||(operation!=='set'&&amount===0))return res.status(400).json({success:false,error:'Saisissez un montant valide en FCFA.'});
 if(reason.length<3)return res.status(400).json({success:false,error:'Le motif est obligatoire (3 caractères minimum).'});
 if(!/^[A-Za-z0-9_-]{12,100}$/.test(requestId))return res.status(400).json({success:false,error:'Identifiant de demande invalide.'});
 const userRef=db.collection('users').doc(userId);
 const requestHash=crypto.createHash('sha256').update(userId+'|'+requestId).digest('hex');
 const logRef=db.collection('adminOperationLogs').doc('admin_balance_'+requestHash);
 // Le middleware de l'administration renseigne req.adminActor.
 // Conserver l'identité administrative utilisée par les autres routes sécurisées.
 const adminActor=req.adminActor||{uid:'admin-console',email:'administration'};
 try{
  const result=await db.runTransaction(async transaction=>{
   const previousLog=await transaction.get(logRef);
   if(previousLog.exists){
    const previous=previousLog.data()||{};
    return {alreadyApplied:true,balanceBefore:Number(previous.balanceBefore||0),newBalance:Number(previous.balanceAfter||0),delta:Number(previous.signedAmountXAF||0),reason:previous.reason||reason};
   }
   const userDoc=await transaction.get(userRef);
   if(!userDoc.exists){const e=new Error('Utilisateur introuvable.');e.statusCode=404;throw e;}
   const storedBalance=readStoredXafBalance(userDoc.data()?.balance);
   if(!storedBalance.valid&&operation!=='set'){
    const e=new Error('Le solde actuel de ce compte est mal formaté ('+storedBalance.error+'). Utilisez « Définir le solde » pour le remplacer explicitement, ou corrigez sa valeur dans le dossier client.');
    e.statusCode=409;throw e;
   }
   const balanceBefore=storedBalance.valid?storedBalance.value:null;
   const newBalance=normalizeXafAmount(operation==='add'?(balanceBefore??0)+amount:operation==='subtract'?(balanceBefore??0)-amount:amount);
   if(!Number.isFinite(newBalance)||newBalance<0){const e=new Error('Cette opération ferait passer le solde sous zéro ou dépasserait la limite.');e.statusCode=400;throw e;}
   const delta=balanceBefore===null?null:newBalance-balanceBefore;
   if(delta===0){const e=new Error('Le nouveau solde est identique au solde actuel.');e.statusCode=400;throw e;}
   transaction.update(userRef,{balance:newBalance,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
   transaction.set(logRef,{
    type:'admin_balance_adjustment',category:'ajustement_admin',
    action:delta===null?'Solde réinitialisé par l’administration':delta>0?'Solde augmenté par l’administration':'Solde diminué par l’administration',
    userId,amountXAF:delta===null?amount:Math.abs(delta),signedAmountXAF:delta===null?amount:delta,operation,reason,
    balanceBefore,balanceAfter:newBalance,previousBalanceInvalid:balanceBefore===null,
    previousBalanceFormatError:balanceBefore===null?storedBalance.error:null,
    provider:'Administration',transactionId:requestId,
    actorUid:adminActor.uid,actorEmail:String(adminActor.email||'').trim().toLowerCase(),
    status:'CONFIRMED',source:'admin-console',createdAt:admin.firestore.FieldValue.serverTimestamp()
   });
   return {alreadyApplied:false,balanceBefore,newBalance,delta,reason,previousBalanceInvalid:balanceBefore===null};
  });
  res.set('Cache-Control','no-store, private');
  return res.json({success:true,...result});
 }catch(error){
  console.error('[Admin finance] Ajustement solde:',error.stack||error.message);
  return res.status(error.statusCode||500).json({success:false,error:error.statusCode?error.message:'Impossible de modifier le solde. Aucune modification partielle conservée.'});
 }
});

adminRouter.get('/finance/recharge-claims', async (req, res) => {
  try {
    // Sans orderBy(createdAt) : Firestore exclut de ce tri les documents anciens
    // qui ne possèdent pas ce champ, précisément ceux qu'il faut récupérer ici.
    const snapshot = await db.collection('ashtechpayRechargeClaims').get();
    const rawClaims = snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() || {} }));
    const missingProfileIds = [...new Set(rawClaims
      .filter(({ data }) => !(data.userName || data.customerName || data.name || data.username) || !(data.userEmail || data.email))
      .map(({ data }) => String(data.userId || data.uid || data.customerId || data.user_id || data.userID || data.customerUid || data.clientId || '').trim())
      .filter(Boolean))].slice(0, 300);
    const profiles = new Map();
    await Promise.all(missingProfileIds.map(async userId => {
      try {
        const profile = await db.collection('users').doc(userId).get();
        if (profile.exists) profiles.set(userId, profile.data() || {});
      } catch (error) {
        console.warn('[Admin finance] Profil client de réclamation indisponible:', userId, error.message);
      }
    }));
    const toMillis = value => {
      if (!value) return 0;
      if (typeof value.toMillis === 'function') return value.toMillis();
      if (typeof value.toDate === 'function') return value.toDate().getTime();
      if (typeof value === 'number') return value < 1000000000000 ? value * 1000 : value;
      if (typeof value === 'string') { const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : 0; }
      if (typeof value.seconds === 'number') return value.seconds * 1000;
      return 0;
    };
    const claims = rawClaims.map(({ id, data }) => {
      const userId = String(data.userId || data.uid || data.customerId || data.user_id || data.userID || data.customerUid || data.clientId || '').trim() || null;
      const profile = userId ? profiles.get(userId) || {} : {};
      const reference = data.transactionReference || data.reference || data.paymentReference || data.transactionId || data.ashtechTransactionId || '';
      const rawStatus = String(data.status || data.decision || 'pending').trim().toLowerCase();
      const status = ['accepted', 'credited'].includes(rawStatus) ? 'approved'
        : ['declined', 'denied'].includes(rawStatus) ? 'rejected' : rawStatus || 'pending';
      const createdRaw = data.createdAt || data.created_at || data.submittedAt || data.submitted_at || data.timestamp || data.date || null;
      const amount = Number(data.requestedAmount ?? data.amount ?? data.amountXAF ?? data.amountFCFA ?? data.montant ?? 0);
      return {
        id, userId,
        userName: data.userName || data.customerName || data.name || data.username || profile.displayName || profile.username || profile.name || 'Client',
        userEmail: data.userEmail || data.email || profile.email || null,
        transactionReference: String(reference || ''),
        providerStatus: data.providerStatus || data.paymentStatus || data.statusProvider || null,
        requestedAmount: Number.isFinite(amount) ? amount : 0,
        requestedCurrency: String(data.requestedCurrency || data.currency || data.devise || 'XAF').toUpperCase(),
        countryName: data.countryName || data.country || data.countryCode || '',
        message: data.message || data.description || '',
        screenshots: Array.isArray(data.screenshots) ? data.screenshots.slice(0, 2) : Array.isArray(data.proofs) ? data.proofs.slice(0, 2) : [],
        status,
        adminNote: data.adminNote || data.decisionNote || data.reason || '',
        acceptedAmountXAF: data.acceptedAmountXAF == null ? (data.creditedAmountXAF == null ? null : Number(data.creditedAmountXAF)) : Number(data.acceptedAmountXAF),
        customerEmailSubject: data.customerEmailSubject || '',
        customerMessage: data.customerMessage || data.emailBody || '',
        customerEmailStatus: data.customerEmailStatus || data.emailStatus || '',
        adminAlertEmailStatus: data.adminAlertEmailStatus || '',
        createdAt: financeTimestampIso(createdRaw),
        processedAt: financeTimestampIso(data.processedAt || data.updatedAt || data.decidedAt),
        _createdAtMs: toMillis(createdRaw),
      };
    }).sort((a, b) => b._createdAtMs - a._createdAtMs);
    claims.forEach(claim => { delete claim._createdAtMs; });
    res.set('Cache-Control', 'no-store, private');
    return res.json({ success: true, claims });
  } catch (error) {
    console.error('[Admin finance] Réclamations AshTech:', error.stack || error.message);
    return res.status(500).json({ success: false, error: 'Impossible de charger les réclamations : ' + String(error.message || 'erreur Firestore').slice(0, 300) });
  }
});

function isValidRechargeClaimDocumentId(value) {
  const id = String(value || '').trim();
  return Boolean(id) && id.length <= 500 && id !== '.' && id !== '..' && !id.includes('/') && !id.includes(String.fromCharCode(0));
}

adminRouter.post('/finance/recharge-claims/:claimId/decision', async (req, res) => {
  const claimId = String(req.params.claimId || '').trim();
  const decision = String(req.body?.decision || '').trim().toLowerCase();
  const adminNote = String(req.body?.adminNote || '').trim().slice(0, 500);
  const amountXAF = Number(req.body?.amountXAF);
  const emailSubject = String(req.body?.emailSubject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 180);
  const customerEmailBody = String(req.body?.emailBody || '').trim().slice(0, 8000);
  const sendEmail = req.body?.sendEmail === true || (req.body?.sendEmail === undefined && Boolean(emailSubject && customerEmailBody));
  if (!isValidRechargeClaimDocumentId(claimId)) return res.status(400).json({ success: false, error: 'Identifiant de réclamation invalide.' });
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ success: false, error: 'Décision invalide.' });
  if (decision === 'approve' && (!Number.isFinite(amountXAF) || amountXAF <= 0 || amountXAF > 100000000)) return res.status(400).json({ success: false, error: 'Saisissez le montant exact à créditer en FCFA.' });
  if (decision === 'reject' && adminNote.length < 3) return res.status(400).json({ success: false, error: 'Indiquez le motif du refus (3 caractères minimum).' });
  if (sendEmail && decision === 'reject' && (!emailSubject || !customerEmailBody)) return res.status(400).json({ success: false, error: 'Renseignez l’objet et le contenu du message avant l’envoi.' });

  const claimRef = db.collection('ashtechpayRechargeClaims').doc(claimId);
  const adminActor = req.adminActor || { uid: 'admin-console', email: 'administration' };
  let auditCredit = null;
  try {
    const result = await db.runTransaction(async transaction => {
      const claimDoc = await transaction.get(claimRef);
      if (!claimDoc.exists) { const error = new Error('Réclamation introuvable. Actualisez la liste puis réessayez.'); error.statusCode = 404; throw error; }
      const claim = claimDoc.data() || {};
      const existingStatus = String(claim.status || claim.decision || 'pending').trim().toLowerCase();
      if (['approved', 'accepted', 'credited', 'validated', 'success', 'confirmed', 'rejected', 'declined', 'denied', 'refused'].includes(existingStatus)) {
        return {
          alreadyProcessed: true, status: existingStatus,
          acceptedAmountXAF: Number(claim.acceptedAmountXAF || claim.creditedAmountXAF || 0),
          emailSent: Boolean(claim.customerEmailStatus === 'sent'),
          emailStatus: claim.customerEmailStatus || 'not_sent',
        };
      }

      const userId = String(claim.userId || claim.uid || claim.customerId || '').trim();
      const userEmail = claim.userEmail || claim.email || null;
      const reference = String(claim.transactionReference || claim.reference || claim.paymentReference || claim.transactionId || claim.ashtechTransactionId || '').trim();
      if (decision === 'reject') {
        const now = admin.firestore.FieldValue.serverTimestamp();
        transaction.update(claimRef, {
          status: 'rejected', adminNote,
          processedAt: now, processedByUid: adminActor.uid,
          processedByEmail: String(adminActor.email || '').toLowerCase(),
          updatedAt: now,
        });
        return { alreadyProcessed: false, status: 'rejected', credited: false, userId, userEmail, reference };
      }

      if (!userId) { const error = new Error('Cette ancienne réclamation ne contient pas l’identifiant du compte client. Ouvrez la fiche client et vérifiez son compte avant de créditer.'); error.statusCode = 409; throw error; }
      if (!reference || reference.includes('/') || reference.length > 500) { const error = new Error('La référence de paiement est absente ou invalide.'); error.statusCode = 409; throw error; }
      const userRef = db.collection('users').doc(userId);
      const paymentRef = db.collection('ashtechpayTransactions').doc(reference);
      const creditIdentity = crypto.createHash('sha256').update('ashtech-support-credit|' + userId + '|' + reference).digest('hex');
      const creditMarkerRef = db.collection('ashtechpaySupportCredits').doc(creditIdentity);
      const logRef = db.collection('adminOperationLogs').doc('deposit_' + sha256Short('AshTech Pay|' + reference));
      const [userDoc, paymentDoc, creditMarkerDoc, logDoc] = await Promise.all([
        transaction.get(userRef), transaction.get(paymentRef),
        transaction.get(creditMarkerRef), transaction.get(logRef),
      ]);
      if (!userDoc.exists) { const error = new Error('Le compte client associé à cette réclamation est introuvable.'); error.statusCode = 404; throw error; }
      if (creditMarkerDoc.exists) {
        return { alreadyProcessed: true, alreadyCredited: true, status: 'approved', credited: false, userId, userEmail: userEmail || userDoc.data()?.email || null, reference };
      }
      const userData = userDoc.data() || {};
      const payment = paymentDoc.exists ? paymentDoc.data() || {} : {};
      const paymentOwner = String(payment.userId || payment.uid || payment.userUid || payment.customerId || '').trim();
      if (paymentDoc.exists && paymentOwner && paymentOwner !== userId) {
        const error = new Error('La recharge trouvée appartient à un autre compte client. Aucun crédit n’a été effectué.');
        error.statusCode = 409; throw error;
      }
      const paymentStatus = String(payment.status || '').trim().toUpperCase();
      if (paymentDoc.exists && (paymentStatus === 'CONFIRMED' || payment.creditedAt)) {
        const error = new Error('Cette référence est déjà marquée comme créditée dans l’historique AshTech. Pour éviter un double crédit, vérifiez le portefeuille du client avant toute autre opération.');
        error.statusCode = 409; throw error;
      }
      const logData = logDoc.exists ? logDoc.data() || {} : {};
      if (logDoc.exists && String(logData.status || '').toUpperCase() === 'CONFIRMED' && String(logData.userId || '') === userId) {
        const error = new Error('Une opération de crédit existe déjà pour cette référence. Aucun second crédit ne sera appliqué.');
        error.statusCode = 409; throw error;
      }
      const balance = readStoredXafBalance(userData.balance);
      if (!balance.valid) {
        const error = new Error('Le solde client n’a pas pu être interprété en FCFA (' + balance.error + '). Corrigez-le depuis la fiche client avant de réessayer.');
        error.statusCode = 409; throw error;
      }
      const balanceBefore = balance.value;
      const balanceAfter = normalizeXafAmount(balanceBefore + amountXAF);
      if (!Number.isFinite(balanceAfter) || balanceAfter < 0 || balanceAfter > Number.MAX_SAFE_INTEGER) { const error = new Error('Le solde après crédit dépasse la limite autorisée.'); error.statusCode = 400; throw error; }
      const now = admin.firestore.FieldValue.serverTimestamp();
      transaction.update(userRef, { balance: balanceAfter, updatedAt: now });
      if (paymentDoc.exists) {
        transaction.update(paymentRef, {
          status: 'CONFIRMED', creditedAmountXAF: amountXAF,
          creditedAt: now, dateConfirmed: now, balanceBeforeCredit: balanceBefore,
          balanceAfterCredit: balanceAfter, newBalanceAfterCredit: balanceAfter,
          creditSource: 'support_claim', supportClaimId: claimId,
        });
      } else {
        // Une ancienne référence sans document de transaction peut être créditée après
        // vérification manuelle de sa preuve par l'administrateur. On recrée l'historique.
        transaction.set(paymentRef, {
          reference, userId, provider: 'AshTech Pay',
          requestedAmount: claim.requestedAmount || amountXAF,
          requestedCurrency: claim.requestedCurrency || 'XAF',
          status: 'CONFIRMED', creditedAmountXAF: amountXAF,
          creditedAt: now, dateConfirmed: now,
          balanceBeforeCredit: balanceBefore, balanceAfterCredit: balanceAfter,
          newBalanceAfterCredit: balanceAfter, creditSource: 'support_claim',
          supportClaimId: claimId, createdAt: claim.createdAt || now, updatedAt: now,
        });
      }
      transaction.set(creditMarkerRef, {
        claimId, userId, reference, amountXAF, balanceBefore, balanceAfter,
        actorUid: adminActor.uid, actorEmail: String(adminActor.email || '').toLowerCase(),
        createdAt: now,
      });
      transaction.update(claimRef, {
        status: 'approved', acceptedAmountXAF: amountXAF, balanceBefore, balanceAfter,
        adminNote: adminNote || claim.adminNote || '',
        processedAt: now, processedByUid: adminActor.uid,
        processedByEmail: String(adminActor.email || '').toLowerCase(),
        updatedAt: now,
      });
      transaction.set(logRef, {
        type: 'deposit_credit', category: 'recharge', action: 'Recharge créditée après réclamation',
        userId, amountXAF, provider: 'AshTech Pay', transactionId: reference, status: 'CONFIRMED',
        balanceBefore, balanceAfter, source: 'ashtechpay-support-claim', supportClaimId: claimId,
        actorUid: adminActor.uid, actorEmail: String(adminActor.email || '').toLowerCase(), createdAt: now,
      }, { merge: true });
      auditCredit = { userId, reference, balanceBefore, balanceAfter };
      return {
        alreadyProcessed: false, status: 'approved', credited: true,
        acceptedAmountXAF: amountXAF, newBalance: balanceAfter,
        userId, userEmail: userEmail || userData.email || null, userName: userData.displayName || userData.username || userData.name || 'Client', reference, originalAmount: Number(claim.requestedAmount || payment.requestedAmount || 0), currency: String(claim.requestedCurrency || payment.requestedCurrency || payment.currency || 'XAF').toUpperCase(),
      };
    });

    if (result.credited && auditCredit) {
      // Le solde est déjà validé ; les agrégats quotidiens ne doivent jamais annuler
      // le retour de succès d'un crédit réellement enregistré.
      await recordDailyDepositCredit(auditCredit.userId, amountXAF, 'AshTech Pay', auditCredit.reference, auditCredit.balanceBefore, auditCredit.balanceAfter)
        .catch(error => console.warn('[Admin finance] Agrégat journalier non actualisé:', error.message));
      await bumpDailyCounter('deposits').catch(error => console.warn('[Admin finance] Compteur recharge:', error.message));
    }
    let emailSent = Boolean(result.emailSent);
    let emailError = null;
    if (!result.alreadyProcessed && sendEmail) {
      let recipient = result.userEmail || null;
      if (!recipient && result.userId) {
        const userDoc = await db.collection('users').doc(result.userId).get().catch(() => null);
        recipient = userDoc && userDoc.exists ? (userDoc.data()?.email || null) : null;
      }
      const emailResult = decision === 'approve'
        ? await sendRechargeEmail({
            email: recipient, username: result.userName || 'Client',
            amountXAF, originalAmount: result.originalAmount, currency: result.currency,
            newBalance: result.newBalance, method: 'AshTech Pay', transactionId: result.reference,
          }).catch(error => ({ success: false, error: error.message || 'Échec de l’envoi du courriel.' }))
        : await sendRechargeClaimDecisionEmail({
            email: recipient, decision, subject: emailSubject, bodyText: customerEmailBody,
            adminNote, amountXAF: 0, newBalance: result.newBalance, reference: result.reference,
          }).catch(error => ({ success: false, error: error.message || 'Échec de l’envoi du courriel.' }));
      emailSent = Boolean(emailResult && emailResult.success);
      emailError = emailSent ? null : String(emailResult && emailResult.error || 'Le fournisseur e-mail n’a pas confirmé l’envoi.');
      await claimRef.set({
        customerEmailSubject: emailSubject, customerMessage: customerEmailBody,
        customerEmailStatus: emailSent ? 'sent' : 'failed',
        customerEmailId: emailResult && emailResult.id || null,
        customerEmailError: emailError,
        customerEmailSentAt: emailSent ? admin.firestore.FieldValue.serverTimestamp() : null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true }).catch(saveError => console.warn('[Admin finance] État du courriel non enregistré:', saveError.message));
    }
    res.set('Cache-Control', 'no-store, private');
    return res.json({ success: true, ...result, credited: Boolean(result.credited), emailSent, emailError });
  } catch (error) {
    console.error('[Admin finance] Décision réclamation ' + claimId + ':', error.stack || error.message);
    return res.status(error.statusCode || 500).json({
      success: false, error: String(error.message || 'Erreur inconnue pendant le traitement de la réclamation.').slice(0, 450),
    });
  }
});

adminRouter.post('/finance/recharge-claims/:claimId/email', async (req, res) => {
  const claimId = String(req.params.claimId || '').trim();
  const amountParsed = readStoredXafBalance(req.body?.amountXAF);
  const amountFromRequest = amountParsed.valid ? amountParsed.value : NaN;
  if (!isValidRechargeClaimDocumentId(claimId)) return res.status(400).json({success:false,error:'Identifiant de réclamation invalide.'});
  const claimRef = db.collection('ashtechpayRechargeClaims').doc(claimId);
  const adminActor = req.adminActor || {uid:'admin-console',email:'administration'};
  try {
    const claimDoc = await claimRef.get();
    if (!claimDoc.exists) return res.status(404).json({success:false,error:'Réclamation introuvable.'});
    const claim = claimDoc.data() || {};
    const claimStatus = String(claim.status || claim.decision || 'pending').trim().toLowerCase();
    if (['rejected','declined','denied','refused'].includes(claimStatus)) {
      return res.status(409).json({success:false,error:'Cette réclamation a déjà été refusée.'});
    }
    const userId = String(claim.userId || claim.uid || claim.customerId || claim.user_id || claim.userID || claim.customerUid || claim.clientId || '').trim();
    if (!userId) return res.status(409).json({success:false,error:'Identifiant du compte client manquant dans cette réclamation.'});
    const userDoc = await db.collection('users').doc(userId).get();
    if (!userDoc.exists) return res.status(404).json({success:false,error:'Le compte client associé à cette réclamation est introuvable.'});
    const userData = userDoc.data() || {};
    const recipient = String(claim.userEmail || claim.email || userData.email || '').trim();
    if (!recipient) return res.status(409).json({success:false,error:'Aucune adresse e-mail n’est enregistrée pour ce client.'});
    const amountXAF = Number.isFinite(amountFromRequest) && amountFromRequest > 0
      ? amountFromRequest
      : Number(claim.acceptedAmountXAF ?? claim.creditedAmountXAF ?? claim.requestedAmount ?? claim.amount ?? 0);
    if (!Number.isFinite(amountXAF) || amountXAF <= 0 || amountXAF > 100000000) {
      return res.status(400).json({success:false,error:'Indiquez le montant réellement crédité en FCFA (entier ou décimal).'});
    }
    const storedBalance = readStoredXafBalance(userData.balance);
    const reference = String(claim.transactionReference || claim.reference || claim.paymentReference || claim.transactionId || claim.ashtechTransactionId || '').trim();
    const username = userData.displayName || userData.username || userData.name || claim.userName || claim.customerName || recipient.split('@')[0] || 'Client';
    const originalAmount = Number(claim.requestedAmount ?? claim.amount ?? amountXAF);
    const currency = String(claim.requestedCurrency || claim.currency || 'XAF').toUpperCase();

    // Reuse the exact standard recharge-confirmation template; do not change users.balance here.
    const emailResult = await sendRechargeEmail({
      email:recipient, username, amountXAF,
      originalAmount:Number.isFinite(originalAmount) ? originalAmount : amountXAF,
      currency, newBalance:storedBalance.valid ? storedBalance.value : null,
      method:'AshTech Pay', transactionId:reference
    }).catch(error => ({success:false,error:error.message || 'Échec de l’envoi du courriel de recharge.'}));

    if (!emailResult || !emailResult.success) {
      const message = String(emailResult && emailResult.error || 'Le service e-mail n’a pas confirmé l’envoi.');
      await claimRef.set({
        customerEmailStatus:'failed', customerEmailError:message,
        updatedAt:admin.firestore.FieldValue.serverTimestamp()
      }, {merge:true}).catch(saveError => console.warn('[Admin finance] État e-mail non enregistré:',saveError.message));
      return res.status(502).json({success:false,error:message});
    }

    const alreadyApproved = ['approved','accepted','credited','validated','success','confirmed','processed','completed','treated','resolved','done','closed'].includes(claimStatus);
    const now = admin.firestore.FieldValue.serverTimestamp();
    await claimRef.set({
      ...(alreadyApproved ? {} : {
        status:'approved',
        acceptedAmountXAF:amountXAF,
        externalCreditConfirmed:true,
        creditHandling:'manual_external_confirmation',
        adminNote:claim.adminNote || 'Crédit confirmé par l’administration en dehors de cette action.',
        processedAt:now,
        processedByUid:adminActor.uid,
        processedByEmail:String(adminActor.email || '').toLowerCase()
      }),
      customerEmailSubject:'Recharge confirmée — ' + amountXAF.toLocaleString('fr-FR',{maximumFractionDigits:8}) + ' FCFA crédités',
      customerMessage:'E-mail standard de confirmation de recharge.',
      customerEmailStatus:'sent',
      customerEmailId:emailResult.id || null,
      customerEmailError:null,
      customerEmailSentAt:now,
      updatedAt:now
    }, {merge:true});

    res.set('Cache-Control','no-store, private');
    return res.json({success:true,emailSent:true,status:'approved',balanceChanged:false,userEmail:recipient});
  } catch (error) {
    console.error('[Admin finance] Confirmation de recharge par e-mail ' + claimId + ':', error.stack || error.message);
    return res.status(error.statusCode || 500).json({success:false,error:String(error.message || 'Échec de l’envoi de la confirmation.').slice(0,450)});
  }
});

// Compteurs des éléments créés depuis la dernière consultation de chaque section admin.
adminRouter.get('/activity-badges', async (req, res) => {
  const nowMs = Date.now();
  const localNow = new Date(nowMs + 60 * 60 * 1000);
  const todayStartMs = Date.UTC(
    localNow.getUTCFullYear(),
    localNow.getUTCMonth(),
    localNow.getUTCDate()
  ) - 60 * 60 * 1000;

  const sinceBySection = {};
  for (const section of ['finances','orders','deposits','claims','customers','stores','gifts']) {
    const supplied = Number(req.query['since_' + section]);
    sinceBySection[section] = Number.isFinite(supplied) && supplied > 0
      ? Math.min(supplied, nowMs)
      : todayStartMs;
  }

  async function countCollectionSince(collectionName, sinceMs) {
    try {
      const dateField = await detectDateField(collectionName);
      const dateTypes = await getCollectionDateTypes(collectionName, dateField);
      const queries = buildDateRangeQueries(
        db.collection(collectionName),
        dateField,
        new Date(sinceMs),
        new Date(nowMs),
        dateTypes
      );

      const counts = await Promise.all(queries.map(async ({ query }) => {
        try {
          const aggregate = await query.count().get();
          return Number(aggregate.data()?.count || 0);
        } catch (aggregateError) {
          // Repli pour les environnements Firestore qui ne supportent pas count().
          const snapshot = await query.get();
          return snapshot.size || 0;
        }
      }));
      return counts.reduce((total, count) => total + count, 0);
    } catch (error) {
      console.warn('[Admin activity badges] ' + collectionName + ':', error.message);
      return 0;
    }
  }

  async function countCollectionsSince(collectionNames, sinceMs) {
    const counts = await Promise.all(
      [...new Set(collectionNames)].map(name => countCollectionSince(name, sinceMs))
    );
    return counts.reduce((total, count) => total + count, 0);
  }

  try {
    const depositCollections = [...PAYMENT_COLLECTIONS, 'ashtechpayTransactions'];
    const [
      finances,
      orders,
      deposits,
      claims,
      customers,
      stores,
      gifts,
    ] = await Promise.all([
      countCollectionSince('adminOperationLogs', sinceBySection.finances),
      countCollectionsSince(ADMIN_ORDER_COLLECTIONS, sinceBySection.orders),
      countCollectionsSince(depositCollections, sinceBySection.deposits),
      countCollectionSince('ashtechpayRechargeClaims', sinceBySection.claims),
      countCollectionSince('users', sinceBySection.customers),
      countCollectionSince('stores', sinceBySection.stores),
      countCollectionSince('welcomeGiftClaims', sinceBySection.gifts),
    ]);

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    return res.json({
      success: true,
      counts: { finances, orders, deposits, claims, customers, stores, gifts },
      serverTime: nowMs,
    });
  } catch (error) {
    console.error('[Admin activity badges] Compteurs indisponibles:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Impossible de charger les nouveaux éléments du menu.',
    });
  }
});

adminRouter.get('/finance/users/:userId/audit',async(req,res)=>{
 const userId=String(req.params.userId||'').trim();
 if(!userId)return res.status(400).json({success:false,error:'Utilisateur invalide.'});
 try{
  const userDoc=await db.collection('users').doc(userId).get();
  if(!userDoc.exists)return res.status(404).json({success:false,error:'Utilisateur introuvable.'});
  const userData=userDoc.data()||{};
  const storedBalance=readStoredXafBalance(userData.balance);
  const sources=[
   {name:'paymentTransactions',provider:'NelsiusPay'},{name:'ashtechpayTransactions',provider:'AshTech Pay'},
   {name:'fapshiTransactions',provider:'Fapshi'},{name:'transactions',provider:'Swychr'},
   {name:'recharges',provider:'Recharge'},{name:'rechargements',provider:'Rechargement'},{name:'payments',provider:'Paiement'}
  ];
  const readSource=async source=>{
   const ref=db.collection(source.name);
   try{return {source:source.name,snapshot:await ref.where('userId','==',userId).orderBy('createdAt','desc').limit(8).get(),unordered:false};}
   catch(_){try{return {source:source.name,snapshot:await ref.where('userId','==',userId).limit(8).get(),unordered:true};}
    catch(error){console.warn('[Admin finance] '+source.name+': '+error.message);return {source:source.name,snapshot:null,unordered:true};}}
  };
  const readLogs=async()=>{
   const ref=db.collection('adminOperationLogs').where('userId','==',userId);
   try{return {snapshot:await ref.orderBy('createdAt','desc').limit(100).get(),ordered:true};}
   catch(_){return {snapshot:await ref.limit(100).get(),ordered:false};}
  };
  const [logResult,...sourceResults]=await Promise.all([readLogs(),...sources.map(readSource)]);
  const operationSnapshot=logResult.snapshot;
  const operations=operationSnapshot.docs.map(doc=>{
   const d=doc.data()||{};
   return {id:doc.id,type:d.type||'operation',category:d.category||'autre',action:d.action||'Opération',
    amountXAF:Number(d.amountXAF||0),signedAmountXAF:d.signedAmountXAF==null?null:Number(d.signedAmountXAF),
    balanceBefore:d.balanceBefore==null?null:Number(d.balanceBefore),balanceAfter:d.balanceAfter==null?null:Number(d.balanceAfter),
    reason:d.reason?String(d.reason).slice(0,500):null,provider:d.provider||null,transactionId:d.transactionId||null,
    status:d.status||null,source:d.source||null,createdAt:financeTimestampIso(d.createdAt),createdAtMs:getTimestampMs(d.createdAt)};
  }).sort((a,b)=>b.createdAtMs-a.createdAtMs);
  const logByTransaction=new Map();
  operations.forEach(e=>{if(e.transactionId&&!logByTransaction.has(String(e.transactionId)))logByTransaction.set(String(e.transactionId),e);});
  const deposits=[];
  sourceResults.forEach((result,i)=>{
   if(!result.snapshot)return;
   const source=sources[i];
   result.snapshot.docs.forEach(doc=>{
    const d=doc.data()||{};
    if(source.name==='transactions'){
     const kind=String(d.type||d.label||'').toLowerCase();
     if(!kind.includes('recharge')&&!kind.includes('top up'))return;
    }
    if(source.name==='fapshiTransactions'&&String(d.type||'').toLowerCase().includes('transfert'))return;
    const reference=String(d.reference||d.transId||d.fapshiTransId||d.transactionId||d.transaction_id||doc.id);
    const log=logByTransaction.get(reference)||logByTransaction.get(doc.id)||null;
    const requested=Number(d.requestedAmount??d.amount??d.amountXAF??d.amountConfirmed??d.total??0)||0;
    const creditedRaw=d.creditedAmountXAF??d.amountConfirmed??d.amountCreditedXAF??d.amountXAF??null;
    const created=d.createdAt||d.dateInitiated||d.created_at||d.dateCreated||d.timestamp||d.date||null;
    const credited=d.creditedAt||d.dateConfirmed||d.completedAt||d.paidAt||null;
    const checked=d.lastChecked||d.lastVerifiedAt||d.verifiedAt||d.dateChecked||d.checkedAt||null;
    const status=financeDepositStatus(d.status||d.paymentStatus||d.state);
    const isCredited=Boolean(log?.type==='deposit_credit'||credited||status==='CONFIRMED');
    deposits.push({
     id:doc.id,source:source.name,provider:d.provider||d.paymentProvider||source.provider,reference,status,
     requestedAmount:requested,requestedCurrency:d.requestedCurrency||d.currency||d.devise||'XAF',
     creditedAmountXAF:creditedRaw==null?(isCredited?requested:null):Number(creditedRaw),isCredited,
     createdAt:financeTimestampIso(created),createdAtMs:getTimestampMs(created),
     creditedAt:financeTimestampIso(credited||log?.createdAt),lastCheckedAt:financeTimestampIso(checked),
     verifiedBy:d.verifiedBy||log?.source||null,
     balanceBefore:log?.balanceBefore??(d.balanceBeforeCredit==null?null:Number(d.balanceBeforeCredit)),
     balanceAfter:log?.balanceAfter??(d.balanceAfterCredit==null?(d.newBalanceAfterCredit==null?null:Number(d.newBalanceAfterCredit)):Number(d.balanceAfterCredit)),
     failureReason:d.failureReason||d.error||d.message||null,queryOrdered:!result.unordered
    });
   });
  });
  deposits.sort((a,b)=>b.createdAtMs-a.createdAtMs);
  const uniqueDeposits=[];const seen=new Set();
  deposits.forEach(d=>{const key=d.source+'|'+d.id;if(seen.has(key))return;seen.add(key);uniqueDeposits.push(d);});
  const lastDeposit=operations.find(e=>e.type==='deposit_credit'&&String(e.status||'').toUpperCase()==='CONFIRMED'&&e.balanceAfter!==null)||null;
  const reconciliation={hasBaseline:Boolean(lastDeposit),actualBalance:storedBalance.valid?storedBalance.value:null};
  if(lastDeposit){
   reconciliation.lastDepositAt=lastDeposit.createdAt;
   reconciliation.balanceBeforeDeposit=lastDeposit.balanceBefore;
   reconciliation.balanceAfterDeposit=lastDeposit.balanceAfter;
   reconciliation.traceableSpend=0;reconciliation.traceableOrderCount=0;
   reconciliation.traceableRefunds=0;reconciliation.traceableAdminDelta=0;
   let expected=Number(lastDeposit.balanceAfter);
   operations.filter(e=>e.createdAtMs>lastDeposit.createdAtMs).sort((a,b)=>a.createdAtMs-b.createdAtMs).forEach(e=>{
    if(e.type==='order_debit'){reconciliation.traceableSpend+=e.amountXAF;reconciliation.traceableOrderCount++;expected-=e.amountXAF;}
    else if(e.type==='order_refund'){reconciliation.traceableRefunds+=e.amountXAF;expected+=e.amountXAF;}
    else if(e.type==='admin_balance_adjustment'||e.type==='referral_transfer'){
     const delta=e.signedAmountXAF==null?Number(e.balanceAfter||0)-Number(e.balanceBefore||0):e.signedAmountXAF;
     reconciliation.traceableAdminDelta+=delta;expected+=delta;
    }else if(e.type==='deposit_credit')expected+=e.amountXAF;
   });
   reconciliation.expectedBalanceByLogs=expected;reconciliation.difference=reconciliation.actualBalance===null?null:reconciliation.actualBalance-expected;
  }
  reconciliation.limitedToLatest100Events=operationSnapshot.size>=100;
  reconciliation.operationsOrdered=logResult.ordered;
  res.set('Cache-Control','no-store, private');
  return res.json({success:true,user:{id:userDoc.id,name:userData.displayName||userData.username||userData.name||'Utilisateur',email:userData.email||null,balance:storedBalance.valid?storedBalance.value:null,balanceIssue:storedBalance.valid?null:storedBalance.error},
   deposits:uniqueDeposits.slice(0,30),operations:operations.slice(0,40),reconciliation,operationLogCount:operationSnapshot.size,
   unavailableDepositSources:sourceResults.filter(x=>!x.snapshot).map(x=>x.source)});
 }catch(error){
  console.error('[Admin finance] Audit:',error.message);
  return res.status(500).json({success:false,error:'Impossible de charger le suivi financier de cet utilisateur.'});
 }
});
app.get('/api/wallet/admin-adjustments',checkAuth,async(req,res)=>{
 try{
  const snapshot=await db.collection('adminOperationLogs')
    .where('userId','==',req.user.uid)
    .where('type','==','admin_balance_adjustment')
    .limit(20).get();
  const activities=snapshot.docs.map(doc=>({id:doc.id,...(doc.data()||{})}))
   .filter(x=>x.type==='admin_balance_adjustment')
   .map(x=>({id:x.id,signedAmountXAF:Number(x.signedAmountXAF||0),reason:String(x.reason||'').slice(0,500),
    balanceBefore:x.balanceBefore==null?null:Number(x.balanceBefore),balanceAfter:x.balanceAfter==null?null:Number(x.balanceAfter),
    createdAtMs:getTimestampMs(x.createdAt)})).sort((a,b)=>b.createdAtMs-a.createdAtMs).slice(0,20);
  res.set('Cache-Control','no-store, private');
  return res.json({success:true,activities});
 }catch(error){
  console.error('[Wallet] Admin adjustments:',error.message);
  return res.status(500).json({success:false,error:'Impossible de charger les ajustements administrateur.'});
 }
});

app.use('/api/admin', adminRouter);

try {
  const createPublicRouter = require('./server.js');
  const publicRouter = createPublicRouter({
    db,
    admin,
    callMTP,
    callExo,
    callAfriqueBoost,

    detectPlatformName,
    MTP_USD_TO_XAF,
    MTP_MULTIPLIER,
    EXO_USD_TO_XAF,
    EXO_MULTIPLIER,
    AFB_MULTIPLIER,

  });
  app.use('/api/v1', publicRouter);
  console.log('✅ Routeur API publique monté sur /api/v1 (codes opaques, sources multiples)');
} catch (err) {
  console.error('❌ Erreur chargement routeur public :', err.message);
}

app.post('/api/partenariat', async (req, res) => {
  try {
    const { name, email, whatsapp, type, message } = req.body || {};

    if (!name || !email || !whatsapp || !type || !message) {
      return res.status(400).json({ success: false, error: 'Tous les champs sont requis.' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, error: 'Adresse email invalide.' });
    }

    const cleanName     = String(name).trim().slice(0, 120);
    const cleanEmail    = String(email).trim().toLowerCase().slice(0, 120);
    const cleanWhatsapp = String(whatsapp).trim().slice(0, 30);
    const cleanType     = String(type).trim().slice(0, 100);
    const cleanMessage  = String(message).trim().slice(0, 3000);

    if (cleanMessage.length < 20) {
      return res.status(400).json({ success: false, error: 'Merci de détailler davantage votre projet (20 caractères minimum).' });
    }

    const ip = getClientIp(req);
    const ipHash = sha256Short('partner:' + ip);
    const rateRef = db.collection('partnerRequestRateLimits').doc(ipHash);
    const rateDoc = await rateRef.get();
    const lastAt = rateDoc.exists ? getTimestampMs(rateDoc.data().lastAt) : 0;
    if (Date.now() - lastAt < 60 * 1000) {
      return res.status(429).json({
        success: false,
        error: 'Veuillez patienter une minute avant d\'envoyer une nouvelle candidature.',
      });
    }

    const docRef = await db.collection('partnerRequests').add({
      name: cleanName,
      email: cleanEmail,
      whatsapp: cleanWhatsapp,
      type: cleanType,
      message: cleanMessage,
      status: 'new',
      ipHash,
      userAgent: (req.headers['user-agent'] || '').slice(0, 200),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await rateRef.set({ lastAt: admin.firestore.FieldValue.serverTimestamp() });

    let emailSent = false;
    try {
      await sendPartnershipEmail({
        name: cleanName,
        email: cleanEmail,
        whatsapp: cleanWhatsapp,
        type: cleanType,
        message: cleanMessage,
        requestId: docRef.id,
      });
      emailSent = true;
    } catch (emailErr) {
      console.error('❌ Erreur envoi email partenariat:', emailErr.message);
    }

    console.log(`📥 Nouvelle candidature partenariat [${docRef.id}] — ${cleanName} (${cleanType}) — email ${emailSent ? 'envoyé' : 'échoué'}`);

    res.json({ success: true, requestId: docRef.id });
  } catch (error) {
    console.error('Erreur /api/partenariat:', error);
    res.status(500).json({ success: false, error: 'Erreur lors du traitement de la candidature. Veuillez réessayer.' });
  }
});

app.use((req, res) => res.status(404).json({ success: false, error: `Route non trouvée : ${req.method} ${req.path}` }));
app.use((err, req, res, next) => {
  res.status(500).json({ success: false, error: err.message || 'Erreur interne.' });
});

module.exports = app;
