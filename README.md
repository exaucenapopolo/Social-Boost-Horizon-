# Social-Boost-Horizon-
# Social Boost Horizon 
> Plateforme de boosting social media gratuite, déployée sur GitHub Pages et serverless.
>  ## Description  Social Boost Horizon permet à vos clients de :
>  - S’inscrire et se connecter
>  - Gérer un portefeuille interne (dépôt et consultation de solde)
>  - Acheter des services  de marketing 
Force redeploy: commit pour Vercel - mise à jour PWA 2025-12-18

## Paiement Afrique & cryptomonnaie

Le module conserve les variables serveur existantes `ASTECH_API` et `ASHTECH_WEBHOOK_SECRET`. La racine API par défaut est `https://ashtechpay.com`, à la suite de l'annonce officielle de changement de domaine. La variable facultative `ASHTECH_API_BASE_URL` permet de définir une autre racine API communiquée par le prestataire.

Le catalogue des pays est mis en cache dans Firestore (`platformSettings/ashtechCountries`) et peut être affiché depuis le dernier cache ou un catalogue de secours documenté lorsque le service externe est temporairement inaccessible. Par sécurité, l'API de checkout vérifie toujours le catalogue en direct avant toute demande de paiement.

Le délai d'appel externe est limité à 6,5 secondes afin d'éviter qu'une requête bloquée dépasse le temps d'exécution disponible sur Vercel.
