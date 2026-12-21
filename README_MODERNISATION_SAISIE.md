# Modernisation des modules de saisie – MATRICE ET PARTENAIRE

## Modules concernés
- Partenaires : fiche organisée en identification, intervention, conventions/contributions et coordonnées.
- Matrice : espace de sélection et de saisie clarifié, rubriques et critères mieux hiérarchisés.
- Activités : formulaire organisé en identification, alignement stratégique, calendrier et performance.
- Indicateurs : saisie présentée en trois blocs (finances, performance/délais, résultats/impacts), champs calculés mis en évidence.

## Améliorations d'ergonomie
- En-têtes de modules avec description du travail attendu.
- Hiérarchie visuelle et espaces de saisie plus lisibles.
- Boutons d'enregistrement plus visibles et accessibles.
- Tableaux et filtres harmonisés.
- Adaptation aux écrans mobiles et tablettes.
- Aucune migration SQL requise pour ces changements d'interface.

## Déploiement
1. Décompresser l'archive.
2. Ouvrir le dossier du projet dans VS Code.
3. Vérifier les changements puis exécuter `npm install` si nécessaire.
4. Tester les formulaires et les exports en environnement de préproduction.
5. Publier les fichiers sur GitHub puis vérifier le déploiement Vercel.

Les données et les fonctions métier existantes doivent être vérifiées dans l'environnement de déploiement. Cette archive n'effectue aucune modification de la base Neon.
