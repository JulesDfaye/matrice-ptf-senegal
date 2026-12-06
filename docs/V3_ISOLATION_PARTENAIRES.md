# V3 - Isolation des partenaires

## Règle absolue
Un partenaire ne doit jamais consulter, créer, modifier, supprimer ou exporter les données d'un autre partenaire, même en manipulant directement l'API.

## Contrôles
- partner_id provient toujours de la session serveur.
- Le client ne peut jamais imposer partner_id.
- Toutes les requêtes SQL sont paramétrées.
- Les exports et recherches sont filtrés côté API.
- Les activités partagées n'exposent que les champs autorisés.
- Toute tentative d'accès inter-partenaire est journalisée.

## Tests
- Partenaire A ne peut pas lire les activités de B.
- Partenaire A ne peut pas modifier les activités de B.
- Partenaire A ne peut pas exporter les données de B.
- Partenaire A peut voir les activités partagées où il est associé.
- Admin conserve l'accès de supervision.
- Utilisateur conserve ses permissions.
