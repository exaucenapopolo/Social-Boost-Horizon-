# Social-Boost-Horizon-
# Social Boost Horizon 
> Plateforme de boosting social media gratuite, déployée sur GitHub Pages et serverless.
>  ## Description  Social Boost Horizon permet à vos clients de :
>  - S’inscrire et se connecter
>  - Gérer un portefeuille interne (dépôt et consultation de solde)
>  - Acheter des services  de marketing 
Force redeploy: commit pour Vercel - mise à jour PWA 2025-12-18

## Paiement Afrique & cryptomonnaie

Le portail de compte marchand AshTech Pay a annoncé sa migration vers `https://ashtechpay.com`. En revanche, le SDK public Direct API v1 disponible documente toujours `https://ashtechpay.top` comme base des endpoints `/v1/countries`, `/v1/collect` et `/v1/transaction`. Le module conserve donc cette base API documentée, ainsi que les variables serveur existantes `ASTECH_API` et `ASHTECH_WEBHOOK_SECRET`. La variable facultative `ASHTECH_API_BASE_URL` ne doit être remplacée qu'avec la nouvelle base API confirmée par le fournisseur.

Le catalogue des pays est mis en cache dans Firestore (`platformSettings/ashtechCountries`). Le checkout réutilise le catalogue frais ou le cache vérifié en cas d'indisponibilité temporaire du endpoint `/v1/countries`; le endpoint `/v1/collect` du prestataire reste l'autorité finale pour confirmer le pays, la devise et l'opérateur.

Le délai d'appel externe est limité à 6,5 secondes afin d'éviter qu'une requête bloquée dépasse le temps d'exécution disponible sur Vercel.
