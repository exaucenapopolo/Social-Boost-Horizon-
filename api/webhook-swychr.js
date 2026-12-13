const { db, admin } = require('./_firebase');
const crypto = require('crypto');
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).send('Méthode non autorisée');
  try {
    const payload = req.body || {};
    const attributes = payload?.data?.data?.attributes || payload?.data?.attributes || payload;
    if (!attributes) return res.status(400).send('Payload invalide');
    const rawStatus = String(attributes.status || 'inconnu').toLowerCase().trim();
    const transactionId = String(attributes.transaction_id || '').trim();
    if (!transactionId) return res.status(200).send('Identifiant transaction absent.');
    const successStatuses = ['success','completed','terminé','succès','reussi','1','successful','paid','ok'];
    if (!successStatuses.includes(rawStatus)) return res.status(200).send('Webhook reçu.');
    const txRef = db.collection('transactions').doc(transactionId);
    let credited = false;
    await db.runTransaction(async transaction => {
      const txDoc = await transaction.get(txRef);
      if (!txDoc.exists) return;
      const txData = txDoc.data() || {};
      if (String(txData.status || '').toLowerCase() === 'completed' || txData.creditedAt) return;
      const userId = String(txData.userId || '').trim();
      const amountXAF = Number(txData.amountXAF || txData.creditedAmountXAF || 0);
      if (!userId || !Number.isSafeInteger(amountXAF) || amountXAF <= 0) throw new Error('Données de crédit SWYCHR invalides.');
      const userRef = db.collection('users').doc(userId);
      const userDoc = await transaction.get(userRef);
      const balanceBefore = userDoc.exists ? Number(userDoc.data().balance || 0) : 0;
      const balanceAfter = balanceBefore + amountXAF;
      if (!Number.isSafeInteger(balanceAfter) || balanceAfter < 0) throw new Error('Solde utilisateur invalide.');
      if (userDoc.exists) transaction.update(userRef, { balance: balanceAfter });
      else transaction.set(userRef, { balance: balanceAfter }, { merge: true });
      transaction.update(txRef, {
        status: 'completed', paidAt: admin.firestore.FieldValue.serverTimestamp(),
        creditedAt: admin.firestore.FieldValue.serverTimestamp(),
        balanceBeforeCredit: balanceBefore, balanceAfterCredit: balanceAfter, verifiedBy: 'swychr_webhook'
      });
      const logId = 'deposit_swychr_' + crypto.createHash('sha256').update(transactionId).digest('hex');
      transaction.set(db.collection('adminOperationLogs').doc(logId), {
        type: 'deposit_credit', category: 'recharge', action: 'Recharge Swychr créditée',
        userId, amountXAF, provider: 'Swychr', transactionId, status: 'CONFIRMED',
        balanceBefore, balanceAfter, source: 'swychr-webhook',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      credited = true;
    });
    console.log(credited ? 'Recharge SWYCHR ' + transactionId + ' créditée.' : 'Transaction SWYCHR déjà traitée ou introuvable : ' + transactionId);
    return res.status(200).send('Webhook reçu et traité');
  } catch (error) {
    console.error('Erreur critique webhook SWYCHR:', error.message);
    return res.status(500).send('Erreur interne');
  }
};
