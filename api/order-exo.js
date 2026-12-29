// api/order-exo.js

import admin from 'firebase-admin';

if (!admin.apps.length) {
    admin.initializeApp({
        credential: admin.credential.cert({
            projectId: process.env.FIREBASE_PROJECT_ID,
            clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
            privateKey: process.env.FIREBASE_PRIVATE_KEY ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n') : '',
        })
    });
}

const db = admin.firestore();

function detectPlatform(serviceName, link) {
    const nameLower = (serviceName || '').toLowerCase();
    const linkLower = (link || '').toLowerCase();
    
    if (nameLower.includes('facebook') || linkLower.includes('facebook.com') || linkLower.includes('fb.')) return 'Facebook';
    if (nameLower.includes('instagram') || linkLower.includes('instagram.com')) return 'Instagram';
    if (nameLower.includes('tiktok') || linkLower.includes('tiktok.com')) return 'TikTok';
    if (nameLower.includes('twitter') || nameLower.includes(' x ') || linkLower.includes('twitter.com') || linkLower.includes('x.com')) return 'X (Twitter)';
    if (nameLower.includes('youtube') || linkLower.includes('youtube.com') || linkLower.includes('youtu.be')) return 'YouTube';
    if (nameLower.includes('telegram') || linkLower.includes('t.me')) return 'Telegram';
    if (nameLower.includes('spotify') || linkLower.includes('spotify.com')) return 'Spotify';
    if (nameLower.includes('linkedin') || linkLower.includes('linkedin.com')) return 'LinkedIn';
    if (nameLower.includes('twitch') || linkLower.includes('twitch.tv')) return 'Twitch';
    
    return 'Autre'; 
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, error: 'Méthode non autorisée' });
    }

    try {
        const isResellerOrder = Boolean(req.body?.isResellerOrder);
        const availabilityKey = isResellerOrder ? 'order_reseller' : 'order_standard';
        const availabilityDoc = await db.collection('platformSettings').doc('availability').get();
        const availabilityItems = availabilityDoc.exists ? (availabilityDoc.data()?.items || {}) : {};
        const availabilityItem = availabilityItems[availabilityKey];
        if (availabilityItem?.enabled === false) {
            return res.status(503).json({
                success: false,
                unavailable: true,
                error: availabilityItem.message || 'Ce parcours de commande est temporairement en maintenance.'
            });
        }

        const { exoServiceId, link, quantity, comments, contactType, contact, isGuest, storeId, customerEmail } = req.body;
        let uid;
        let orderedFromStore = null;
        let storeMargin = 0; 

        const authHeader = req.headers.authorization;

        // ==========================================
        // 1. LOGIQUE PRINCIPALE
        // ==========================================
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.split('Bearer ')[1];
            try {
                const decodedToken = await admin.auth().verifyIdToken(token);
                uid = decodedToken.uid;
            } catch (authError) {
                return res.status(401).json({ success: false, error: 'Token invalide ou expiré.' });
            }
        } 
        // ==========================================
        // 2. LOGIQUE SECONDAIRE : Invité Boutique
        // ==========================================
        else if (isGuest && storeId) {
            const storeDoc = await db.collection('stores').doc(storeId).get();
            if (!storeDoc.exists) {
                return res.status(404).json({ success: false, error: 'Boutique introuvable.' });
            }
            const storeData = storeDoc.data();
            uid = storeData.ownerId; 
            orderedFromStore = storeId;    
            storeMargin = storeData.margin || 0; 
            
            if (!uid) {
                return res.status(400).json({ success: false, error: 'Propriétaire de boutique introuvable.' });
            }
        } 
        // ==========================================
        // 3. REJET
        // ==========================================
        else {
            return res.status(401).json({ success: false, error: 'Vous devez être connecté.' });
        }

        const userRef = db.collection('users').doc(uid);
        const userDoc = await userRef.get();

        if (!userDoc.exists) {
            return res.status(404).json({ success: false, error: 'Compte utilisateur introuvable.' });
        }

        const userData = userDoc.data();
        if (isResellerOrder && userData.isReseller !== true) return res.status(403).json({ success: false, error: 'Cette commande est réservée aux comptes revendeurs.' });
        let currentBalance = Number(userData.balance || 0);

        const url = 'https://exosupplier.com/api/v2';
        if (!process.env.EXO_API_KEY) {
            return res.status(503).json({ success: false, error: 'Le service de commande est momentanément indisponible.' });
        }

        const fetchServicesData = new URLSearchParams();
        fetchServicesData.append('key', process.env.EXO_API_KEY);
        fetchServicesData.append('action', 'services');

        const servicesRes = await fetch(url, {
            method: 'POST',
            body: fetchServicesData,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });
        if (!servicesRes.ok) {
            return res.status(502).json({ success: false, error: 'Le catalogue EXO est momentanément indisponible.' });
        }

        const servicesPayload = await servicesRes.json();
        const services = Array.isArray(servicesPayload)
            ? servicesPayload
            : (Array.isArray(servicesPayload?.services) ? servicesPayload.services : []);
        if (!services.length) {
            return res.status(502).json({ success: false, error: 'Le catalogue EXO est momentanément indisponible.' });
        }
        const service = services.find(s => String(s?.service ?? s?.id) === String(exoServiceId));

        if (!service) {
            return res.status(400).json({ success: false, error: 'Service invalide ou expiré.' });
        }

        // --- CORRECTION : Vérification du type (Custom Comments) insensible à la casse ---
        const serviceType = String(service.type || '').toLowerCase();
        const isCustomComments = serviceType.includes('custom comments');
        const isPackage = serviceType.includes('package');
        const isPerUnit = serviceType.includes('per unit') || serviceType.includes('per one') || serviceType.includes('per 1');
        const EXCHANGE_RATE_USD_TO_XAF = Number(process.env.EXO_USD_TO_XAF) || 650;
        const PROFIT_MULTIPLIER = Number(process.env.EXO_PROFIT_MULTIPLIER) || 1.51;
        const rate = Number(service.rate);
        if (!Number.isFinite(rate) || rate <= 0) return res.status(503).json({ success: false, error: 'Tarif du service indisponible.' });
        const priceXAFPer1000 = Math.round(rate * EXCHANGE_RATE_USD_TO_XAF * PROFIT_MULTIPLIER);
        const commentLines = Array.isArray(comments)
            ? comments.map(value => String(value || '').trim()).filter(Boolean)
            : String(comments || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean);
        const requestedQuantity = isCustomComments ? commentLines.length : Number(quantity);
        const minQuantity = Math.max(1, Number.parseInt(service.min, 10) || 1);
        const maxQuantity = Number.parseInt(service.max, 10) || 0;
        const finalQuantity = isPackage ? 1 : requestedQuantity;
        if (!isPackage && (!Number.isSafeInteger(finalQuantity) || finalQuantity < minQuantity || (maxQuantity > 0 && finalQuantity > maxQuantity))) {
            return res.status(400).json({ success: false, error: 'Quantité invalide. Minimum : ' + minQuantity + (maxQuantity > 0 ? ' — Maximum : ' + maxQuantity : '') + '.' });
        }
        if (typeof link !== 'string' || !/^https?:\/\//i.test(link) || link.length > 800) {
            return res.status(400).json({ success: false, error: 'Lien invalide.' });
        }
        const baseCost = isPackage
            ? priceXAFPer1000
            : (isPerUnit ? priceXAFPer1000 * finalQuantity : Math.round(priceXAFPer1000 * finalQuantity / 1000));
        const resellerDiscountRate = isResellerOrder
            ? Math.min(99, Math.max(0, Number(userData.discountRate || 5)))
            : 0;
        const resellerDiscountAmount = isResellerOrder
            ? Math.round(baseCost * resellerDiscountRate / 100)
            : 0;
        const cost = baseCost - resellerDiscountAmount;
        const unitPrice = Math.round(cost / finalQuantity);
        if (!Number.isSafeInteger(cost) || cost <= 0) return res.status(503).json({ success: false, error: 'Impossible de calculer le tarif du service.' });
        let exactCustomerPrice = cost;
        let profitForReseller = 0;

        if (isGuest && storeId && customerEmail) {
            exactCustomerPrice = Math.round(cost * (1 + storeMargin / 100));
            profitForReseller = exactCustomerPrice - Math.round(cost);
            
            const customerRef = db.collection('stores').doc(storeId).collection('customers').doc(customerEmail);
            const customerDoc = await customerRef.get();
            const customerBal = customerDoc.exists ? (customerDoc.data().balance || 0) : 0;
            
            if (customerBal < exactCustomerPrice) {
                 return res.status(400).json({ success: false, error: 'Solde client insuffisant sur la boutique.' });
            }
        }

        if (currentBalance < cost) {
            return res.status(400).json({ success: false, error: 'Solde revendeur insuffisant pour traiter cette commande.' });
        }

        // --- Envoi de la commande au fournisseur ---
        const orderData = new URLSearchParams();
        orderData.append('key', process.env.EXO_API_KEY);
        orderData.append('action', 'add');
        orderData.append('service', exoServiceId);
        orderData.append('link', link);
        
        // --- CORRECTION : Utilisation de la nouvelle constante sécurisée ---
        if (isCustomComments) {
            orderData.append('comments', commentLines.join('\\n'));
        } else if (!isPackage) {
            orderData.append('quantity', String(finalQuantity));
        }

        const orderRes = await fetch(url, { method: 'POST', body: orderData });
        const orderResult = await orderRes.json();

        if (!orderResult || orderResult.error || orderResult.order === undefined || orderResult.order === null || orderResult.order === '') {
            return res.status(400).json({ 
                success: false, 
                error: 'Erreur service momentanément indisponible, veillez contacter le support : ' + String(orderResult?.error || 'Commande non confirmée par le fournisseur.'),
                adminContact: '+1 (423) 675-2034' 
            });
        }

        let finalFormattedOrderId;
        let newBalance;
        const orderAuditRef = db.collection('adminOperationLogs').doc();

        // --- MISE À JOUR SÉCURISÉE DE LA BASE DE DONNÉES ---
        await db.runTransaction(async (transaction) => {
            const counterRef = db.collection('counters').doc('commandes');
            const currentUserRef = db.collection('users').doc(uid);
            
            const counterDoc = await transaction.get(counterRef);
            const currentUserDoc = await transaction.get(currentUserRef);

            const balanceInTransaction = currentUserDoc.data().balance || 0;
            if (balanceInTransaction < cost) {
                throw new Error("Solde revendeur devenu insuffisant pendant le traitement.");
            }

            if (isGuest && storeId && customerEmail) {
                const customerRef = db.collection('stores').doc(storeId).collection('customers').doc(customerEmail);
                const customerDocSnapshot = await transaction.get(customerRef);
                const custBalTrans = customerDocSnapshot.exists ? (customerDocSnapshot.data().balance || 0) : 0;
                
                if (custBalTrans < exactCustomerPrice) {
                    throw new Error("Solde client devenu insuffisant pendant le traitement.");
                }

                transaction.set(customerRef, { balance: custBalTrans - exactCustomerPrice }, { merge: true });
                
                const currentSoldeBoutique = currentUserDoc.data().soldeBoutique || 0;
                transaction.update(currentUserRef, { soldeBoutique: currentSoldeBoutique + profitForReseller });
                
                const storeTransactionRef = db.collection('stores').doc(storeId).collection('transactions').doc();
                transaction.set(storeTransactionRef, {
                    serviceName: service.name,
                    quantity: finalQuantity,
                    totalPaid: exactCustomerPrice,
                    profit: profitForReseller,
                    customerEmail: customerEmail,
                    createdAt: admin.firestore.FieldValue.serverTimestamp()
                });
            }

            let nextOrderId = 1; 
            if (counterDoc.exists && counterDoc.data().lastId) {
                nextOrderId = counterDoc.data().lastId + 1;
            }

            finalFormattedOrderId = `SBH-${nextOrderId}`;
            newBalance = balanceInTransaction - cost;

            const detectedPlatform = detectPlatform(service.name, link);

            transaction.set(counterRef, { lastId: nextOrderId }, { merge: true });
            transaction.update(currentUserRef, { balance: newBalance });

            const newOrderRef = db.collection('commandes').doc(); 
            transaction.set(newOrderRef, {
                orderId: finalFormattedOrderId, 
                platform: detectedPlatform, 
                userId: uid,
                exoOrderId: orderResult.order, 
                serviceId: exoServiceId,
                serviceName: service.name,
                link: link,
                quantity: finalQuantity,
                cost: cost,
                originalCost: baseCost,
                resellerDiscountAmount: resellerDiscountAmount,
                resellerDiscountRate: resellerDiscountRate,
                unitPrice: unitPrice, 
                status: 'En attente',
                isRefunded: false, 
                date: admin.firestore.FieldValue.serverTimestamp(),
                contactInfo: contact || 'Aucun contact',
                contactType: contactType || null,
                comments: isCustomComments ? (Array.isArray(comments) ? comments.join('\n') : (comments || '')) : '',
                isResellerOrder,
                orderedFromStore: orderedFromStore,
                customerEmail: isGuest ? customerEmail : null 
            });
            transaction.set(orderAuditRef, {
                type: 'order_debit', category: 'commande', action: 'Commande passée',
                userId: uid, amountXAF: cost, provider: 'EXO',
                transactionId: finalFormattedOrderId, serviceName: service.name, status: 'CONFIRMED',
                balanceBefore: balanceInTransaction, balanceAfter: newBalance,
                source: 'order-exo-api', createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
        });

        return res.status(200).json({ 
            success: true, 
            orderId: finalFormattedOrderId, 
            newBalance: newBalance,
            savings: resellerDiscountAmount,
            discountRate: resellerDiscountRate 
        });

    } catch (error) {
        console.error("Erreur de commande:", error);
        if (error.message.includes("Solde")) {
             return res.status(400).json({ success: false, error: error.message });
        }
        return res.status(500).json({ success: false, error: 'Une erreur technique est survenue. Réessayez plus tard.' });
    }
}
