const { db, admin } = require('./_firebase');
const crypto = require('crypto');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const { transactionId } = req.query;

  if (!transactionId) {
    return res.status(400).json({ error: 'ID de transaction manquant' });
  }

  try {
    console.log(`\n=== ÉTAPE 1 : DÉBUT DE LA VÉRIFICATION POUR ${transactionId} ===`);

    // 1. AUTHENTIFICATION CHEZ LE PARTENAIRE
    const authRes = await fetch('https://api.accountpe.com/api/payin/admin/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: process.env.ACCOUNTPE_USERNAME,
        password: process.env.ACCOUNTPE_PASSWORD
      })
    });

    const authData = await authRes.json();
    if (!authData.token) {
      throw new Error("Échec authentification Swychr : Token introuvable");
    }

    // 2. VÉRIFICATION DU STATUT DU PAIEMENT
    const statusRes = await fetch('https://api.accountpe.com/api/payin/payment_link_status', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authData.token}`
      },
      body: JSON.stringify({
        transaction_id: transactionId
      })
    });

    const textResponse = await statusRes.text();
    let statusData;
    try {
      statusData = JSON.parse(textResponse);
    } catch (e) {
      throw new Error("Réponse API Swychr invalide (non JSON)");
    }

    // 3. ANALYSE DU STATUT
    const attributes = statusData?.data?.data?.attributes || statusData?.data?.attributes || {};
    const realPartnerStatus = attributes.status || "inconnu";
    const rawStatus = String(realPartnerStatus).toLowerCase().trim();
    
    console.log(`📊 Statut brut opérateur : "${rawStatus}"`);

    const statusSucces = ["1", "success", "completed", "terminé", "succès", "reussi", "successful", "paid"];
    const statusEchec = ["-1", "2", "failed", "echec", "annulé", "cancelled", "rejected", "error"];
    
    let interpretedStatus = "pending";
    if (statusSucces.includes(rawStatus)) {
      interpretedStatus = "success";
    } else if (statusEchec.includes(rawStatus)) {
      interpretedStatus = "failed";
    }

    // 4. TRANSACTION FIREBASE
    const txRef = db.collection('transactions').doc(transactionId);
    
    const result = await db.runTransaction(async (transaction) => {
      // --- PHASE DE LECTURE (GET) ---
      const txDoc = await transaction.get(txRef);
      if (!txDoc.exists) {
        throw new Error(`Transaction ${transactionId} introuvable dans Firebase`);
      }
      
      const txData = txDoc.data();

      if (txData.status === 'completed') {
        return { finalStatus: 'success', message: 'Déjà crédité' };
      }

      if (interpretedStatus === 'success') {
        const amountToAdd = Number(txData.amountXAF || 0);
        if (!Number.isSafeInteger(amountToAdd) || amountToAdd <= 0) throw new Error('Montant de recharge invalide.');
        const isStoreRecharge = txData.isStoreRecharge === true && !!txData.storeId && !!txData.email;
        let balanceBefore = 0;
        let balanceAfter = 0;
        if (isStoreRecharge) {
          const storeRef = db.collection('stores').doc(String(txData.storeId));
          const customerEmail = String(txData.customerEmail || txData.email).trim();
          const customerRef = storeRef.collection('customers').doc(customerEmail);
          const [storeDoc, customerDoc] = await Promise.all([transaction.get(storeRef), transaction.get(customerRef)]);
          if (!storeDoc.exists) throw new Error('Boutique liée à la recharge introuvable.');
          const store = storeDoc.data() || {};
          const ownerId = String(store.ownerId || store.userId || store.uid || store.createdBy || store.ownerUid || '');
          if (ownerId && ownerId !== String(txData.userId || '')) throw new Error('Le propriétaire de la boutique ne correspond pas.');
          balanceBefore = customerDoc.exists ? Number(customerDoc.data().balance || 0) : 0;
          balanceAfter = balanceBefore + amountToAdd;
          transaction.set(customerRef, { email: customerEmail, balance: balanceAfter, lastRechargeAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
          transaction.update(storeRef, {
            'analytics.totalRechargesXAF': admin.firestore.FieldValue.increment(amountToAdd),
            'analytics.rechargeCount': admin.firestore.FieldValue.increment(1),
            'analytics.lastRechargeAt': admin.firestore.FieldValue.serverTimestamp(),
          });
        } else if (txData.userId) {
          const userRef = db.collection('users').doc(txData.userId);
          const userDoc = await transaction.get(userRef);
          balanceBefore = userDoc.exists ? Number(userDoc.data().balance || 0) : 0;
          balanceAfter = balanceBefore + amountToAdd;
          if (userDoc.exists) transaction.set(userRef, { balance: balanceAfter }, { merge: true });
          else transaction.set(userRef, { balance: balanceAfter }, { merge: true });
        }
        transaction.update(txRef, {
          status: 'completed',
          verifiedBy: 'api_direct_check_success',
          paidAt: new Date().toISOString(),
          creditedAt: admin.firestore.FieldValue.serverTimestamp(),
          balanceBeforeCredit: balanceBefore,
          balanceAfterCredit: balanceAfter,
          creditedWalletType: isStoreRecharge ? 'store_customer' : 'platform',
        });
        const logId = 'deposit_swychr_' + crypto.createHash('sha256').update(String(transactionId)).digest('hex');
        transaction.set(db.collection('adminOperationLogs').doc(logId), {
          type: 'deposit_credit', category: 'recharge',
          action: isStoreRecharge ? 'Recharge boutique Swychr créditée' : 'Recharge Swychr créditée',
          userId: txData.userId || null, amountXAF: amountToAdd, provider: 'Swychr',
          transactionId: String(transactionId), status: 'CONFIRMED',
          balanceBefore, balanceAfter, source: 'swychr-status-check',
          isStoreRecharge, storeId: isStoreRecharge ? txData.storeId : null,
          storeName: isStoreRecharge ? txData.storeName || null : null,
          storeOwnerId: isStoreRecharge ? txData.userId : null,
          customerEmail: isStoreRecharge ? String(txData.customerEmail || txData.email).trim() : null,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        console.log('💰 SUCCÈS : Solde mis à jour avec succès !');
        return { finalStatus: 'success', message: 'Solde mis à jour avec succès' };
      } else if (interpretedStatus === 'failed') {
        transaction.update(txRef, { status: 'failed', verifiedBy: 'api_direct_check_failed' });
        return { finalStatus: 'failed', message: 'Paiement échoué ou annulé' };
      }

      return { finalStatus: 'pending', message: 'Toujours en attente chez l\'opérateur' };
    });

    return res.status(200).json(result);

  } catch (error) {
    console.error('💥 ERREUR INTERCEPTEUR 500 :', error.message);
    return res.status(500).json({ error: error.message, finalStatus: 'error' });
  }
};
        
