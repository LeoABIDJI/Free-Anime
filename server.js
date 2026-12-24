'use strict';
/**
 * FREE ANIME - serveur auto-hébergé (aucune dépendance, Node 18+)
 * Lancer :  node server.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { pipeline } = require('stream/promises');

// ───────────────────────── Configuration ─────────────────────────
const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : (process.env.VERCEL ? path.join(os.tmpdir(), 'free-anime-data') : path.join(ROOT, 'data'));
const VIDEOS = path.join(DATA, 'uploads', 'videos');
const COVERS = path.join(DATA, 'uploads', 'covers');
const DB_FILE = path.join(DATA, 'db.json');
const MAX_VIDEO = (+process.env.MAX_UPLOAD_GB || 20) * 1024 ** 3;
const MAX_COVER = 8 * 1024 * 1024;
const SESSION_MS = 30 * 24 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;

for (const d of [DATA, VIDEOS, COVERS]) fs.mkdirSync(d, { recursive: true });

// ───────────────────────── Base de données (JSON) ─────────────────────────
const DEFAULT_SETTINGS = {
  siteName: 'FREE ANIME',
  currency: 'FCFA',
  plans: {
    week: { label: '1 semaine', price: 175, days: 7 },
    month: { label: '1 mois', price: 750, days: 30 },
  },
  payment: {
    accounts: [
      { operator: 'MTN Mobile Money', number: '', holder: '' },
      { operator: 'Moov Money', number: '', holder: '' },
    ],
    instructions:
      "1) Envoyez le montant exact du forfait au numéro ci-dessus.\n2) Notez la référence (ID) de la transaction reçue par SMS.\n3) Remplissez le formulaire ci-dessous. Votre accès est activé dès que le paiement est vérifié.",
  },
};

let db;
function loadDb() {
  db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : {};
  db.seq ??= 1;
  db.users ??= [];
  db.animes ??= [];
  db.episodes ??= [];
  db.payments ??= [];
  db.history ??= [];
  db.sessions ??= {};
  db.settings = { ...DEFAULT_SETTINGS, ...(db.settings || {}) };
  for (const e of db.episodes) if (e.season === undefined) e.season = 1;
}
let saveTimer = null;
function writeDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
  saveTimer = null;
}
function save() {
  if (!saveTimer) saveTimer = setTimeout(writeDb, 150);
}
function flush() {
  if (saveTimer) { clearTimeout(saveTimer); writeDb(); }
}
const nid = () => db.seq++;

loadDb();

// ───────────────────────── Utilitaires ─────────────────────────
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const now = () => new Date().toISOString();

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Requête trop volumineuse')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(bad('JSON invalide')); }
    });
    req.on('error', reject);
  });
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}
function checkPassword(pw, stored) {
  const [s, h] = String(stored).split(':');
  if (!s || !h) return false;
  const hash = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64);
  const ref = Buffer.from(h, 'hex');
  return ref.length === hash.length && crypto.timingSafeEqual(hash, ref);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function userFromReq(req) {
  const sid = parseCookies(req).sid;
  if (!sid) return null;
  const s = db.sessions[sid];
  if (!s) return null;
  if (s.exp < Date.now()) { delete db.sessions[sid]; return null; }
  return db.users.find((u) => u.id === s.userId) || null;
}

const subscribed = (u) => !!u && (u.role === 'admin' || (u.subscriptionEnd && new Date(u.subscriptionEnd) > new Date()));

function userView(u) {
  const eps = new Set(db.history.filter((h) => h.userId === u.id).map((h) => h.episodeId));
  const mins = db.history.filter((h) => h.userId === u.id).reduce((a, h) => a + (h.position || 0), 0) / 60;
  return {
    id: u.id, username: u.username, email: u.email, role: u.role, joinedDate: u.joinedDate,
    subscriptionEnd: u.subscriptionEnd || null, subscribed: subscribed(u),
    favorites: u.favorites || [],
    stats: {
      favorites: (u.favorites || []).length,
      episodesWatched: eps.size,
      watchMinutes: Math.round(mins),
      quizzes: (u.quizzes || []).length,
      downloads: (u.downloads || []).length,
    },
  };
}

function animeView(a) {
  const eps = db.episodes.filter((e) => e.animeId === a.id && hasVid(e));
  return {
    id: a.id, title: a.title, frenchTitle: a.frenchTitle, description: a.description, genre: a.genre,
    year: a.year, rating: a.rating, status: a.status, studio: a.studio, duration: a.duration,
    totalEpisodes: a.totalEpisodes, popularity: a.popularity, createdAt: a.createdAt,
    cover: a.coverFile ? `/media/cover/${a.coverFile}` : a.coverUrl || null,
    availableEpisodes: eps.length,
    seasonCount: new Set(eps.map((e) => e.season ?? 1)).size,
  };
}
const episodeView = (e) => ({
  id: e.id, animeId: e.animeId, season: e.season ?? 1, number: e.number, title: e.title, size: e.size || 0, linked: !!e.path,
  ext: hasVid(e) ? vidExt(e) : null, hasVideo: hasVid(e),
});

function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

// anti brute-force
const attempts = new Map();
function throttle(key, max = 10, windowMs = 10 * 60 * 1000) {
  const t = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset < t) { attempts.set(key, { n: 1, reset: t + windowMs }); return; }
  if (++a.n > max) throw new HttpError(429, 'Trop de tentatives, réessayez dans quelques minutes');
}
setInterval(() => { const t = Date.now(); for (const [k, v] of attempts) if (v.reset < t) attempts.delete(k); }, 60000).unref();

function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { userId: user.id, exp: Date.now() + SESSION_MS };
  save();
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
}

// ───────────────────────── Fichiers : envoi / réception ─────────────────────────
const VIDEO_MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime' };
const IMAGE_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function serveFile(req, res, file, mime, opts = {}) {
  let st;
  try { st = fs.statSync(file); } catch { throw new HttpError(404, 'Fichier introuvable'); }
  let start = 0, end = st.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] !== '' || m[2] !== '')) {
    if (m[1] === '') start = Math.max(0, st.size - +m[2]);
    else { start = +m[1]; if (m[2] !== '') end = Math.min(+m[2], end); }
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
  }
  const h = {
    'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
    'Cache-Control': opts.cache || 'private, max-age=0',
  };
  if (status === 206) h['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  if (opts.downloadName) h['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(opts.downloadName)}`;
  res.writeHead(status, h);
  if (req.method === 'HEAD') return res.end();
  const rs = fs.createReadStream(file, { start, end });
  rs.on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

async function receiveFile(req, dest, max) {
  const tmp = dest + '.part';
  let n = 0;
  req.on('data', (c) => { n += c.length; if (n > max) req.destroy(new Error('Fichier trop volumineux')); });
  try {
    await pipeline(req, fs.createWriteStream(tmp));
    if (n === 0) throw bad('Fichier vide');
    fs.renameSync(tmp, dest);
    return n;
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e instanceof HttpError ? e : bad(n > max ? 'Fichier trop volumineux' : 'Envoi interrompu');
  }
}

function extOf(req, allowed) {
  let name = '';
  try { name = decodeURIComponent(req.headers['x-filename'] || ''); } catch { /* ignore */ }
  let ext = path.extname(name).slice(1).toLowerCase();
  if (!allowed[ext]) {
    const ct = String(req.headers['content-type'] || '').split(';')[0];
    ext = Object.keys(allowed).find((k) => allowed[k] === ct) || '';
  }
  if (!allowed[ext]) throw bad('Format de fichier non accepté');
  return ext;
}
const hasVid = (e) => !!(e.file || e.path);
const vidPath = (e) => e.path || path.join(VIDEOS, e.file);
const vidExt = (e) => path.extname(e.path || e.file || '').slice(1).toLowerCase();
const rmFile = (dir, f) => f && fs.rmSync(path.join(dir, path.basename(f)), { force: true });

// ───────────────────────── Routeur ─────────────────────────
const routes = [];
function route(method, pattern, handler, opts = {}) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, ...opts });
}
const auth = { auth: true };
const admin = { auth: true, admin: true };

// ── Public ──
route('GET', '/api/stats', (c) => send(c.res, 200, {
  animes: db.animes.length,
  episodes: db.episodes.filter(hasVid).length,
}));

route('GET', '/api/genres', (c) => {
  const counts = {};
  for (const a of db.animes) for (const g of a.genre) counts[g] = (counts[g] || 0) + 1;
  send(c.res, 200, Object.entries(counts).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count));
});

route('GET', '/api/animes', (c) => {
  const q = c.query;
  const s = norm(q.get('search') || '').trim();
  const genre = norm(q.get('genre') || '');
  const status = q.get('status') || '';
  const onlyAvail = q.get('available') === '1';
  let list = db.animes.filter((a) => {
    if (genre && genre !== 'all' && !a.genre.some((g) => norm(g) === genre)) return false;
    if (status && status !== 'all' && a.status !== status) return false;
    if (s && !(norm(a.title).includes(s) || norm(a.frenchTitle).includes(s) || norm(a.description).includes(s) || a.genre.some((g) => norm(g).includes(s)))) return false;
    return true;
  }).map(animeView);
  if (onlyAvail) list = list.filter((a) => a.availableEpisodes > 0);
  const sorts = {
    popularity: (a, b) => b.popularity - a.popularity,
    rating: (a, b) => b.rating - a.rating,
    'rating-asc': (a, b) => a.rating - b.rating,
    title: (a, b) => a.title.localeCompare(b.title),
    'title-desc': (a, b) => b.title.localeCompare(a.title),
    year: (a, b) => b.year - a.year,
    'year-old': (a, b) => a.year - b.year,
    recent: (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)),
  };
  list.sort(sorts[q.get('sort')] || sorts.popularity);
  const limit = Math.min(100, Math.max(1, +q.get('limit') || 24));
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(pages, Math.max(1, +q.get('page') || 1));
  send(c.res, 200, { items: list.slice((page - 1) * limit, page * limit), total, page, pages });
});

route('GET', '/api/animes/:id', (c) => {
  const a = db.animes.find((x) => x.id === +c.params.id);
  if (!a) throw new HttpError(404, 'Anime introuvable');
  const hist = c.user ? db.history.filter((h) => h.userId === c.user.id) : [];
  const episodes = db.episodes.filter((e) => e.animeId === a.id).sort((x, y) => (x.season ?? 1) - (y.season ?? 1) || x.number - y.number)
    .map((e) => ({ ...episodeView(e), position: hist.find((h) => h.episodeId === e.id)?.position || 0 }));
  send(c.res, 200, { anime: animeView(a), episodes });
});

route('GET', '/api/plans', (c) => send(c.res, 200, {
  plans: db.settings.plans, currency: db.settings.currency,
  accounts: db.settings.payment.accounts.filter((a) => a.number),
  instructions: db.settings.payment.instructions, siteName: db.settings.siteName,
}));

route('GET', '/media/cover/:file', (c) => {
  const f = path.basename(c.params.file);
  serveFile(c.req, c.res, path.join(COVERS, f), IMAGE_MIME[path.extname(f).slice(1)] || 'application/octet-stream', { cache: 'public, max-age=86400' });
});

// Lecture en ligne : GRATUITE pour tout le monde
route('GET', '/media/stream/:id', (c) => {
  const e = db.episodes.find((x) => x.id === +c.params.id);
  if (!e || !hasVid(e)) throw new HttpError(404, 'Vidéo introuvable');
  // Le navigateur indique pourquoi il demande le fichier : seule la balise <video> est acceptée.
  // Ouvrir l'adresse directement, « enregistrer sous » ou un fetch() sont refusés. (Les outils sans cet en-tête ne sont pas bloqués.)
  const dest = c.req.headers['sec-fetch-dest'];
  if (dest && dest !== 'video') throw new HttpError(403, 'Lecture uniquement dans le lecteur du site. Le téléchargement est réservé aux abonnés.');
  serveFile(c.req, c.res, vidPath(e), VIDEO_MIME[vidExt(e)] || 'application/octet-stream');
});

// Téléchargement : abonnement actif requis
route('GET', '/media/download/:id', (c) => {
  if (!c.user) throw new HttpError(401, 'Connexion requise');
  if (!subscribed(c.user)) throw new HttpError(402, 'Abonnement requis pour télécharger');
  const e = db.episodes.find((x) => x.id === +c.params.id);
  if (!e || !hasVid(e)) throw new HttpError(404, 'Vidéo introuvable');
  const a = db.animes.find((x) => x.id === e.animeId);
  const ext = vidExt(e);
  if (!c.req.headers.range) {
    c.user.downloads ??= [];
    c.user.downloads.unshift({ id: nid(), animeId: e.animeId, episodeId: e.id, episodeSeason: e.season ?? 1, episodeNumber: e.number, date: now(), size: e.size || 0 });
    c.user.downloads = c.user.downloads.slice(0, 200);
    save();
  }
  const name = `${(a?.title || 'anime').replace(/[\\/:*?"<>|]/g, '')} - S${String(e.season ?? 1).padStart(2, '0')}E${String(e.number).padStart(2, '0')}.${ext}`;
  serveFile(c.req, c.res, vidPath(e), VIDEO_MIME[ext] || 'application/octet-stream', { downloadName: name });
}, { auth: true });

// ── Comptes ──
route('POST', '/api/register', async (c) => {
  const b = await c.body();
  const username = String(b.username || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!/^[\w.-]{3,20}$/.test(username)) throw bad("Nom d'utilisateur : 3 à 20 caractères (lettres, chiffres, . _ -)");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Email invalide');
  if (password.length < 8) throw bad('Le mot de passe doit faire au moins 8 caractères');
  if (db.users.some((u) => u.email === email)) throw bad('Cet email est déjà utilisé');
  if (db.users.some((u) => norm(u.username) === norm(username))) throw bad("Ce nom d'utilisateur est déjà pris");
  throttle('reg:' + clientIp(c.req), 10, 60 * 60 * 1000);
  const user = {
    id: nid(), username, email, password: hashPassword(password), role: 'user', joinedDate: now(),
    favorites: [], quizzes: [], downloads: [], subscriptionEnd: null,
  };
  db.users.push(user);
  startSession(c.req, c.res, user);
  save();
  send(c.res, 201, { user: userView(user) });
});

route('POST', '/api/login', async (c) => {
  const b = await c.body();
  const email = String(b.email || '').trim().toLowerCase();
  throttle('login:' + clientIp(c.req) + ':' + email);
  throttle('login:' + email, 15);
  const user = db.users.find((u) => u.email === email);
  if (!user || !checkPassword(String(b.password || ''), user.password)) throw new HttpError(401, 'Email ou mot de passe incorrect');
  startSession(c.req, c.res, user);
  send(c.res, 200, { user: userView(user) });
});

route('POST', '/api/logout', (c) => {
  const sid = parseCookies(c.req).sid;
  if (sid) { delete db.sessions[sid]; save(); }
  c.res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  send(c.res, 200, { ok: true });
});

route('GET', '/api/me', (c) => send(c.res, 200, { user: c.user ? userView(c.user) : null }));

route('POST', '/api/me/password', async (c) => {
  const b = await c.body();
  if (!checkPassword(String(b.current || ''), c.user.password)) throw bad('Mot de passe actuel incorrect');
  if (String(b.next || '').length < 8) throw bad('Le nouveau mot de passe doit faire au moins 8 caractères');
  c.user.password = hashPassword(b.next);
  const keep = parseCookies(c.req).sid;
  for (const [t, s] of Object.entries(db.sessions)) if (s.userId === c.user.id && t !== keep) delete db.sessions[t];
  save();
  send(c.res, 200, { ok: true });
}, auth);

route('DELETE', '/api/me', async (c) => {
  const b = await c.body();
  if (c.user.role === 'admin') throw bad('Le compte administrateur ne peut pas être supprimé ici');
  if (!checkPassword(String(b.password || ''), c.user.password)) throw bad('Mot de passe incorrect');
  db.users = db.users.filter((u) => u.id !== c.user.id);
  db.history = db.history.filter((h) => h.userId !== c.user.id);
  for (const [t, s] of Object.entries(db.sessions)) if (s.userId === c.user.id) delete db.sessions[t];
  c.res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  save();
  send(c.res, 200, { ok: true });
}, auth);

// ── Favoris ──
route('GET', '/api/favorites', (c) => send(c.res, 200, {
  items: (c.user.favorites || []).map((id) => db.animes.find((a) => a.id === id)).filter(Boolean).map(animeView),
}), auth);

route('POST', '/api/favorites/:id', (c) => {
  const id = +c.params.id;
  if (!db.animes.some((a) => a.id === id)) throw new HttpError(404, 'Anime introuvable');
  c.user.favorites ??= [];
  const i = c.user.favorites.indexOf(id);
  if (i >= 0) c.user.favorites.splice(i, 1); else c.user.favorites.push(id);
  save();
  send(c.res, 200, { favorite: i < 0 });
}, auth);

// ── Historique ──
route('GET', '/api/history', (c) => {
  const items = db.history.filter((h) => h.userId === c.user.id).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 50)
    .map((h) => {
      const e = db.episodes.find((x) => x.id === h.episodeId);
      const a = e && db.animes.find((x) => x.id === e.animeId);
      return e && a ? { id: h.id, position: h.position, date: h.date, episode: episodeView(e), anime: animeView(a) } : null;
    }).filter(Boolean);
  send(c.res, 200, { items });
}, auth);

route('POST', '/api/history', async (c) => {
  const b = await c.body();
  const e = db.episodes.find((x) => x.id === +b.episodeId);
  if (!e) throw new HttpError(404, 'Épisode introuvable');
  let h = db.history.find((x) => x.userId === c.user.id && x.episodeId === e.id);
  if (!h) {
    h = { id: nid(), userId: c.user.id, episodeId: e.id, animeId: e.animeId, position: 0, date: now() };
    db.history.push(h);
    const mine = db.history.filter((x) => x.userId === c.user.id);
    if (mine.length > 200) {
      const drop = new Set(mine.sort((p, q) => p.date.localeCompare(q.date)).slice(0, mine.length - 200).map((x) => x.id));
      db.history = db.history.filter((x) => !drop.has(x.id));
    }
  }
  h.position = Math.max(0, Math.floor(+b.position || 0));
  h.date = now();
  save();
  send(c.res, 200, { ok: true });
}, auth);

route('DELETE', '/api/history', (c) => {
  db.history = db.history.filter((h) => h.userId !== c.user.id);
  save();
  send(c.res, 200, { ok: true });
}, auth);

route('DELETE', '/api/history/:id', (c) => {
  db.history = db.history.filter((h) => !(h.userId === c.user.id && h.id === +c.params.id));
  save();
  send(c.res, 200, { ok: true });
}, auth);

// ── Téléchargements & quiz ──
route('GET', '/api/downloads', (c) => {
  const items = (c.user.downloads || []).map((d) => {
    const a = db.animes.find((x) => x.id === d.animeId);
    const e = db.episodes.find((x) => x.id === d.episodeId);
    return a ? { ...d, anime: animeView(a), available: !!(e && hasVid(e)) } : null;
  }).filter(Boolean);
  send(c.res, 200, { items });
}, auth);

route('GET', '/api/quiz', (c) => send(c.res, 200, { items: c.user.quizzes || [] }), auth);
route('POST', '/api/quiz', async (c) => {
  const b = await c.body();
  c.user.quizzes ??= [];
  c.user.quizzes.unshift({
    id: nid(), date: now(), profileType: String(b.profileType || '').slice(0, 60),
    matchScore: Math.max(0, Math.min(100, +b.matchScore || 0)),
    genres: Array.isArray(b.genres) ? b.genres.slice(0, 6).map((g) => String(g).slice(0, 30)) : [],
  });
  c.user.quizzes = c.user.quizzes.slice(0, 10);
  save();
  send(c.res, 201, { ok: true });
}, auth);

// ── Paiements (utilisateur) ──
route('GET', '/api/payments', (c) => send(c.res, 200, {
  items: db.payments.filter((p) => p.userId === c.user.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
}), auth);

route('POST', '/api/payments', async (c) => {
  const b = await c.body();
  const plan = db.settings.plans[b.plan];
  if (!plan) throw bad('Forfait invalide');
  const operator = String(b.operator || '').trim().slice(0, 40);
  const phone = String(b.phone || '').trim();
  const reference = String(b.reference || '').trim();
  if (!operator) throw bad('Choisissez un opérateur');
  if (!/^[+\d\s-]{6,20}$/.test(phone)) throw bad("Numéro de téléphone de l'expéditeur invalide");
  if (reference.length < 4 || reference.length > 60) throw bad('Référence de transaction invalide (4 à 60 caractères)');
  if (db.payments.some((p) => norm(p.reference) === norm(reference))) throw bad('Cette référence a déjà été soumise');
  if (db.payments.filter((p) => p.userId === c.user.id && p.status === 'pending').length >= 5) throw bad('Trop de paiements en attente de vérification');
  const p = {
    id: nid(), userId: c.user.id, username: c.user.username, plan: b.plan, planLabel: plan.label,
    amount: plan.price, days: plan.days, operator, phone, reference, status: 'pending', createdAt: now(),
  };
  db.payments.push(p);
  save();
  send(c.res, 201, { payment: p });
}, auth);

// ───────────── Administration ─────────────
route('GET', '/api/admin/stats', (c) => {
  const approved = db.payments.filter((p) => p.status === 'approved');
  send(c.res, 200, {
    users: db.users.length,
    animes: db.animes.length,
    episodes: db.episodes.filter(hasVid).length,
    storageBytes: db.episodes.reduce((a, e) => a + (e.size || 0), 0),
    pendingPayments: db.payments.filter((p) => p.status === 'pending').length,
    activeSubscribers: db.users.filter((u) => u.role !== 'admin' && subscribed(u)).length,
    revenue: approved.reduce((a, p) => a + p.amount, 0),
    revenueMonth: approved.filter((p) => p.reviewedAt && p.reviewedAt.slice(0, 7) === now().slice(0, 7)).reduce((a, p) => a + p.amount, 0),
    currency: db.settings.currency,
  });
}, admin);

function cleanAnime(b, base = {}) {
  const title = String(b.title ?? base.title ?? '').trim();
  if (!title) throw bad('Le titre est requis');
  const genre = Array.isArray(b.genre) ? b.genre : String(b.genre ?? (base.genre || []).join(',')).split(',');
  const num = (v, d, lo, hi) => { const n = Number(v ?? d); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const status = b.status ?? base.status ?? 'En cours';
  if (!['En cours', 'Terminé', 'En pause'].includes(status)) throw bad('Statut invalide');
  return {
    title: title.slice(0, 120),
    frenchTitle: String(b.frenchTitle ?? base.frenchTitle ?? title).trim().slice(0, 120) || title,
    description: String(b.description ?? base.description ?? '').trim().slice(0, 3000),
    genre: [...new Set(genre.map((g) => String(g).trim()).filter(Boolean))].slice(0, 10),
    year: Math.round(num(b.year, base.year ?? new Date().getFullYear(), 1950, 2100)),
    rating: Math.round(num(b.rating, base.rating ?? 0, 0, 10) * 10) / 10,
    status,
    studio: String(b.studio ?? base.studio ?? '').trim().slice(0, 100),
    duration: String(b.duration ?? base.duration ?? '24 min').trim().slice(0, 20),
    totalEpisodes: Math.round(num(b.totalEpisodes, base.totalEpisodes ?? 0, 0, 5000)),
    popularity: Math.round(num(b.popularity, base.popularity ?? 50, 0, 100)),
  };
}

route('POST', '/api/admin/animes', async (c) => {
  const a = { id: nid(), ...cleanAnime(await c.body()), coverFile: null, coverUrl: null, createdAt: now() };
  db.animes.push(a);
  save();
  send(c.res, 201, { anime: animeView(a) });
}, admin);

route('PUT', '/api/admin/animes/:id', async (c) => {
  const a = db.animes.find((x) => x.id === +c.params.id);
  if (!a) throw new HttpError(404, 'Anime introuvable');
  Object.assign(a, cleanAnime(await c.body(), a));
  save();
  send(c.res, 200, { anime: animeView(a) });
}, admin);

route('DELETE', '/api/admin/animes/:id', (c) => {
  const id = +c.params.id;
  const a = db.animes.find((x) => x.id === id);
  if (!a) throw new HttpError(404, 'Anime introuvable');
  for (const e of db.episodes.filter((x) => x.animeId === id)) rmFile(VIDEOS, e.file);
  rmFile(COVERS, a.coverFile);
  const epIds = new Set(db.episodes.filter((x) => x.animeId === id).map((x) => x.id));
  db.episodes = db.episodes.filter((x) => x.animeId !== id);
  db.history = db.history.filter((h) => !epIds.has(h.episodeId));
  db.animes = db.animes.filter((x) => x.id !== id);
  for (const u of db.users) u.favorites = (u.favorites || []).filter((f) => f !== id);
  save();
  send(c.res, 200, { ok: true });
}, admin);

route('PUT', '/api/admin/animes/:id/cover', async (c) => {
  const a = db.animes.find((x) => x.id === +c.params.id);
  if (!a) throw new HttpError(404, 'Anime introuvable');
  const ext = extOf(c.req, IMAGE_MIME);
  const file = `${a.id}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  await receiveFile(c.req, path.join(COVERS, file), MAX_COVER);
  rmFile(COVERS, a.coverFile);
  a.coverFile = file;
  save();
  send(c.res, 200, { anime: animeView(a) });
}, admin);

const seasonOk = (v) => { const n = Math.floor(+v); return n >= 0 && n <= 50 ? n : null; };
const sLabel = (s) => (s === 0 ? 'Spéciaux' : 'Saison ' + s);

route('POST', '/api/admin/animes/:id/episodes', async (c) => {
  const a = db.animes.find((x) => x.id === +c.params.id);
  if (!a) throw new HttpError(404, 'Anime introuvable');
  const b = await c.body();
  const number = Math.floor(+b.number);
  const season = b.season === undefined || b.season === '' ? 1 : seasonOk(b.season);
  if (season === null) throw bad('Numéro de saison invalide (0 à 50 ; 0 = spéciaux)');
  if (!(number >= 1 && number <= 5000)) throw bad("Numéro d'épisode invalide");
  if (db.episodes.some((e) => e.animeId === a.id && (e.season ?? 1) === season && e.number === number)) throw bad(`L'épisode ${number} existe déjà (${sLabel(season)})`);
  const e = { id: nid(), animeId: a.id, season, number, title: String(b.title || `Épisode ${number}`).trim().slice(0, 120), file: null, path: null, size: 0, createdAt: now() };
  db.episodes.push(e);
  a.totalEpisodes = Math.max(a.totalEpisodes, db.episodes.filter((x) => x.animeId === a.id).length);
  save();
  send(c.res, 201, { episode: episodeView(e) });
}, admin);

route('PUT', '/api/admin/episodes/:id', async (c) => {
  const e = db.episodes.find((x) => x.id === +c.params.id);
  if (!e) throw new HttpError(404, 'Épisode introuvable');
  const b = await c.body();
  const season = b.season === undefined ? (e.season ?? 1) : seasonOk(b.season);
  const number = b.number === undefined ? e.number : Math.floor(+b.number);
  if (season === null) throw bad('Numéro de saison invalide');
  if (!(number >= 1 && number <= 5000)) throw bad('Numéro invalide');
  if (db.episodes.some((x) => x.animeId === e.animeId && (x.season ?? 1) === season && x.number === number && x.id !== e.id)) throw bad(`L'épisode ${number} existe déjà (${sLabel(season)})`);
  e.season = season; e.number = number;
  if (b.title !== undefined) e.title = String(b.title).trim().slice(0, 120) || `Épisode ${e.number}`;
  save();
  send(c.res, 200, { episode: episodeView(e) });
}, admin);

route('PUT', '/api/admin/episodes/:id/video', async (c) => {
  const e = db.episodes.find((x) => x.id === +c.params.id);
  if (!e) throw new HttpError(404, 'Épisode introuvable');
  const ext = extOf(c.req, VIDEO_MIME);
  const file = `${e.id}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const size = await receiveFile(c.req, path.join(VIDEOS, file), MAX_VIDEO);
  rmFile(VIDEOS, e.file);
  e.file = file; e.path = null; e.size = size;
  save();
  send(c.res, 200, { episode: episodeView(e) });
}, admin);

route('DELETE', '/api/admin/episodes/:id', (c) => {
  const e = db.episodes.find((x) => x.id === +c.params.id);
  if (!e) throw new HttpError(404, 'Épisode introuvable');
  rmFile(VIDEOS, e.file);
  db.episodes = db.episodes.filter((x) => x.id !== e.id);
  db.history = db.history.filter((h) => h.episodeId !== e.id);
  save();
  send(c.res, 200, { ok: true });
}, admin);

route('GET', '/api/admin/payments', (c) => {
  const st = c.query.get('status');
  const items = db.payments.filter((p) => !st || st === 'all' || p.status === st).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  send(c.res, 200, { items });
}, admin);

route('POST', '/api/admin/payments/:id/approve', (c) => {
  const p = db.payments.find((x) => x.id === +c.params.id);
  if (!p) throw new HttpError(404, 'Paiement introuvable');
  if (p.status !== 'pending') throw bad('Ce paiement a déjà été traité');
  const u = db.users.find((x) => x.id === p.userId);
  if (!u) throw bad('Utilisateur introuvable');
  const base = Math.max(Date.now(), u.subscriptionEnd ? new Date(u.subscriptionEnd).getTime() : 0);
  u.subscriptionEnd = new Date(base + p.days * DAY).toISOString();
  p.status = 'approved'; p.reviewedAt = now();
  save();
  send(c.res, 200, { payment: p, subscriptionEnd: u.subscriptionEnd });
}, admin);

route('POST', '/api/admin/payments/:id/reject', async (c) => {
  const p = db.payments.find((x) => x.id === +c.params.id);
  if (!p) throw new HttpError(404, 'Paiement introuvable');
  if (p.status !== 'pending') throw bad('Ce paiement a déjà été traité');
  const b = await c.body();
  p.status = 'rejected'; p.reviewedAt = now(); p.reason = String(b.reason || '').slice(0, 200);
  save();
  send(c.res, 200, { payment: p });
}, admin);

route('GET', '/api/admin/users', (c) => send(c.res, 200, {
  items: db.users.map((u) => ({
    id: u.id, username: u.username, email: u.email, role: u.role, joinedDate: u.joinedDate,
    subscriptionEnd: u.subscriptionEnd || null, subscribed: subscribed(u), downloads: (u.downloads || []).length,
  })).sort((a, b) => b.joinedDate.localeCompare(a.joinedDate)),
}), admin);

route('POST', '/api/admin/users/:id/grant', async (c) => {
  const u = db.users.find((x) => x.id === +c.params.id);
  if (!u) throw new HttpError(404, 'Utilisateur introuvable');
  const days = Math.floor(+(await c.body()).days);
  if (!(days >= 1 && days <= 3650)) throw bad('Nombre de jours invalide');
  const base = Math.max(Date.now(), u.subscriptionEnd ? new Date(u.subscriptionEnd).getTime() : 0);
  u.subscriptionEnd = new Date(base + days * DAY).toISOString();
  save();
  send(c.res, 200, { subscriptionEnd: u.subscriptionEnd });
}, admin);

route('POST', '/api/admin/users/:id/revoke', (c) => {
  const u = db.users.find((x) => x.id === +c.params.id);
  if (!u) throw new HttpError(404, 'Utilisateur introuvable');
  u.subscriptionEnd = null;
  save();
  send(c.res, 200, { ok: true });
}, admin);

route('GET', '/api/admin/settings', (c) => send(c.res, 200, { settings: db.settings }), admin);
route('PUT', '/api/admin/settings', async (c) => {
  const b = await c.body();
  const s = db.settings;
  if (b.siteName !== undefined) s.siteName = String(b.siteName).trim().slice(0, 40) || s.siteName;
  if (b.currency !== undefined) s.currency = String(b.currency).trim().slice(0, 10) || s.currency;
  for (const k of ['week', 'month']) {
    const p = b.plans?.[k];
    if (!p) continue;
    const price = Math.floor(+p.price);
    if (!(price >= 0 && price <= 10000000)) throw bad('Prix invalide');
    s.plans[k] = { label: String(p.label || s.plans[k].label).slice(0, 30), price, days: s.plans[k].days };
  }
  if (b.payment) {
    if (Array.isArray(b.payment.accounts)) {
      s.payment.accounts = b.payment.accounts.slice(0, 8).map((a) => ({
        operator: String(a.operator || '').trim().slice(0, 40), number: String(a.number || '').trim().slice(0, 30), holder: String(a.holder || '').trim().slice(0, 60),
      })).filter((a) => a.operator);
    }
    if (b.payment.instructions !== undefined) s.payment.instructions = String(b.payment.instructions).slice(0, 1500);
  }
  save();
  send(c.res, 200, { settings: s });
}, admin);

// ───────────── Bibliothèque : import d'un dossier existant (les fichiers ne sont PAS copiés) ─────────────
const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
const vidExtOk = (name) => !!VIDEO_MIME[path.extname(name).slice(1).toLowerCase()];
const slug = (s) => norm(String(s).replace(/[×✕✖]/g, 'x')).replace(/[^a-z0-9]/g, '');

function realDir(p) {
  p = String(p || '').trim();
  if (p === '~') p = os.homedir(); else if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  if (!p || !path.isAbsolute(p)) throw bad('Indiquez un chemin complet, par exemple /Users/vous/Anime');
  let r;
  try { r = fs.realpathSync(p); } catch { throw bad('Dossier introuvable : ' + p); }
  if (!fs.statSync(r).isDirectory()) throw bad("Ce chemin n'est pas un dossier");
  return r;
}
function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch { throw bad("Accès refusé à ce dossier. Sur Mac : Réglages Système > Confidentialité et sécurité > Accès complet au disque > autorisez « Terminal »."); }
}
function statSafe(p) { try { return fs.statSync(p); } catch { return null; } }

function inside(root, p) { try { return fs.realpathSync(p).startsWith(root + path.sep); } catch { return false; } }
function walkVideos(dir, depth, out, root) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of ents) {
    if (d.name.startsWith('.') || out.length >= 20000) continue;
    const full = path.join(dir, d.name);
    const st = statSafe(full);
    if (!st) continue;
    if (st.isDirectory()) { if (depth < 4 && inside(root, full)) walkVideos(full, depth + 1, out, root); }
    else if (st.isFile() && vidExtOk(d.name) && inside(root, full)) out.push({ full, size: st.size });
  }
  return out;
}

function cleanTitle(s) {
  s = String(s).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  s = / /.test(s.trim()) ? s.replace(/_/g, ' ') : s.replace(/[._]/g, ' ');
  return s.replace(/\s+/g, ' ').replace(/^[\s\-–]+|[\s\-–:]+$/g, '').trim();
}

/** « Naruto Saison 2 » → { title: 'Naruto', season: 2 } */
function splitSeason(name) {
  const t = cleanTitle(name);
  let m = /^(.+?)[\s:–-]+(?:season|saison|s)\s*(\d{1,2})$/i.exec(t);
  if (m) return { title: m[1].trim(), season: +m[2] };
  m = /^(.+?)[\s:–-]+(\d{1,2})(?:st|nd|rd|th|e|ème|eme)\s+(?:season|saison)$/i.exec(t);
  if (m) return { title: m[1].trim(), season: +m[2] };
  return { title: t, season: null };
}
const SEASON_DIR = /^(?:(?:season|saison)[\s._-]*(\d{1,2})|s(\d{1,2}))(?:\b|$)/i;
const SPECIAL_DIR = /^(?:specials?|sp[eé]ciaux|ova|oav|extras?|bonus)$/i;

/** Devine le numéro d'épisode (et la saison si le nom contient S01E05). */
function guessEpisode(file) {
  let s = path.basename(file, path.extname(file)).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  if (!/ /.test(s.trim())) s = s.replace(/[._]/g, ' ');
  s = s.replace(/\b\d{3,4}p\b|\b[hx]\.?26[45]\b|\b\d+\s?bit\b|\b\d\.\d\b|\bv\d\b|\b(?:19|20)\d{2}\b/gi, ' ');
  let m;
  if ((m = /S(\d{1,2})\s*E(\d{1,4})(?!\d)/i.exec(s))) return { n: +m[2], season: +m[1], idx: m.index };
  if ((m = /(?:^|[\s_-])(?:episode|épisode|ep|e)[\s._-]*(\d{1,4})(?!\d)/i.exec(s))) return { n: +m[1], idx: m.index };
  const all = (re) => { const out = []; let x; const g = new RegExp(re.source, 'g'); while ((x = g.exec(s))) out.push(x); return out; };
  let last = all(/\s-\s*(\d{1,4})(?!\d)/).pop();
  if (last) return { n: +last[1], idx: last.index };
  last = all(/(?<!\d)(\d{1,4})(?!\d)/).pop();
  if (last) return { n: +last[1], idx: last.index };
  return { n: null, idx: s.length };
}

/** Saison d'un fichier : S02E05 dans le nom > dossier « Season 2 » / « Spéciaux » > saison du nom de dossier > 1 */
function seasonOf(rel, fromFolder) {
  const g = guessEpisode(rel);
  if (g.season !== undefined) return g.season;
  const dirs = path.dirname(rel).split(path.sep).filter((x) => x && x !== '.');
  for (let i = dirs.length - 1; i >= 0; i--) {
    const m = SEASON_DIR.exec(dirs[i]);
    if (m) return +(m[1] || m[2]);
    if (SPECIAL_DIR.test(dirs[i])) return 0;
  }
  return fromFolder || 1;
}

function scanLibrary(root) {
  const groups = new Map();
  const add = (title, folder, f) => {
    const key = slug(title) || folder;
    if (!groups.has(key)) groups.set(key, { folder, title, files: [] });
    groups.get(key).files.push(f);
  };
  const entries = listDir(root).filter((d) => !d.name.startsWith('.'));
  const dirNames = [];
  for (const d of entries) {
    const full = path.join(root, d.name);
    const st = statSafe(full);
    if (!st) continue;
    if (st.isDirectory()) { if (inside(root, full)) dirNames.push(d.name); }
    else if (st.isFile() && vidExtOk(d.name) && inside(root, full)) {
      const g = guessEpisode(d.name);
      const base = path.basename(d.name, path.extname(d.name)).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
      const sp = splitSeason(g.n === null ? base : base.slice(0, Math.max(0, g.idx)).trim() || base);
      add(sp.title, sp.title, { full, size: st.size, fromFolder: sp.season });
    }
  }
  // le dossier choisi ne contient que « Saison 1, Saison 2… » → c'est l'anime lui-même
  if (dirNames.length && dirNames.every((n) => SEASON_DIR.test(n) || SPECIAL_DIR.test(n)) && !groups.size) {
    const t = cleanTitle(path.basename(root));
    for (const n of dirNames) for (const v of walkVideos(path.join(root, n), 1, [], root)) add(t, path.basename(root), { ...v, fromFolder: null });
  } else {
    for (const n of dirNames) {
      // dossier « S01 », « Saison 2 », « OVA » seul : il appartient à l'anime du dossier choisi
      const only = SEASON_DIR.exec(n) || SPECIAL_DIR.test(n);
      const sp = only ? { title: cleanTitle(path.basename(root)), season: null } : splitSeason(n);
      for (const v of walkVideos(path.join(root, n), 1, [], root)) add(sp.title, sp.title, { ...v, fromFolder: sp.season });
    }
  }

  const animes = db.animes.map((a) => ({ a, keys: [slug(a.title), slug(a.frenchTitle)].filter((k) => k.length >= 3) }));
  const out = [];
  for (const g of groups.values()) {
    for (const f of g.files) f.rel = path.relative(root, f.full);
    g.files.sort((x, y) => natural(x.rel, y.rel));
    for (const f of g.files) { f.season = seasonOf(f.rel, f.fromFolder); f.number = guessEpisode(f.full).n; }
    let renumbered = false;
    for (const s of new Set(g.files.map((f) => f.season))) {
      const fs_ = g.files.filter((f) => f.season === s);
      const nums = fs_.map((f) => f.number);
      if (nums.some((n) => n === null || n < 1) || new Set(nums).size !== nums.length) { fs_.forEach((f, i) => { f.number = i + 1; }); renumbered = true; }
    }
    const k = slug(g.title);
    const hit = animes.find((x) => x.keys.includes(k)) || animes.find((x) => k.length >= 5 && x.keys.some((y) => y.length >= 5 && (y.includes(k) || k.includes(y))));
    const have = hit ? new Set(db.episodes.filter((e) => e.animeId === hit.a.id && hasVid(e)).map((e) => `${e.season ?? 1}:${e.number}`)) : new Set();
    out.push({
      folder: g.folder, title: g.title, matchId: hit ? hit.a.id : null, matchTitle: hit ? hit.a.title : null, renumbered,
      seasons: [...new Set(g.files.map((f) => f.season))].sort((a, b) => a - b),
      totalSize: g.files.reduce((s, f) => s + f.size, 0),
      files: g.files.map((f) => ({ rel: f.rel, size: f.size, season: f.season, number: f.number, exists: have.has(`${f.season}:${f.number}`) })),
    });
  }
  out.sort((a, b) => natural(a.title, b.title));
  return out;
}

route('GET', '/api/admin/library/browse', (c) => {
  const dir = realDir(c.query.get('path') || os.homedir());
  const ents = listDir(dir).filter((d) => !d.name.startsWith('.'));
  const dirs = ents.filter((d) => d.isDirectory() || (d.isSymbolicLink() && statSafe(path.join(dir, d.name))?.isDirectory())).map((d) => d.name).sort(natural);
  const videos = ents.filter((d) => (d.isFile() || d.isSymbolicLink()) && vidExtOk(d.name)).length;
  send(c.res, 200, { path: dir, parent: path.dirname(dir) !== dir ? path.dirname(dir) : null, dirs, videos, home: os.homedir() });
}, admin);

route('POST', '/api/admin/library/scan', async (c) => {
  const root = realDir((await c.body()).path);
  const groups = scanLibrary(root);
  send(c.res, 200, { root, groups, totalFiles: groups.reduce((s, g) => s + g.files.length, 0) });
}, admin);

route('POST', '/api/admin/library/import', async (c) => {
  const b = await c.body();
  const root = realDir(b.root);
  if (!Array.isArray(b.groups) || !b.groups.length) throw bad('Rien à importer');
  let createdAnimes = 0, added = 0, skipped = 0;
  for (const g of b.groups.slice(0, 500)) {
    // valider chaque fichier : doit rester DANS le dossier choisi et être une vidéo
    const files = [];
    for (const f of Array.isArray(g.files) ? g.files : []) {
      let full;
      try { full = fs.realpathSync(path.join(root, String(f.rel || ''))); } catch { skipped++; continue; }
      const st = statSafe(full);
      const n = Math.floor(+f.number);
      const season = f.season === undefined ? 1 : Math.floor(+f.season);
      if (!full.startsWith(root + path.sep) || !st || !st.isFile() || !vidExtOk(full) || !(n >= 1 && n <= 5000) || !(season >= 0 && season <= 50)) { skipped++; continue; }
      files.push({ full, n, season, size: st.size });
    }
    if (!files.length) continue;
    let anime = g.animeId ? db.animes.find((a) => a.id === +g.animeId) : null;
    if (g.animeId && !anime) throw bad('Anime associé introuvable');
    if (!anime) {
      const title = String(g.title || '').trim();
      if (!title) throw bad('Un anime à créer n\'a pas de titre');
      anime = { id: nid(), ...cleanAnime({ title, totalEpisodes: files.length, status: 'En cours', rating: 0, popularity: 50 }), coverFile: null, coverUrl: null, createdAt: now() };
      db.animes.push(anime);
      createdAnimes++;
    }
    const seen = new Set();
    for (const f of files) {
      const key = f.season + ':' + f.n;
      if (seen.has(key)) { skipped++; continue; }
      seen.add(key);
      const ex = db.episodes.find((e) => e.animeId === anime.id && (e.season ?? 1) === f.season && e.number === f.n);
      if (ex && hasVid(ex)) { skipped++; continue; }
      if (ex) { ex.path = f.full; ex.size = f.size; }
      else db.episodes.push({ id: nid(), animeId: anime.id, season: f.season, number: f.n, title: `Épisode ${f.n}`, file: null, path: f.full, size: f.size, createdAt: now() });
      added++;
    }
    anime.totalEpisodes = Math.max(anime.totalEpisodes, db.episodes.filter((e) => e.animeId === anime.id).length);
  }
  save();
  send(c.res, 200, { createdAnimes, added, skipped });
}, admin);

// ───────────────────────── Fichiers statiques ─────────────────────────
const MIME = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8',
};
function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Méthode non autorisée');
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/admin') pathname = '/admin.html';
  const file = path.normalize(path.join(PUBLIC, pathname));
  if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(403, 'Interdit');
  let st;
  try { st = fs.statSync(file); } catch { st = null; }
  if (!st || !st.isFile()) throw new HttpError(404, 'Page introuvable');
  const ext = path.extname(file).slice(1);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ───────────────────────── Serveur HTTP ─────────────────────────
const server = http.createServer(async (req, res) => {
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    const url = new URL(req.url, 'http://localhost');
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw bad('URL invalide'); }

    if (pathname.startsWith('/api/') || pathname.startsWith('/media/')) {
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      for (const r of routes) {
        if (r.method !== method) continue;
        const m = r.re.exec(pathname);
        if (!m) continue;
        const user = userFromReq(req);
        if (r.auth && !user) throw new HttpError(401, 'Connexion requise');
        if (r.admin && user.role !== 'admin') throw new HttpError(403, 'Accès réservé à l\'administrateur');
        const params = {};
        r.keys.forEach((k, i) => (params[k] = m[i + 1]));
        let cached;
        const ctx = { req, res, user, params, query: url.searchParams, body: () => (cached ??= readJson(req)) };
        await r.handler(ctx);
        return;
      }
      throw new HttpError(404, 'Introuvable');
    }
    serveStatic(req, res, pathname);
  } catch (e) {
    if (res.headersSent) { res.destroy(); return; }
    const status = e.status || 500;
    if (!e.status) console.error(e);
    if ((req.url || '').startsWith('/api/') || (req.url || '').startsWith('/media/')) send(res, status, { error: e.status ? e.message : 'Erreur serveur' });
    else {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:4rem"><h1>${status}</h1><p>${e.status ? e.message : 'Erreur serveur'}</p><a href="/">Retour à l'accueil</a>`);
    }
  }
});
server.requestTimeout = 0;      // uploads de gros fichiers vidéo
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

// ───────────────────────── Démarrage ─────────────────────────
function bootstrap() {
  for (const [t, s] of Object.entries(db.sessions)) if (s.exp < Date.now()) delete db.sessions[t];

  if (!db.users.some((u) => u.role === 'admin')) {
    const email = (process.env.ADMIN_EMAIL || 'admin@free-anime.local').toLowerCase();
    const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    db.users.push({
      id: nid(), username: 'admin', email, password: hashPassword(password), role: 'admin', joinedDate: now(),
      favorites: [], quizzes: [], downloads: [], subscriptionEnd: null,
    });
    const note = `Compte administrateur créé\nEmail : ${email}\nMot de passe : ${password}\n(changez-le dans Profil > Paramètres puis supprimez ce fichier)\n`;
    fs.writeFileSync(path.join(DATA, 'ADMIN-PREMIERE-CONNEXION.txt'), note);
    console.log('\n' + '='.repeat(56) + '\n' + note + '='.repeat(56) + '\n');
  }

  if (!db.animes.length) {
    const seedFile = path.join(ROOT, 'seed-animes.json');
    if (fs.existsSync(seedFile)) {
      for (const a of JSON.parse(fs.readFileSync(seedFile, 'utf8'))) {
        db.animes.push({ id: nid(), ...cleanAnime(a), coverFile: null, coverUrl: null, createdAt: now() });
      }
      console.log(`${db.animes.length} anime importés depuis seed-animes.json (sans vidéo, à compléter dans l'admin)`);
    }
  }
  writeDb();
}
bootstrap();

if (process.env.VERCEL) {
  module.exports = server;
} else {
  server.listen(PORT, HOST, () => {
    console.log(`FREE ANIME est lancé :\n  Sur ce PC       : http://localhost:${PORT}\n  Administration  : http://localhost:${PORT}/admin`);
    for (const list of Object.values(os.networkInterfaces()))
      for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log(`  Réseau local    : http://${i.address}:${PORT}`);
    console.log(`  Données/vidéos  : ${DATA}\n`);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flush(); process.exit(0); });
process.on('exit', flush);
