# Social-Boost-Horizon-
# Social Boost Horizon 
> Plateforme de boosting social media gratuite, déployée sur GitHub Pages et serverless.
>  ## Description  Social Boost Horizon permet à vos clients de :
>  - S’inscrire et se connecter
>  - Gérer un portefeuille interne (dépôt et consultation de solde)
>  - Acheter des services  de marketing 
Force redeploy: commit pour Vercel - mise à jour PWA 2025-12-18

## Paiement Afrique & cryptomonnaie

L'API Direct AshTech Pay utilise la base officielle `https://www.ashtechpay.com` (avec `www`) pour les endpoints `/v1/*`. Les appels serveur utilisent une clé Direct API de type `ak_...` dans `ASTECH_API` (une clé Hosted Checkout `hp_live_...` n'est pas interchangeable), ainsi que le `user_id` du profil AshTech associé à cette clé. Le `user_id` est envoyé aux collectes et aux confirmations OTP, et ajouté aux lectures de transactions et de conversions. `ASHTECH_MERCHANT_USER_ID` permet de remplacer le profil par défaut si le fournisseur a associé la clé à un autre identifiant.

Le catalogue des pays est mis en cache dans Firestore (`platformSettings/ashtechCountries`) pour résister aux indisponibilités temporaires de `/v1/countries`. Le checkout réutilise un catalogue récent ou mis en cache, mais `/v1/collect` reste l'autorité finale pour valider le pays, la devise et le nom exact de l'opérateur.

Les recharges des pays dont la devise n'est pas XAF sont converties par AshTech Pay vers le wallet du Cameroun (`destination_country_code: CM`) via `POST /v1/conversions`. Le montant crédité dans Social Boost Horizon est exclusivement le `to_amount` XAF renvoyé par AshTech après confirmation de la conversion. Aucun taux de change local n'est utilisé. Configurez `ASHTECH_TRANSACTION_PIN` dans les variables d'environnement Vercel avec le PIN à quatre chiffres défini dans le tableau de bord AshTech Pay; gardez ce PIN côté serveur uniquement.

Les collectes sont bloquées avant tout débit tant que les configurations serveur Direct API/webhook ne sont pas valides. Les recharges qui nécessitent un change sont également bloquées avant paiement tant que `ASHTECH_TRANSACTION_PIN` ne contient pas le PIN à quatre chiffres du tableau de bord AshTech. Configurez ces secrets directement dans Vercel; ne les stockez jamais dans le navigateur ou le dépôt.

Les webhooks sont vérifiés avec HMAC-SHA256 à partir de `ASHTECH_WEBHOOK_SECRET`, du timestamp et du corps brut, conformément à la documentation AshTech. La variable doit contenir le secret webhook `whsec_...` actif. Les crédits restent idempotents et ne sont appliqués qu'après vérification du statut chez le fournisseur.

Le délai de chaque appel externe reste limité à 6,5 secondes pour respecter les contraintes d'exécution Vercel.
