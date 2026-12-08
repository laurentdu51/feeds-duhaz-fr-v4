# Récupération RSS échelonnée (auto-hébergement)

La planification est dans la base : `cron.job` appelle
`public.trigger_fetch_all_feeds()`. Les manifests Kubernetes ne la définissent pas.

## Installation

Avec le compte `postgres`, appliquer `scripts/sql/stagger-feed-fetches.sql` sur la
base existante. Ne pas relancer les anciennes migrations. Aucun changement
Kubernetes ni redéploiement des fonctions n'est nécessaire pour ce correctif SQL.
Le script est à appliquer une fois : il crée une table de suivi interne.

Le remplacement est transactionnel : les anciens jobs appelant cette fonction
sont remplacés par un seul job chaque minute. La purge n'est pas modifiée.

## Limites choisies

- Un seul flux par appel, au maximum un départ par minute.
- Le prochain départ attend une réponse pg_net pour le précédent, y compris une
  réponse d'échec. Une requête sans réponse bloque volontairement les départs.
- Chaque flux actif attend au moins 30 minutes entre deux tentatives, même en
  cas d'échec. Les flux les moins récemment traités passent en premier.
- Le délai HTTP pg_net est de 60 secondes : ce n'est **pas** une augmentation
  de la limite wall-clock de l'edge-runtime et cela ne garantit pas l'arrêt du
  worker distant après une interruption HTTP.
- Avec plus de 30 flux actifs, un tour prend plus de 30 minutes, et davantage si
  les réponses tardent. C'est un réglage prudent de récupération, pas une
  promesse de traiter tous les flux toutes les 30 minutes.

Ce correctif réduit les rafales et évite d'alimenter une queue bloquée. Il ne
corrige pas une fonction qui dépasse ses limites sur un flux unique. Dans ce
cas, mesurer les temps de téléchargement, lecture, parsing et écritures avant
de changer le traitement des articles ou les limites runtime.

## Vérification après installation

```sql
SELECT jobid, schedule, command, active FROM cron.job
WHERE command LIKE '%trigger_fetch_all_feeds%';
SELECT public.trigger_fetch_all_feeds();

-- Après une minute, sans afficher les headers contenant le secret.
SELECT d.feed_id, d.dispatched_at, d.request_id,
       r.status_code, r.timed_out, r.error_msg
FROM public.feed_fetch_dispatches d
LEFT JOIN net._http_response r ON r.id = d.request_id
ORDER BY d.dispatched_at DESC LIMIT 10;

SELECT id, last_fetched_at, article_count FROM public.feeds
WHERE status = 'active' ORDER BY last_fetched_at DESC NULLS LAST LIMIT 10;
```

Une réponse 200 doit être rapprochée de la mise à jour de `last_fetched_at` et de
l'arrivée des articles. Un lancement SQL réussi ne confirme pas la récupération.
Les réponses pg_net sont temporaires : les consulter rapidement. Les marqueurs
`request_id` sont effacés une fois la réponse constatée au passage suivant.

## Si la queue est déjà bloquée

Le correctif ne redémarre pas pg_net et n'annule pas les requêtes déjà en file.
Faire rétablir le worker et contrôler les requêtes en attente par l'opérateur de
la base, puis vérifier les réponses et les logs des fonctions. Ne pas effacer
aveuglément la queue.

Si une réponse a déjà été purgée par pg_net, le registre peut aussi rester
bloqué. **Seulement après avoir confirmé qu'aucune requête précédente n'est
encore en file ou en cours**, réinitialiser le marqueur :

```sql
UPDATE public.feed_fetch_dispatches SET request_id = NULL
WHERE request_id IS NOT NULL;
```

La table et la fonction excluent les visiteurs et les utilisateurs connectés.
Le secret reste lu par la fonction interne uniquement.
