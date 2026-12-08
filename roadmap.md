# Roadmap

- [x] Dé-redirecter les liens Google News/Alertes dans `fetch-rss` (ingestion)
- [x] Décodage des liens Google existants à l'affichage (`src/utils/redirects.ts`, modal + carte)
- [x] Redéployer l'edge function `fetch-rss` (mise à jour du serveur confirmée par l'utilisateur)
- [x] Mettre à jour le changelog (v1.19.0)
- [x] Fournir `package-lock.json` (le build Docker échouait : `npm ci` n'avait pas de lockfile npm)
- [x] Préparer la planification RSS échelonnée, son guide et valider 14 contrôles SQL isolés
- [ ] Appliquer `scripts/sql/stagger-feed-fetches.sql` sur la base auto-hébergée et confirmer la reprise (accès opérateur requis)
- [ ] Corriger et tester les doublons d'articles dans `fetch-rss`
- [ ] Redéployer `fetch-rss` avec l'insertion résistante aux doublons (accès opérateur requis)
