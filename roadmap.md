# Roadmap

- [x] Dé-redirecter les liens Google News/Alertes dans `fetch-rss` (ingestion)
- [x] Décodage des liens Google existants à l'affichage (`src/utils/redirects.ts`, modal + carte)
- [ ] Redéployer l'edge function `fetch-rss` (côté serveur self-hosted) pour appliquer le correctif à l'ingestion
- [x] Mettre à jour le changelog (v1.19.0)
- [x] Fournir `package-lock.json` (le build Docker échouait : `npm ci` n'avait pas de lockfile npm)
