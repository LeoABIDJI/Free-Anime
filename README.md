# FREE ANIME — votre PC est le serveur

Site de streaming auto-hébergé : les vidéos, les comptes et les paiements sont stockés **sur votre PC**, dans le dossier `data/`.
Aucune installation de paquet : il faut seulement **Node.js 18 ou plus récent** (https://nodejs.org).

## Démarrer

```
node server.js
```
(ou double-clic sur `demarrer.bat` sous Windows / `./demarrer.sh` sous Mac et Linux)

- Site : http://localhost:3000
- Administration : http://localhost:3000/admin

**Première fois :** le terminal affiche l'email et le mot de passe de l'administrateur (ils sont aussi dans
`data/ADMIN-PREMIERE-CONNEXION.txt`). Connectez-vous, changez le mot de passe dans *Profil → Paramètres*, puis supprimez ce fichier.
Pour choisir vous-même : `ADMIN_EMAIL=vous@mail.com ADMIN_PASSWORD=MotDePasse node server.js` (au premier lancement seulement).

Les 23 anime de votre ancien catalogue sont importés **sans vidéo ni image** : ajoutez-les dans l'admin.

## Ajouter des anime et des épisodes
Admin → **Anime & épisodes**
1. *Ajouter un anime* (titre, genres, couverture…), ou modifier un anime existant.
2. Bouton **Épisodes** → choisissez un ou plusieurs fichiers vidéo → *Envoyer sur mon serveur*.
   Plusieurs fichiers = numérotés à la suite, dans l'ordre alphabétique des noms.
- Format conseillé : **MP4 (H.264 + AAC)**, lisible dans tous les navigateurs. WebM est aussi accepté. MKV peut être téléchargé mais pas toujours lu dans le navigateur.
- Conversion si besoin (ffmpeg) : `ffmpeg -i episode.mkv -c:v libx264 -c:a aac -movflags +faststart episode.mp4`

## Importer vos anime déjà présents sur le Mac (sans les copier)
Admin → **Anime & épisodes** → **Importer un dossier**.
1. Parcourez vos dossiers (boutons *Dossier personnel*, *Disques externes*, ou collez un chemin comme `/Users/vous/Anime`) puis **Analyser ce dossier**.
2. Le site propose un aperçu : un anime par sous-dossier, les numéros d'épisodes devinés depuis les noms de fichiers
   (`S01E05`, `Ep 05`, `- 05`, `[Groupe] Titre - 05 (1080p).mkv`…). Les anime déjà au catalogue sont reconnus par leur titre.
   Vous pouvez corriger les titres, l'anime associé et chaque numéro avant de valider.
3. **Importer la sélection** : les fichiers **restent à leur place** (rien n'est copié) et le site les lit directement.
Notes :
- Ne déplacez pas, ne renommez pas et ne supprimez pas ces fichiers ensuite : l'épisode serait introuvable. Un disque externe doit rester branché.
- Supprimer un épisode ou un anime dans l'admin **ne supprime jamais** vos fichiers d'origine.
- Si le Mac refuse l'accès à un dossier (Documents, Bureau, disque externe) : Réglages Système → Confidentialité et sécurité → *Accès complet au disque* → autorisez **Terminal**, puis relancez le serveur.
- Plus tard, relancez l'import sur le même dossier : seuls les nouveaux épisodes sont ajoutés.

## Tarifs et paiement
- **Regarder en ligne : gratuit**, même sans compte.
- **Télécharger : abonnement** — 175 FCFA / semaine (7 jours) ou 750 FCFA / mois (30 jours). Modifiables dans Admin → Paramètres.

Fonctionnement du paiement (Mobile Money, manuel) :
1. Dans Admin → Paramètres, saisissez vos numéros MTN / Moov (affichés aux clients).
2. Le client paie, puis saisit sur le site l'opérateur, son numéro et la **référence de la transaction**.
3. Admin → **Paiements** : comparez avec votre application Mobile Money, puis **Valider** (l'abonnement démarre, ou se prolonge s'il est déjà actif) ou **Refuser**.
Une même référence ne peut pas être utilisée deux fois.

> Ce système est manuel : il n'y a pas de confirmation automatique du paiement. Pour automatiser, il faudra brancher un service
> de paiement (par ex. KkiaPay ou FedaPay) avec vos clés API ; le serveur est prêt à recevoir cette extension.

## Rendre le site accessible depuis Internet
Par défaut, seuls les appareils de votre réseau local voient le site (l'adresse « Réseau local » s'affiche au démarrage). Pour le public :
- **Le plus simple et le plus sûr : Cloudflare Tunnel** (gratuit) — `cloudflared tunnel --url http://localhost:3000` donne une adresse https publique sans toucher à votre box. Un nom de domaine permet une adresse fixe.
- Ou redirection de port sur la box (port 3000) + domaine/IP fixe, idéalement derrière HTTPS.
Le PC doit rester allumé, connecté et avec le serveur lancé. La vitesse d'envoi (upload) de votre connexion limite le nombre de spectateurs simultanés.

## Sauvegarde
Copiez régulièrement le dossier `data/` (base `db.json` + vidéos dans `uploads/`). Le dossier peut être placé sur un autre disque avec
`DATA_DIR=D:\anime-data node server.js`.

## Sécurité — à savoir
- Mots de passe hachés (scrypt), sessions par cookie HttpOnly, limitation des tentatives de connexion.
- Lecture gratuite : le lecteur masque le bouton et le clic droit « Enregistrer la vidéo sous », et le serveur refuse que le fichier soit ouvert ou récupéré hors du lecteur (navigateur). Cela arrête l'utilisateur ordinaire, mais **pas** un utilisateur technique (outils de développement, extensions de capture vidéo, gestionnaires de téléchargement, enregistrement d'écran) : une vidéo qu'on laisse regarder gratuitement ne peut jamais être protégée à 100 %. Le téléchargement « officiel » (fichier propre, nommé, hors connexion) reste réservé aux abonnés.
- Ne diffusez que des contenus dont vous détenez les droits : héberger et vendre l'accès à des anime sans licence expose à des réclamations (DMCA, hébergeur, domaine).
- Variables utiles : `PORT`, `HOST`, `DATA_DIR`, `MAX_UPLOAD_GB` (20 par défaut).
