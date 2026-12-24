/* FREE ANIME - script partagé (API, en-tête, pied de page, cartes) */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let ME = null;
let SITE = { siteName: 'FREE ANIME', currency: 'FCFA' };

async function api(path, opts = {}) {
    const o = { credentials: 'same-origin', ...opts, headers: { ...(opts.headers || {}) } };
    if (opts.json !== undefined) {
        o.method = o.method || 'POST';
        o.headers['Content-Type'] = 'application/json';
        o.body = JSON.stringify(opts.json);
    }
    let r;
    try { r = await fetch(path, o); } catch { throw new Error('Serveur injoignable'); }
    let data = {};
    try { data = await r.json(); } catch { /* vide */ }
    if (!r.ok) { const e = new Error(data.error || `Erreur ${r.status}`); e.status = r.status; throw e; }
    return data;
}

function toast(msg, type = 'info') {
    let box = $('#toasts');
    if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.appendChild(box); }
    const t = document.createElement('div');
    t.className = 'toast ' + type;
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => t.remove(), 4500);
}

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }) : '—');
const fmtDateTime = (d) => (d ? new Date(d).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const fmtMoney = (n) => `${Number(n).toLocaleString('fr-FR')} ${SITE.currency}`;
function fmtSize(b) {
    if (!b) return '—';
    const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return `${b.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}
function fmtClock(s) {
    s = Math.floor(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
const seasonName = (s) => (s === 0 ? 'Spéciaux' : 'Saison ' + s);
/** « Épisode 5 » ou « Saison 2 · Épisode 5 » (always = toujours afficher la saison) */
const epLabel = (e, always) => (always || (e.season ?? 1) !== 1 ? seasonName(e.season ?? 1) + ' · ' : '') + 'Épisode ' + e.number;
const initials = (t) => String(t).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

/** Image de couverture avec repli coloré si l'image manque */
function coverHtml(a) {
    const hue = (a.id * 47) % 360;
    return `<div class="ph" style="--h:${hue}"><span>${esc(initials(a.title))}</span></div>` +
        (a.cover ? `<img src="${esc(a.cover)}" alt="${esc(a.title)}" loading="lazy" onerror="this.remove()">` : '');
}

function animeCard(a) {
    const fav = ME && ME.favorites.includes(a.id);
    const badge = a.availableEpisodes
        ? `<span class="badge">${a.availableEpisodes} ép. dispo</span>`
        : '<span class="badge soon">Bientôt</span>';
    return `<article class="anime-card">
        <a class="anime-cover" href="player.html?id=${a.id}">${coverHtml(a)}${badge}</a>
        <button class="fav ${fav ? 'active' : ''}" data-fav="${a.id}" title="Favori" aria-label="Favori"><i class="fas fa-heart"></i></button>
        <div class="anime-info">
            <h3 class="anime-title"><a href="player.html?id=${a.id}" title="${esc(a.title)}">${esc(a.title)}</a></h3>
            <div class="anime-meta"><span>${a.seasonCount > 1 ? a.seasonCount + ' saisons · ' : ''}${a.totalEpisodes} ép.</span><span>★ ${a.rating}</span></div>
            <div class="anime-genres">${a.genre.slice(0, 2).map((g) => `<span class="genre-tag">${esc(g)}</span>`).join('')}</div>
        </div></article>`;
}
function renderGrid(el, items, emptyMsg = 'Aucun anime trouvé') {
    el.innerHTML = items.length ? items.map(animeCard).join('') : `<div class="empty"><i class="fas fa-search"></i><h3>${esc(emptyMsg)}</h3></div>`;
}

document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-fav]');
    if (!b) return;
    e.preventDefault();
    if (!ME) { toast('Connectez-vous pour ajouter des favoris', 'error'); return; }
    try {
        const r = await api('/api/favorites/' + b.dataset.fav, { method: 'POST' });
        const id = +b.dataset.fav;
        ME.favorites = r.favorite ? [...ME.favorites, id] : ME.favorites.filter((x) => x !== id);
        $$(`[data-fav="${id}"]`).forEach((x) => x.classList.toggle('active', r.favorite));
        toast(r.favorite ? 'Ajouté aux favoris' : 'Retiré des favoris', 'success');
        document.dispatchEvent(new CustomEvent('favchange', { detail: { id, favorite: r.favorite } }));
    } catch (err) { toast(err.message, 'error'); }
});

async function loadMe() {
    try { ME = (await api('/api/me')).user; } catch { ME = null; }
    return ME;
}

function renderHeader(active) {
    const el = $('#app-header');
    if (!el) return;
    const link = (href, key, icon, label) => `<a href="${href}" class="nav-link ${active === key ? 'active' : ''}"><i class="fas ${icon}"></i> ${label}</a>`;
    const actions = ME
        ? `<a href="profile.html" class="user-chip"><i class="fas fa-user-circle"></i> ${esc(ME.username)}${ME.subscribed && ME.role !== 'admin' ? ' <span class="sub-badge">Abonné</span>' : ''}</a>
           <button class="btn btn-outline btn-small" id="btn-logout"><i class="fas fa-sign-out-alt"></i> <span class="lbl">Déconnexion</span></button>`
        : `<a href="login.html" class="btn btn-outline btn-small"><i class="fas fa-sign-in-alt"></i> <span class="lbl">Connexion</span></a>
           <a href="register.html" class="btn btn-primary btn-small"><i class="fas fa-user-plus"></i> <span class="lbl">Inscription</span></a>`;
    el.innerHTML = `<header class="main-header"><div class="container"><nav class="navbar">
        <a href="index.html" class="logo"><i class="fas fa-play-circle"></i> ${esc(SITE.siteName).replace(/^(\S+)\s*(.*)$/, '$1<span>$2</span>')}</a>
        <div class="nav-menu">
            ${link('index.html', 'home', 'fa-home', 'Accueil')}
            ${link('catalogue.html', 'catalogue', 'fa-th-large', 'Catalogue')}
            ${link('quiz.html', 'quiz', 'fa-question-circle', 'Quiz')}
            ${link('abonnement.html', 'abo', 'fa-download', 'Téléchargement')}
            ${ME ? link('profile.html', 'profile', 'fa-user', 'Profil') : ''}
            ${ME && ME.role === 'admin' ? link('admin.html', 'admin', 'fa-tools', 'Admin') : ''}
        </div>
        <div class="nav-actions">${actions}</div>
        <button class="menu-toggle" aria-label="Menu"><i class="fas fa-bars"></i></button>
    </nav></div></header>`;
    $('.menu-toggle', el).addEventListener('click', () => $('.nav-menu', el).classList.toggle('show'));
    const lo = $('#btn-logout');
    if (lo) lo.addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.href = 'index.html'; });
}

function renderFooter() {
    const el = $('#app-footer');
    if (!el) return;
    el.innerHTML = `<footer class="main-footer"><div class="container">
        <div class="footer-content">
            <div class="footer-section"><a href="index.html" class="logo"><i class="fas fa-play-circle"></i> ${esc(SITE.siteName).replace(/^(\S+)\s*(.*)$/, '$1<span>$2</span>')}</a>
                <p>Regardez vos anime en ligne gratuitement. Téléchargez-les avec un abonnement.</p></div>
            <div class="footer-section"><h4>Navigation</h4>
                <a href="index.html">Accueil</a><a href="catalogue.html">Catalogue</a><a href="quiz.html">Quiz</a><a href="abonnement.html">Téléchargement</a></div>
            <div class="footer-section"><h4>Genres populaires</h4>
                <a href="catalogue.html?genre=Shonen">Shonen</a><a href="catalogue.html?genre=Action">Action</a>
                <a href="catalogue.html?genre=Comédie">Comédie</a><a href="catalogue.html?genre=Drame">Drame</a></div>
        </div>
        <div class="footer-bottom"><p>&copy; ${new Date().getFullYear()} ${esc(SITE.siteName)}. Tous droits réservés.</p></div></div></footer>`;
}

/** À appeler au début de chaque page. opts.auth = true → redirige vers la connexion si non connecté. */
async function initPage(active, opts = {}) {
    const [, plans] = await Promise.all([loadMe(), api('/api/plans').catch(() => null)]);
    if (plans) SITE = { siteName: plans.siteName, currency: plans.currency };
    if (opts.auth && !ME) { location.href = 'login.html?next=' + encodeURIComponent(location.pathname.split('/').pop() + location.search); return false; }
    if (opts.admin && !ME) { location.href = 'login.html?next=admin.html'; return false; }
    if (opts.admin && ME.role !== 'admin') {
        document.body.innerHTML = `<div style="font-family:sans-serif;max-width:520px;margin:15vh auto;padding:0 1rem;text-align:center">
            <h1>Accès réservé</h1><p style="margin:1rem 0;color:#666">Vous êtes connecté en tant que <b>${esc(ME.username)}</b>, qui n'est pas le compte administrateur.<br>Déconnectez-vous puis reconnectez-vous avec le compte admin.</p>
            <button id="lo" style="padding:10px 20px;font-size:1rem;cursor:pointer">Se déconnecter</button> <a href="index.html" style="margin-left:1rem">Accueil</a></div>`;
        $('#lo').onclick = async () => { await api('/api/logout', { method: 'POST' }); location.href = 'login.html?next=admin.html'; };
        return false;
    }
    renderHeader(active);
    renderFooter();
    return true;
}

function safeNext() {
    const n = new URLSearchParams(location.search).get('next') || '';
    return /^[\w-]+\.html(\?[\w=&%.-]*)?$/.test(n) ? n : 'index.html';
}
