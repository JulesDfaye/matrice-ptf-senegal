# MATRICE ET PARTENAIRE V4 — guide de livraison

## Contenu de la modernisation

- Interface HTML/CSS/JavaScript conservée.
- API Hono et fonctions Vercel conservées.
- Authentification, rôles, permissions et isolation partenaire conservés.
- Tableaux Partenaires et Activités : recherche, filtres, tri, pagination, en-têtes fixes et actions SVG.
- Statuts uniformisés selon l'exécution et les échéances existantes.
- Tableau de bord BI alimenté exclusivement par les données disponibles.
- Cartographie régionale sous forme de synthèse : aucune géométrie fictive n'est ajoutée.
- Exports Excel existants conservés ; le PDF officiel utilise l'impression navigateur.

## Vérification locale

```powershell
npm install
Copy-Item .env.example .env.local
# Renseigner DATABASE_URL dans .env.local
npm run check
npm run dev
```

## Déploiement GitHub/Vercel

1. Pousser la branche `main` vers GitHub.
2. Vérifier que le projet Vercel est relié au dépôt GitHub.
3. Définir `DATABASE_URL` dans Vercel pour Production, Preview et Development selon le besoin.
4. Laisser le framework en `Other`, sans commande de build obligatoire.
5. Vérifier le déploiement et ouvrir le domaine de production.

## Contrôles après livraison

- Tester les profils Administrateur, Utilisateur et Partenaire.
- Vérifier qu'un partenaire ne voit que les données renvoyées par `/api/partner/data`.
- Tester recherche, filtres, tri, pagination et actions des tableaux.
- Tester Excel et l'impression PDF.
- Vérifier `/api/health` et le statut Neon après authentification.

## Sécurité

Le fichier `.env.local` et toute valeur `DATABASE_URL` réelle restent hors Git. Ne pas modifier les migrations ou les données de production pour la seule modernisation visuelle.
