// Le noyau commun à la porte (index.html) et au service worker (sw.js) : la clé, le stockage, le déchiffrement.
// Rien de personnel ici : ce fichier est en clair en ligne.
//
// Format d'un fichier chiffré (d/<nom>.bin) : 12 octets de vecteur, puis le texte chiffré AES-GCM 256 et son étiquette.
// Le texte clair est complété de zéros jusqu'à un multiple de 4 096 octets ; sa vraie taille est dans le sommaire.
// Le sommaire lui-même (du JSON, qui ne contient jamais d'octet nul) se coupe à son dernier octet non nul :
// porte.json ne dit ni sa taille ni rien d'autre que le sel, les tours, la clé chiffrée et son nom.
// La clé gardée sur l'appareil (IndexedDB « jc-cles:<chemin> », entrée « kek ») est celle tirée du code (PBKDF2-SHA256) ;
// elle ouvre la clé du contenu, écrite chiffrée dans porte.json.
// Chaque journal range sa clé, son état et ses fichiers sous son propre chemin (« jc-d:/depot/ ») : plusieurs sites vivent
// sur la même origine (un dépôt par chemin), et aucun ne lit, n'écrase ni n'efface jamais ce qu'un autre a gardé (19/12).
(function (G) {
  'use strict';
  // le chemin du journal : la portée du service worker, ou le dossier de ce fichier dans la page (même dossier que la porte)
  var ICI = G.registration ? G.registration.scope
    : (G.document && G.document.currentScript ? new URL('./', G.document.currentScript.src).href : new URL('./', G.location.href).href);
  var SUFFIXE = ':' + new URL(ICI).pathname;
  var BASE_DONNEES = 'jc-cles' + SUFFIXE, MAGASIN = 'k';
  var CACHE_D = 'jc-d' + SUFFIXE, CACHE_C = 'jc-coquille' + SUFFIXE;

  function idb() {
    return new Promise(function (ok, ko) {
      var r = G.indexedDB.open(BASE_DONNEES, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(MAGASIN); };
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function () { ko(r.error); };
      r.onblocked = function () { ko(new Error('bloque')); };
    });
  }
  function geste(mode, f) {
    return idb().then(function (db) {
      return new Promise(function (ok, ko) {
        var t = db.transaction(MAGASIN, mode), res;
        var q = f(t.objectStore(MAGASIN));
        if (q) q.onsuccess = function () { res = q.result; };
        t.oncomplete = function () { db.close(); ok(res); };
        t.onerror = t.onabort = function () { db.close(); ko(t.error || new Error('idb')); };
      });
    });
  }
  function lire(k) { return geste('readonly', function (s) { return s.get(k); }); }
  function ecrire(k, v) { return geste('readwrite', function (s) { return s.put(v, k); }); }
  function effacer(k) { return geste('readwrite', function (s) { return s['delete'](k); }); }

  function deB64(s) { var b = atob(s), u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
  // même règle que la fabrication : minuscules, sans accents, tout le reste devient une espace
  function normalise(s) {
    return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  var sub = G.crypto && G.crypto.subtle;

  // la clé tirée du code : 32 octets bruts (gardés tels quels, voir LISEZ-MOI : WebKit ne relit pas une CryptoKey d'IndexedDB)
  function deriver(code, sel, tours) {
    return sub.importKey('raw', new TextEncoder().encode(normalise(code)), 'PBKDF2', false, ['deriveBits'])
      .then(function (b) { return sub.deriveBits({ name: 'PBKDF2', salt: deB64(sel), iterations: tours, hash: 'SHA-256' }, b, 256); });
  }
  function aes(brut) { return sub.importKey('raw', brut, 'AES-GCM', false, ['decrypt']); }

  // ouvre la clé du contenu de porte.json avec la clé tirée du code ; code faux : Error('code')
  function ouvrirCle(pj, kek) {
    var c = deB64(pj.cle);
    return aes(kek).then(function (k) {
      return sub.decrypt({ name: 'AES-GCM', iv: c.subarray(0, 12) }, k, c.subarray(12));
    }).then(function (brut) {
      return aes(brut).then(function (cle) { new Uint8Array(brut).fill(0); return cle; });
    }, function () { throw new Error('code'); });
  }

  function dechiffrer(buf, cle, taille) {
    var u = new Uint8Array(buf);
    return sub.decrypt({ name: 'AES-GCM', iv: u.subarray(0, 12) }, cle, u.subarray(12))
      .then(function (clair) {
        if (taille == null) { var v = new Uint8Array(clair), n = v.length; while (n > 0 && v[n - 1] === 0) n--; return clair.slice(0, n); }
        return clair.byteLength === taille ? clair : clair.slice(0, taille);
      });
  }
  // un porte.json bien formé : quatre champs, rien d'autre n'est lu
  function porteValide(j) {
    return !!j && typeof j.sel === 'string' && typeof j.cle === 'string' && typeof j.sommaire === 'string' && /^[0-9a-f]{32}$/.test(j.sommaire) && j.tours > 0;
  }

  function urlBlob(base, nom) { return base + 'd/' + nom + '.bin'; }
  // taille en ligne d'un fichier de taille claire t
  function tailleBlob(t) { return 12 + Math.ceil(Math.max(t, 1) / 4096) * 4096 + 16; }

  // l'hébergeur répond parfois « indisponible » sur un fichier (503 vu le 22/12, un sur 245), ou la connexion saute un instant :
  // on redemande trois fois, à 1, 3 puis 6 secondes, avant de le dire. Sans réseau du tout, on ne fait pas attendre.
  function chercher(url, n) {
    n = n || 0;
    function encore(m) {
      if (n >= 3 || (G.navigator && G.navigator.onLine === false)) throw new Error(m);
      return new Promise(function (ok) { setTimeout(ok, [1000, 3000, 6000][n]); }).then(function () { return chercher(url, n + 1); });
    }
    return G.fetch(url, { cache: 'no-store' }).then(function (rep) {
      if (rep.ok) return rep;
      if (rep.status === 404) throw new Error('disparu');
      return encore('reseau');
    }, function () { return encore('reseau'); });
  }

  // un fichier chiffré : d'abord ce qui est gardé, sinon le réseau (si permis), et on le garde
  function blob(base, nom, reseau) {
    var url = urlBlob(base, nom);
    return G.caches.open(CACHE_D).then(function (c) {
      return c.match(url).then(function (r) {
        if (r) return r.arrayBuffer();
        if (!reseau) throw new Error('absent');
        return chercher(url).then(function (rep) {
          return c.put(url, rep.clone()).then(function () { return rep.arrayBuffer(); });
        });
      });
    });
  }

  function sommaire(base, pj, cle, reseau) {
    return blob(base, pj.sommaire, reseau)
      .then(function (buf) { return dechiffrer(buf, cle, null); })
      .then(function (ab) { return JSON.parse(new TextDecoder().decode(ab)); });
  }

  // Deux temps (22/12) : la porte garde d'abord tout ce qui se lit, puis ouvre ; les planches des cartes vues de tout près
  // (img/gravure/3_… et au-delà, plus de cent mégaoctets) viennent ensuite, pendant la lecture (sw.js, « suite »).
  // D'ici là la carte montre la planche plus large. Les plus larges d'abord, les deux journaux ensemble.
  // Les cartes d'autrefois (img/epoques/…, plus de cent quatre-vingts mégaoctets) attendent toutes, et ne viennent qu'à la demande :
  // celle du village regardé, quand on touche « 1850 » ou « 1770 ».
  var DE_PRES = /(^|\/)img\/(?:gravure\/(?=[3-9])|epoques\/[^\/]+\/)([0-9])_[^\/]*$/, ANCIENNE = /(^|\/)img\/epoques\//;
  function deuxTemps(som) {
    var avant = {}, apres = [], vu = {};
    Object.keys(som.f).forEach(function (k) { if (!DE_PRES.test(k)) avant[som.f[k][0]] = som.f[k][2]; });
    Object.keys(som.f).forEach(function (k) {
      var m = DE_PRES.exec(k), n = som.f[k][0];
      if (m && !ANCIENNE.test(k) && !(n in avant) && !vu[n]) { vu[n] = 1; apres.push([m[2], k, n]); }
    });
    apres.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1; });
    return { avant: avant, apres: apres.map(function (x) { return x[2]; }) };
  }

  G.NOYAU = {
    CACHE_D: CACHE_D, CACHE_C: CACHE_C, BASE_DONNEES: BASE_DONNEES, SUFFIXE: SUFFIXE, ICI: ICI,
    lire: lire, ecrire: ecrire, effacer: effacer,
    deB64: deB64, normalise: normalise, deriver: deriver, ouvrirCle: ouvrirCle, dechiffrer: dechiffrer,
    urlBlob: urlBlob, tailleBlob: tailleBlob, blob: blob, sommaire: sommaire, porteValide: porteValide, deuxTemps: deuxTemps,
  };
})(self);
