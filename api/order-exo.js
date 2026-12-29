// api/order-exo.js

import admin from 'firebase-admin';
import orderPricing from '../order-pricing.cjs';

const { calculateOrderFinancials, getResellerTier, getUtcIsoWeekKey } = orderPricing;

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
        const isGuestOrder = Boolean(req.body?.isGuest);
        const isResellerOrder = !isGuestOrder && Boolean(req.body?.isResellerOrder);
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
        let storeName = null;
        let storeOwnerId = null;
        let storeTransactionRef = null;
        let storeTransactionPayload = null; 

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
            if (String(storeData.status || '').toLowerCase() !== 'published') {
                return res.status(403).json({ success: false, error: 'Cette boutique n’est pas publiée.' });
            }
            uid = storeData.ownerId || storeData.userId || storeData.uid || storeData.createdBy || storeData.ownerUid;
            orderedFromStore = storeId;
            storeMargin = Number(storeData.margin || 0);
            storeName = storeData.name || storeData.storeName || 'Boutique';
            storeOwnerId = uid;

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

        // Les commandes historiques sont comptées côté serveur lors de la première
        // commande après migration. Le taux envoyé par le navigateur est ignoré.
        let knownResellerOrderCount = null;
        if (isResellerOrder) {
            const storedCount = Number(userData.resellerOrderCount);
            if (Number.isSafeInteger(storedCount) && storedCount >= 0) {
                knownResellerOrderCount = storedCount;
            } else {
                const history = await db.collection('commandes').where('userId', '==', uid).get();
                knownResellerOrderCount = history.docs.filter(doc => {
                    const row = doc.data() || {};
                    return row.isResellerOrder === true ||
                        /reseller|revendeur/i.test(String(row.orderType || row.type || ''));
                }).length;
            }
        }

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

        const pricingMode = isPackage ? 'package' : (isPerUnit ? 'per_unit' : 'per_1000');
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

        const resellerTierPreview = getResellerTier(isResellerOrder ? (knownResellerOrderCount || 0) : 0);
        let orderFinancials = calculateOrderFinancials({
            rate, exchangeRate: EXCHANGE_RATE_USD_TO_XAF, multiplier: PROFIT_MULTIPLIER,
            quantity: finalQuantity, pricingMode,
            discountRate: isResellerOrder ? resellerTierPreview.discountRate : 0,
        });
        let baseCost = orderFinancials.listPriceXAF;
        let resellerDiscountRate = orderFinancials.resellerDiscountRate;
        let resellerDiscountAmount = orderFinancials.resellerDiscountAmount;
        let cost = orderFinancials.finalPriceXAF;
        let unitPrice = Math.round(cost / finalQuantity);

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
        let resellerOrderCountAtOrder = null;
        let nextResellerTier = null;
        let resellerWeeklyOrdersAfter = null;
        let resellerWeekKeyAtOrder = null;
        const orderAuditRef = db.collection('adminOperationLogs').doc();

        // --- MISE À JOUR SÉCURISÉE DE LA BASE DE DONNÉES ---
        await db.runTransaction(async (transaction) => {
            const counterRef = db.collection('counters').doc('commandes');
            const currentUserRef = db.collection('users').doc(uid);
            
            const counterDoc = await transaction.get(counterRef);
            const currentUserDoc = await transaction.get(currentUserRef);

            const freshUserData = currentUserDoc.data() || {};
            const balanceInTransaction = Number(freshUserData.balance || 0);

            if (isResellerOrder) {
                const storedCount = Number(freshUserData.resellerOrderCount);
                const countBeforeOrder = Number.isSafeInteger(storedCount) && storedCount >= 0
                    ? storedCount
                    : Math.max(0, Number(knownResellerOrderCount) || 0);
                const tierAtOrder = getResellerTier(countBeforeOrder);
                orderFinancials = calculateOrderFinancials({
                    rate, exchangeRate: EXCHANGE_RATE_USD_TO_XAF, multiplier: PROFIT_MULTIPLIER,
                    quantity: finalQuantity, pricingMode, discountRate: tierAtOrder.discountRate,
                });
                baseCost = orderFinancials.listPriceXAF;
                resellerDiscountRate = orderFinancials.resellerDiscountRate;
                resellerDiscountAmount = orderFinancials.resellerDiscountAmount;
                cost = orderFinancials.finalPriceXAF;
                unitPrice = Math.round(cost / finalQuantity);
                resellerOrderCountAtOrder = countBeforeOrder + 1;
                nextResellerTier = getResellerTier(resellerOrderCountAtOrder);

                resellerWeekKeyAtOrder = getUtcIsoWeekKey(new Date());
                const weeklyBefore = freshUserData.resellerWeekKey === resellerWeekKeyAtOrder
                    ? Math.max(0, Number(freshUserData.resellerWeeklyOrders) || 0)
                    : 0;
                resellerWeeklyOrdersAfter = weeklyBefore + 1;
            }

            if (balanceInTransaction < cost) {
                throw new Error("Solde insuffisant pour traiter cette commande avec le tarif revendeur actualisé.");
            }

            if (isGuest && storeId && customerEmail) {
                const storeRef = db.collection('stores').doc(storeId);
                const customerRef = storeRef.collection('customers').doc(String(customerEmail).trim());
                const [freshStoreDoc, customerDocSnapshot] = await Promise.all([
                    transaction.get(storeRef),
                    transaction.get(customerRef)
                ]);
                if (!freshStoreDoc.exists) throw new Error('La boutique est introuvable.');
                const freshStore = freshStoreDoc.data() || {};
                const freshOwnerId = freshStore.ownerId || freshStore.userId || freshStore.uid || freshStore.createdBy || freshStore.ownerUid;
                if (freshOwnerId && String(freshOwnerId) !== String(uid)) throw new Error('Le propriétaire de la boutique a changé.');
                const customerData = customerDocSnapshot.exists ? customerDocSnapshot.data() || {} : {};
                const custBalTrans = Number(customerData.balance || 0);
                if (custBalTrans < exactCustomerPrice) throw new Error('Solde client devenu insuffisant pendant le traitement.');

                const now = admin.firestore.FieldValue.serverTimestamp();
                const isFirstStoreOrder = !customerData.hasOrdered;
                const monthDate = new Date(Date.now() + 60 * 60 * 1000);
                const monthKey = monthDate.getUTCFullYear() + '-' + String(monthDate.getUTCMonth() + 1).padStart(2, '0');
                const actualMarginPct = exactCustomerPrice > 0
                    ? Math.round((profitForReseller / exactCustomerPrice) * 10000) / 100
                    : 0;

                transaction.set(customerRef, {
                    email: String(customerEmail).trim(),
                    balance: custBalTrans - exactCustomerPrice,
                    hasOrdered: true,
                    firstOrderAt: customerData.firstOrderAt || now,
                    lastOrderAt: now,
                }, { merge: true });

                const currentSoldeBoutique = Number(currentUserDoc.data().soldeBoutique || 0);
                transaction.update(currentUserRef, { soldeBoutique: currentSoldeBoutique + profitForReseller });

                transaction.update(storeRef, {
                    'analytics.totalOrders': admin.firestore.FieldValue.increment(1),
                    'analytics.totalCustomers': admin.firestore.FieldValue.increment(isFirstStoreOrder ? 1 : 0),
                    'analytics.totalRevenueXAF': admin.firestore.FieldValue.increment(exactCustomerPrice),
                    'analytics.totalProfitXAF': admin.firestore.FieldValue.increment(profitForReseller),
                    'analytics.lastOrderAt': now,
                    ['analytics.monthly.' + monthKey + '.orders']: admin.firestore.FieldValue.increment(1),
                    ['analytics.monthly.' + monthKey + '.revenueXAF']: admin.firestore.FieldValue.increment(exactCustomerPrice),
                    ['analytics.monthly.' + monthKey + '.profitXAF']: admin.firestore.FieldValue.increment(profitForReseller),
                });

                storeTransactionRef = storeRef.collection('transactions').doc();
                storeTransactionPayload = {
                    serviceName: service.name,
                    quantity: finalQuantity,
                    totalPaid: exactCustomerPrice,
                    revenueXAF: exactCustomerPrice,
                    providerCostXAF: cost,
                    profit: profitForReseller,
                    profitXAF: profitForReseller,
                    configuredMarginPct: storeMargin,
                    actualMarginPct,
                    customerEmail: String(customerEmail).trim(),
                    createdAt: now,
                };
            }

            let nextOrderId = 1; 
            if (counterDoc.exists && counterDoc.data().lastId) {
                nextOrderId = counterDoc.data().lastId + 1;
            }

            finalFormattedOrderId = `SBH-${nextOrderId}`;
            if (storeTransactionRef && storeTransactionPayload) {
                transaction.set(storeTransactionRef, { ...storeTransactionPayload, orderId: finalFormattedOrderId });
            }
            newBalance = balanceInTransaction - cost;

            const detectedPlatform = detectPlatform(service.name, link);

            transaction.set(counterRef, { lastId: nextOrderId }, { merge: true });
            const userUpdates = {
                balance: newBalance,
                totalOrders: admin.firestore.FieldValue.increment(1),
                totalSpent: admin.firestore.FieldValue.increment(cost),
                adminOrderCount: admin.firestore.FieldValue.increment(1),
                adminTotalSpent: admin.firestore.FieldValue.increment(cost),
                adminTotalProfit: admin.firestore.FieldValue.increment(orderFinancials.estimatedProfitXAF),
                adminLastOrderAt: admin.firestore.FieldValue.serverTimestamp(),
                adminLastOrderAtMs: Date.now(),
            };
            if (isResellerOrder) {
                userUpdates.resellerOrderCount = resellerOrderCountAtOrder;
                userUpdates.resellerLevel = nextResellerTier.level;
                userUpdates.discountRate = nextResellerTier.discountRate;
                userUpdates.totalSavings = admin.firestore.FieldValue.increment(resellerDiscountAmount);
                userUpdates.resellerWeekKey = resellerWeekKeyAtOrder;
                userUpdates.resellerWeeklyOrders = resellerWeeklyOrdersAfter;
            }
            transaction.update(currentUserRef, userUpdates);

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
                totalCost: cost,
                amount: cost,
                priceXAF: cost,
                originalCost: orderFinancials.listPriceXAF,
                listPriceXAF: orderFinancials.listPriceXAF,
                finalPriceXAF: cost,
                chargedAmountXAF: cost,
                providerCostXAF: orderFinancials.providerCostXAF,
                supplierCostXAF: orderFinancials.providerCostXAF,
                estimatedProfitXAF: orderFinancials.estimatedProfitXAF,
                profitMarginPct: orderFinancials.profitMarginPct,
                profitMarkupPct: orderFinancials.profitMarkupPct,
                providerMultiplier: PROFIT_MULTIPLIER,
                profitCalculationVersion: 2,
                pricingMode: orderFinancials.pricingMode,
                resellerDiscountAmount: resellerDiscountAmount,
                resellerDiscountRate: resellerDiscountRate,
                resellerOrderCountAtCreation: resellerOrderCountAtOrder,
                resellerLevelAtCreation: resellerOrderCountAtOrder === null ? null : getResellerTier(Math.max(0, resellerOrderCountAtOrder - 1)).level,
                unitPrice: unitPrice,
                status: 'En attente',
                isRefunded: false, 
                date: admin.firestore.FieldValue.serverTimestamp(),
                contactInfo: contact || 'Aucun contact',
                contactType: contactType || null,
                comments: isCustomComments ? (Array.isArray(comments) ? comments.join('\n') : (comments || '')) : '',
                isResellerOrder,
                source: orderedFromStore ? 'storefront' : 'direct',
                orderedFromStore: orderedFromStore,
                storeId: orderedFromStore || null,
                storeName: orderedFromStore ? storeName : null,
                storeOwnerId: orderedFromStore ? storeOwnerId : null,
                customerEmail: isGuest ? customerEmail : null,
                revenueXAF: orderedFromStore ? exactCustomerPrice : null,
                profitXAF: orderedFromStore ? profitForReseller : null,
                configuredMarginPct: orderedFromStore ? storeMargin : null,
                actualMarginPct: orderedFromStore && exactCustomerPrice > 0
                    ? Math.round((profitForReseller / exactCustomerPrice) * 10000) / 100
                    : null
            });
            transaction.set(orderAuditRef, {
                type: 'order_debit', category: 'commande', action: 'Commande passée',
                userId: uid, amountXAF: cost, provider: 'EXO',
                transactionId: finalFormattedOrderId, serviceName: service.name, status: 'CONFIRMED',
                balanceBefore: balanceInTransaction, balanceAfter: newBalance,
                source: 'order-exo-api', storeId: orderedFromStore || null,
                storeName: orderedFromStore ? storeName : null,
                storeOwnerId: orderedFromStore ? storeOwnerId : null,
                customerEmail: orderedFromStore ? customerEmail : null,
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
        });

        return res.status(200).json({ 
            success: true, 
            orderId: finalFormattedOrderId, 
            newBalance: newBalance,
            savings: resellerDiscountAmount,
            appliedDiscountRate: resellerDiscountRate,
            discountRate: nextResellerTier?.discountRate ?? resellerDiscountRate,
            nextDiscountRate: nextResellerTier?.discountRate ?? resellerDiscountRate,
            resellerOrderCount: resellerOrderCountAtOrder,
            resellerLevel: nextResellerTier?.level || null,
            resellerWeeklyOrders: resellerWeeklyOrdersAfter,
            listPriceXAF: orderFinancials.listPriceXAF,
            providerCostXAF: orderFinancials.providerCostXAF,
            estimatedProfitXAF: orderFinancials.estimatedProfitXAF 
        });

    } catch (error) {
        console.error("Erreur de commande:", error);
        if (error.message.includes("Solde")) {
             return res.status(400).json({ success: false, error: error.message });
        }
        return res.status(500).json({ success: false, error: 'Une erreur technique est survenue. Réessayez plus tard.' });
    }
}
