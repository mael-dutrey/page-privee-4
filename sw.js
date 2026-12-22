// Le service worker du journal chiffré. En clair en ligne, sans rien de personnel.
// Toute adresse sous une porte (son nom n'est écrit que dans le sommaire chiffré) est servie depuis le fichier chiffré
// gardé sur l'appareil, déchiffré à la demande avec la clé d'IndexedDB. Il ne garde rien en mémoire qu'il ne sache
// relire : arrêté par le système, il repart de la clé et du cache.
// gabarit c324f07511f9814e
importScripts('noyau.js');
var N = self.NOYAU;
var BASE = self.registration.scope;                 // se termine par « / »
var CHEMIN_BASE = new URL(BASE).pathname;
var COQUILLE = ["","404.html","icone-180.png","icone-512.png","index.html","noyau.js","polices/manchette.woff2","polices/sans.woff2","polices/serif.woff2","manifest.json"];                   // la porte, en clair (rempli à la fabrication)

// Une ancienne page à la même adresse (son service worker s'appelait aussi sw.js) : la première ouverture après l'échange
// est encore servie par l'ancien service worker, depuis son cache. Le nouveau prend alors la main tout de suite et recharge
// les fenêtres ouvertes à cette adresse, pour que la porte paraisse dès cette ouverture (19/12). Rien ne se recharge à la
// première installation ni à une mise à jour du journal lui-même (sa coquille était déjà là).
var MARQUE = BASE + '__remplace';
// les caches d'un ancien essai à cette adresse (« essai- » et 12 signes) ; les autres pages en ligne de la même origine
// gardent les leurs sous d'autres préfixes (relus le 19/12) : jamais touchés, ni leur localStorage
var ANCIEN_ESSAI = /^essai-[0-9a-f]{12}$/;

self.addEventListener('install', function (e) {
  e.waitUntil(caches.has(N.CACHE_C).then(function (deja) {
    var autrePage = !!self.registration.active && !deja;
    return caches.open(N.CACHE_C).then(function (c) {
      return c.addAll(COQUILLE.map(function (u) { return new Request(BASE + u, { cache: 'reload' }); }))
        .then(function () { if (autrePage) return c.put(MARQUE, new Response('1')); });
    });
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  var pret = caches.keys().then(function (cles) {
    return Promise.all(cles.map(function (k) {
      // nos versions précédentes, à cette adresse seulement : les journaux des autres chemins ne se touchent pas
      if (k.indexOf('jc-') === 0 && k.slice(-N.SUFFIXE.length) === N.SUFFIXE && k !== N.CACHE_D && k !== N.CACHE_C) return caches['delete'](k);
      // le cache de l'ancien essai, seulement s'il ne garde que des adresses sous notre chemin
      if (ANCIEN_ESSAI.test(k)) return caches.open(k).then(function (c) { return c.keys(); }).then(function (reqs) {
        if (reqs.length && reqs.every(function (q) { return q.url.indexOf(BASE) === 0; })) return caches['delete'](k);
      });
    }));
  }).then(function () { return self.clients.claim(); });
  e.waitUntil(pret.catch(function () {}));
  // le rechargement se fait une fois l'activation finie, hors de waitUntil : la page rechargée doit pouvoir être servie
  // par ce service worker ; attendu dans waitUntil, il restait « activating » et la page attendait (mesuré le 19/12)
  pret.then(function () {
    return caches.open(N.CACHE_C).then(function (c) {
      return c.match(MARQUE).then(function (r) {
        if (!r) return;
        return c['delete'](MARQUE).then(function () { return self.clients.matchAll({ type: 'window' }); }).then(function (l) {
          return Promise.all(l.map(function (w) {
            if (w.url.indexOf(BASE) === 0 && w.navigate) return w.navigate(w.url).catch(function () {});
          }));
        });
      });
    });
  }).catch(function () {});
});

// la porte a changé la clé ou la version : on relira tout à la prochaine demande
self.addEventListener('message', function (e) {
  if (e.data === 'recharger') ETAT = null;
  if (e.data === 'suite') e.waitUntil(suite().then(function (reste) { if (e.source) e.source.postMessage({ suite: reste }); }).catch(function () {}));
});

// La suite du téléchargement (22/12) : une page ouverte la demande, ce service worker avance vingt secondes, dit ce qui reste,
// et la page redemande. Rien n'est déchiffré ici. L'endroit atteint se note (IndexedDB « suite ») : la lecture suivante reprend là.
var SUITE = null;
function suite() {
  if (!SUITE) {
    SUITE = avance().then(function (r) { SUITE = null; return r; }, function (err) { SUITE = null; throw err; });
  }
  return SUITE;
}
function avance() {
  return Promise.all([etat(), N.lire('etat'), N.lire('suite')]).then(function (r) {
    if (!r[0] || !r[1]) return 0;
    var id = r[1].courant.sommaire, liste = N.deuxTemps(r[0][0].s).apres, fin = Date.now() + 20000;
    var i = r[2] && r[2].sommaire === id ? r[2].i : 0, faits = i, rate = null;
    function un() {
      if (rate || i >= liste.length || Date.now() > fin) return Promise.resolve();
      var n = liste[i++];
      return garde(n).then(function () { faits++; return un(); }, function (err) { rate = err; });
    }
    if (i >= liste.length) return 0;
    return Promise.all([un(), un()]).then(function () {
      // un échec (plus de réseau, plus de place) : ce lot se refera, rien n'est perdu de ce qui est déjà gardé
      if (rate) return -1;
      return N.ecrire('suite', { sommaire: id, i: faits }).then(function () { return liste.length - faits; });
    });
  });
}
function garde(nom) {
  var url = N.urlBlob(BASE, nom);
  return caches.open(N.CACHE_D).then(function (c) {
    return c.match(url).then(function (r) {
      if (r) return;
      return fetch(url, { cache: 'no-store' }).then(function (rep) { if (!rep.ok) throw new Error('reseau'); return c.put(url, rep); });
    });
  });
}

var ETAT = null;   // promesse : [{cle, s}] pour la version courante puis la précédente, ou null
function etat() {
  if (!ETAT) {
    ETAT = charger().then(function (v) { if (!v) ETAT = null; return v; }, function (err) { ETAT = null; throw err; });
  }
  return ETAT;
}
function charger() {
  return Promise.all([N.lire('kek'), N.lire('etat')]).then(function (r) {
    var kek = r[0], et = r[1];
    if (!kek || !et || !et.courant) return null;
    var versions = [et.courant].concat(et.precedent ? [et.precedent] : []);
    return Promise.all(versions.map(function (pj) {
      return N.ouvrirCle(pj, kek).then(function (cle) {
        return N.sommaire(BASE, pj, cle, true).then(function (s) { return { cle: cle, s: s }; });
      }).catch(function () { return null; });
    })).then(function (l) { l = l.filter(Boolean); return l.length ? l : null; });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var u = new URL(req.url);
  if (u.origin !== self.location.origin || u.pathname.indexOf(CHEMIN_BASE) !== 0) return;
  var rel;
  try { rel = decodeURIComponent(u.pathname.slice(CHEMIN_BASE.length)); } catch (x) { return; }
  if (rel === 'porte.json' || rel.indexOf('d/') === 0 || rel === 'sw.js') return;   // la porte s'en occupe
  if (COQUILLE.indexOf(rel) >= 0) { e.respondWith(coquille(rel, e)); return; }
  e.respondWith(servir(req, rel, u));
});

// la porte : ce qui est gardé tout de suite, et on rafraîchit derrière pour la fois suivante
function coquille(rel, e) {
  var url = BASE + rel;
  return caches.open(N.CACHE_C).then(function (c) {
    return c.match(url, { ignoreSearch: true }).then(function (r) {
      var maj = fetch(url, { cache: 'no-cache' }).then(function (rep) {
        return rep.ok ? c.put(url, rep.clone()).then(function () { return rep; }) : rep;
      });
      if (r) { e.waitUntil(maj.catch(function () {})); return r; }
      return maj;
    });
  });
}

function versLaPorte(rel, u) {
  return Response.redirect(BASE + 'index.html?vers=' + encodeURIComponent(rel + u.search), 302);
}

function servir(req, rel, u) {
  var nav = req.mode === 'navigate';
  return etat().then(function (vs) {
    if (!vs) return nav ? versLaPorte(rel, u) : new Response('', { status: 404 });
    var chemin = (rel === '' || /\/$/.test(rel)) ? rel + 'index.html' : rel;
    for (var i = 0; i < vs.length; i++) {
      var f = vs[i].s.f[chemin];
      if (f) return reponse(req, f, vs[i].cle);
    }
    for (var j = 0; j < vs.length; j++) {
      if (vs[j].s.f[chemin + '/index.html']) return Response.redirect(BASE + chemin + '/' + u.search, 301);
    }
    return page(404, 'Cette page n’existe pas.');
  }).catch(function (err) {
    if (!nav) return new Response('', { status: 503 });
    return page(503, err && err.message === 'reseau'
      ? 'Cette page n’est pas encore sur cet appareil. Reviens au début quand tu as Internet.'
      : 'La page ne s’est pas ouverte. Reviens au début.');
  });
}

function reponse(req, f, cle) {
  return N.blob(BASE, f[0], true).then(function (buf) { return N.dechiffrer(buf, cle, f[2]); }).then(function (ab) {
    var h = { 'Content-Type': f[1], 'Cache-Control': 'no-store' };
    // un son ou une vidéo : Safari demande des morceaux (Range)
    var plage = req.headers.get('range'), m = plage && /^bytes=(\d*)-(\d*)$/.exec(plage);
    if (m && (m[1] || m[2])) {
      var t = ab.byteLength, a, b;
      if (m[1]) { a = +m[1]; b = m[2] ? Math.min(+m[2], t - 1) : t - 1; } else { a = Math.max(0, t - +m[2]); b = t - 1; }
      if (a > b || a >= t) return new Response('', { status: 416, headers: { 'Content-Range': 'bytes */' + t } });
      h['Content-Range'] = 'bytes ' + a + '-' + b + '/' + t; h['Accept-Ranges'] = 'bytes';
      return new Response(ab.slice(a, b + 1), { status: 206, headers: h });
    }
    return new Response(ab, { status: 200, headers: h });
  });
}

function page(statut, texte) {
  var html = '<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Ancêtres</title><style>body{margin:0;background:#faf9f5;color:#141413;font:400 21px/1.5 Georgia,serif;padding:64px 24px;text-align:center}' +
    'a{display:inline-block;margin-top:24px;padding:14px 24px;border:1px solid #141413;color:#141413;text-decoration:none;font:600 18px/1 "Helvetica Neue",Arial,sans-serif}</style>' +
    '<p>' + texte + '</p><a href="' + BASE + '">Revenir au début</a></html>';
  return new Response(html, { status: statut, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
