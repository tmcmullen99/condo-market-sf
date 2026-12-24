// _worker.js  (Cloudflare Pages — Advanced Mode)
// =============================================================================
// Condo Market — multi-market dynamic building pages + static passthrough.
//
// Key responsibilities:
//   - Host-aware market chrome (SF / SV) for static pages via renderChrome().
//   - Dynamic edge-render of /building/<slug>/ from building_page_payload RPC.
//   - /building/<slug>/report 301 → /building/<slug>/#market (consolidated).
//   - Per-market text + color swap on every text response (applyMarketSwaps).
//   - Layout-aware building dossier labels (tower / garden / townhomes).
//   - #market section placeholder rendered server-side; cm-market.js hydrates.
// =============================================================================

const SUPABASE_URL      = 'https://kfqphwerygccpzntbbif.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtmcXBod2VyeWdjY3B6bnRiYmlmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzYzOTgxODQsImV4cCI6MjA5MTk3NDE4NH0.FGQD3BMLVLD9lE8LUBUjD3SqKhsCxjdnCiGV8MMnqpg';

/* ---------------- Platform A: building disclosure reviews ----------------
 * The condo PUBLIC SITE stays on Platform B and is not being merged. But the
 * disclosure reviews are produced by the campaign/account layer, which lives on
 * Platform A. So the building page reads one anon RPC across projects.
 *
 * `building_disclosure_teaser` is deliberately the ONLY thing this page may
 * call. It is SECURITY DEFINER and returns existence, dates and counts —
 * never a finding, never a number out of the documents. The content sits
 * behind `building_disclosure_detail`, which returns account_required to
 * anyone not signed in. That split is what lets this page make the offer
 * without giving the thing away, and what makes it safe to embed a public key.
 *
 * A building on B is a TRACT on A and the sync preserved slugs, so the same
 * slug keys both sides. No translation table.
 */
const SB_A_URL = 'https://qinuukntpyulqjzndnho.supabase.co';
const SB_A_KEY = 'sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2';
const A_MARKET_ID_BY_TAG = { sf: 5, sv: 6 };

/* --------------------- multi-market chrome (per-Host) -------------------- */
const MARKET_BY_HOST = {
  'sanfranciscocondomarket.com':      'sf',
  'www.sanfranciscocondomarket.com':  'sf',
  'siliconvalleycondomarket.com':     'sv',
  'www.siliconvalleycondomarket.com': 'sv',
};
const MARKETS = {
  sf: { tag: 'sf', dirPath: '/san-francisco-condos', hubPages: true, unitPages: true, slug: 'san-francisco-condo-market',  brand: 'Condo Market SF', agentFirst: 'Tim', agentPhone: '+14156919272',             region: 'San Francisco', domain: 'sanfranciscocondomarket.com',  email: 'tim@sanfranciscocondomarket.com',  ogImage: 'https://www.sanfranciscocondomarket.com/og-sf.jpg', accent: '#C2410C', accentDeep: '#9A3412', accentRgb: '194,65,12' },
  sv: { tag: 'sv', slug: 'silicon-valley-condo-market', brand: 'Condo Market Silicon Valley', agentFirst: 'Tim', agentPhone: '+14156919272', region: 'Silicon Valley', domain: 'siliconvalleycondomarket.com', email: 'tim@siliconvalleycondomarket.com', heroImage: 'https://images.unsplash.com/photo-1719290227108-ea72b5728ec7?w=2400&q=85&auto=format&fit=crop', ogImage: 'https://www.siliconvalleycondomarket.com/og-sv.jpg', accent: '#00A8B5', accentDeep: '#006D75', accentRgb: '0,168,181' },
};
function resolveMarket(hostname) {
  return MARKETS[MARKET_BY_HOST[(hostname || '').toLowerCase()] || 'sf'];
}
function isHomePath(p)  { return p === '/buildings' || p === '/buildings/' || p === '/buildings/index.html'; }
function isIntelPath(p) { return p === '/intelligence' || p === '/intelligence/' || p === '/intelligence/index.html'; }
function isPetitionPath(p) { return p === '/petition' || p === '/petition.html' || p === '/petition/'; }
function attr(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;'); }
function chromeFor(mk, kind) {
  const www = 'https://www.' + mk.domain;
  if (kind === 'intel') return {
    title: 'Market intelligence \u00b7 ' + mk.brand,
    desc:  'The ' + mk.region + ' condo market from recorded sales: the $/sf index, sales as they close, and every neighborhood and building by year, each with its sample.',
    url:   www + '/intelligence/',
  };
  return {
    title: mk.brand + ' \u2014 Every unit is for sale, for the right price.',
    desc:  'A private marketplace for every condo in ' + mk.region + '. Browse buildings, ten years of sales, owner tenure, and live offer activity \u2014 no listing required.',
    /* The home page IS this page (/ is served by rewriting to /buildings/), so
       both declare the root. It declared /buildings/, which told Google the home
       page was a duplicate not worth indexing (24 Sep 2026). */
    url:   www + '/',
  };
}

/* ------------------------- rotating share cards --------------------------
 * Four cards for the How It Works pages. Selection is a hash of pathname +
 * query, so:
 *   - each distinct URL gets a stable card (no flapping between crawls)
 *   - /how-it-works/?v=2 picks a different card AND forces a fresh scrape
 *
 * NOTE ON CACHING: social platforms crawl a URL once and cache the resulting
 * card (X for roughly a week). A given URL therefore locks to whichever card
 * was served at first crawl - randomising per request would not change that.
 * Variety comes from distinct URLs and from cache expiry, not per-share.
 * ------------------------------------------------------------------------ */
const OG_CARDS = ['og-sf-1.png', 'og-sf-2.png', 'og-sf-3.png', 'og-sf-4.png'];

// Explicit pairing beats hashing here: with three pages and four cards a hash
// collided (two pages on card 3, card 2 never used). Each page now gets the
// card whose argument matches its own.
//   1  12,000+ Condos For Sale, Listed Or Not
//   2  12,000+ Off Market Units
//   3  List Without Moving Out, $0 To Test The Market
//   4  Every Unit In San Francisco Is For Sale, For The Right Price
const OG_BY_PATH = {
  '/how-it-works':                  'og-sf-3.png',  // page is about the cost of finding out
  '/how-it-works/sell-with-tenants': 'og-sf-2.png',  // tenants in place -> off-market angle
  '/how-it-works/1031-exchange':     'og-sf-4.png',  // investors buying specific units
};

function ogCardFor(url, mk) {
  if (!mk || mk.tag !== 'sf') return null;
  const path = url.pathname.replace(/\/+$/, '') || '/how-it-works';
  if (!/^\/how-it-works(\/|$)/i.test(url.pathname)) return null;

  // ?v=1..4 forces a specific card and, being a distinct URL, also guarantees
  // the platform re-crawls instead of serving its cached card.
  const v = parseInt(url.searchParams.get('v') || '', 10);
  if (v >= 1 && v <= OG_CARDS.length) {
    return 'https://www.' + mk.domain + '/' + OG_CARDS[v - 1];
  }

  const named = OG_BY_PATH[path.toLowerCase()];
  if (named) return 'https://www.' + mk.domain + '/' + named;

  let h = 2166136261;
  for (let i = 0; i < path.length; i++) { h ^= path.charCodeAt(i); h = Math.imul(h, 16777619); }
  return 'https://www.' + mk.domain + '/' + OG_CARDS[(h >>> 0) % OG_CARDS.length];
}

function applyOgRotation(html, url, mk) {
  const img = ogCardFor(url, mk);
  if (!img) return html;
  const esc = String(img).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  if (/<meta\s+property="og:image"[^>]*>/i.test(html)) {
    html = html.replace(/<meta\s+property="og:image"[^>]*>/i,
      '<meta property="og:image" content="' + esc + '">');
  } else {
    html = html.replace(/<head>/i, '<head>\n<meta property="og:image" content="' + esc + '">');
  }
  if (/<meta\s+name="twitter:image"[^>]*>/i.test(html)) {
    html = html.replace(/<meta\s+name="twitter:image"[^>]*>/i,
      '<meta name="twitter:image" content="' + esc + '">');
  } else {
    html = html.replace(/<head>/i, '<head>\n<meta name="twitter:image" content="' + esc + '">');
  }
  return html;
}

/* ------------------------------ favicon ---------------------------------
 * 76 of 166 HTML pages shipped with no favicon link (admin, account,
 * building unit-map pages, auth-callback and others), and dynamically rendered
 * pages had none either. Injecting at the edge covers every route in one
 * place, including any page added later, rather than patching 76 files that
 * would drift apart again.
 * ------------------------------------------------------------------------ */
// First-moment intent capture. Injected at the edge so it reaches static pages,
// edge-rendered building pages, and anything added later - the same reason the
// favicon is handled here rather than in 166 files.
// Bump INTENT_VER on every cm-intent.js change. Cloudflare Pages caches
// /assets/* at the edge, so a redeploy alone can keep serving the previous file
// - fixes then appear not to land even though the repo is correct.
// Same edge-cache problem as INTENT_VER, and cm-track.js is now the file the
// read-to-end prompt depends on. Bump on every cm-track.js or
// cm-watch-prompt.js change.
/* CARTO now watermarks its raster basemaps unless a key is present, and is
   retiring the raster service. The key is free to 5M tile requests a month and
   lives in the Pages environment, not in this file - the tile URLs sit inside
   module-scope template strings built before env exists, so it is stitched in
   on the way out instead. Same variable name as the city worker: one key, both
   platforms. No key set means watermarked tiles, never a broken map. */
let CARTO_KEY = '';
const CARTO_TOKEN = '__CARTO_KEY__';
/* The net under the seam (21 Oct 2026, from the City Markets: "All api keys should always show"). A map written with a
   bare CARTO tile URL draws with API KEY REQUIRED on every tile and nothing fails until someone looks. Every HTML
   response has any unkeyed literal tile URL - L.tileLayer('https://...png', {...}) - keyed on its way out; a URL a
   script builds itself ('...png' + key) is left to its own code, so nothing is keyed twice. */
const CARTO_BARE = /(https:\/\/(?:\{s\}\.)?basemaps\.cartocdn\.com\/[a-z_\/]+\/\{z\}\/\{x\}\/\{y\}(?:\{r\})?\.png)(?=\\?['"`]\s*[,)])/g;
function keyBareTiles(html) {
  if (!CARTO_KEY || !html || html.indexOf('basemaps.cartocdn.com') === -1) return html;
  return html.replace(CARTO_BARE, '$1?key=' + encodeURIComponent(CARTO_KEY));
}

/* Bump on every og card change. X caches a card per URL for about a week and
   will not re-fetch an image at a URL it has already seen - the version query
   is the only thing that forces it, so a replaced card file with the same name
   stays invisible until the cache expires. */
const OG_VER = '3';

const TRACK_VER = '4';
const INTENT_VER = '27';
const INTENT_TAG = '<script src="/assets/cm-intent.js?v=' + INTENT_VER + '" defer></script>';

function ensureIntent(html) {
  if (typeof html !== 'string') return html;
  if (!/<\/body>/i.test(html)) return html;
  var add = '';
  // cm-track.js was only injected by renderChrome, so static pages had no
  // window.cmTrack at all - no pageviews, no scroll depth, no funnel.
  if (html.indexOf('cm-track.js') === -1) add += '<script src="/assets/cm-track.js?v=' + TRACK_VER + '" defer></script>';
  if (html.indexOf('cm-intent.js') === -1) add += INTENT_TAG;
  return add ? html.replace(/<\/body>/i, add + '</body>') : html;
}

/* Two things every HTML response needs, injected at the same seam as the
   favicon so a page added later cannot miss them.

   carto-key: /assets/*.js is served as application/javascript, so the
   __CARTO_KEY__ substitution below never reaches it. The meta carries the key
   into the DOM instead, and cmCartoTiles() in cm-market.js / cm-report.js
   reads it. No key set means an unkeyed tile URL - watermarked, never broken.

   cm-guard: horizontal overflow on mobile. Any single element wider than the
   viewport widens the document and makes the whole page scroll sideways. The
   real fix is per-element (see .nav-meta below); this is the net that stops one
   missed element taking the whole page with it. overflow-x:clip rather than
   hidden - hidden creates a scroll container and silently breaks
   position:sticky, which the building page header relies on. */
const GLOBAL_TAGS =
  '<meta name="carto-key" content="__CARTO_KEY__">' +
  '<style id="cm-guard">html{overflow-x:clip}body{overflow-x:clip;max-width:100%}' +
  'img,svg,video,canvas,iframe{max-width:100%}</style>';

/* Collapse the masthead nav behind a burger on phones.

   Six links plus a sign-in pill wrapped onto three rows and ate ~230px before
   the page began. Wrapping was the right fix for the horizontal overflow it
   replaced; it is the wrong resting state.

   Injected at the seam rather than written into the four render functions
   that emit a .masthead-row, so there is one copy and a fifth masthead added
   later inherits it. .nav-meta is worker-only markup - no static page uses the
   class - so this cannot reach a page with its own drawer.

   The links are hidden by CSS selector, not moved in the DOM, because the
   Save button is injected into this nav after load: anything that arrives
   late is collapsed by the same rule with no second registration step. */
const NAV_SCRIPT =
  '<script id="cm-nav-boot">(function(){' +
  'if(!window.matchMedia)return;' +
  'var mq=window.matchMedia("(max-width: 720px)");' +
  'function go(){' +
  'if(!mq.matches)return;' +
  'var row=document.querySelector(".masthead-row");' +
  'if(!row||!row.querySelector(".nav-meta")||row.querySelector(".cm-burger"))return;' +
  'var b=document.createElement("button");b.type="button";b.className="cm-burger";' +
  'b.setAttribute("aria-label","Menu");b.setAttribute("aria-expanded","false");' +
  'b.innerHTML="\u2630";row.appendChild(b);row.classList.add("cm-nav-collapsed");' +
  'function shut(){row.classList.remove("is-open");b.setAttribute("aria-expanded","false");b.innerHTML="\u2630";}' +
  'b.addEventListener("click",function(){' +
  'var open=row.classList.toggle("is-open");' +
  'b.setAttribute("aria-expanded",open?"true":"false");b.innerHTML=open?"\u00d7":"\u2630";});' +
  'row.querySelector(".nav-meta").addEventListener("click",function(e){' +
  'if(e.target&&e.target.closest&&e.target.closest("a"))shut();});' +
  'document.addEventListener("keydown",function(e){if(e.key==="Escape")shut();});' +
  '}' +
  'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",go);else go();' +
  '/* Rotating a phone into range, or resizing on desktop, has to arrive at the\n' +
  '   same place a reload would. */' +
  'if(mq.addEventListener)mq.addEventListener("change",go);' +
  '})();<\/script>';

/* 20 Oct 2026: every HTML page states its market and its agent (window.__CM_MARKET__, window.__CM_AGENT__)
   so the popup, the captures and the account modal file leads under the market they were opened on and
   text the market's agent — renderChrome set the market on two pages; the rest fell back to San Francisco. */
function marketTag(mk) {
  if (!mk) return '';
  return '<script id="cm-market">window.__CM_MARKET__=window.__CM_MARKET__||' + JSON.stringify(mk.slug) +
         ';window.__CM_AGENT__=window.__CM_AGENT__||' + JSON.stringify({ first: mk.agentFirst || 'Tim', phone: mk.agentPhone || '+14156919272', brand: mk.brand, domain: mk.domain }) + ';</script>';
}
function ensureGlobals(html, mk) {
  if (typeof html !== 'string') return html;
  if (html.indexOf('id="cm-guard"') !== -1) {
    if (mk && html.indexOf('id="cm-market"') === -1 && /<head[^>]*>/i.test(html)) return html.replace(/<head([^>]*)>/i, '<head$1>' + marketTag(mk));
    return html;          // already present
  }
  /* The idempotency guard has to be a token that appears ONLY in the injected
     script. The first version tested for 'cm-nav-collapsed' — which is also
     the class name in the stylesheet on every page that renders a masthead.
     So the check was true before injection, and the script was skipped on
     exactly the pages that needed it: the building pages. Match on the script
     tag's own id instead, which nothing else can contain. */
  if (/<\/body>/i.test(html) && html.indexOf('id="cm-nav-boot"') === -1) {
    html = html.replace(/<\/body>/i, NAV_SCRIPT + '</body>');
  }
  const tags = marketTag(mk) + GLOBAL_TAGS;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head([^>]*)>/i, '<head$1>' + tags);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html([^>]*)>/i, '<html$1><head>' + tags + '</head>');
  return html;
}

const FAVICON_TAGS =
  '<link rel="icon" type="image/svg+xml" href="/favicon.svg">' +
  '<link rel="alternate icon" href="/favicon.svg">' +
  '<link rel="apple-touch-icon" href="/favicon.svg">';

function ensureFavicon(html) {
  if (typeof html !== 'string') return html;
  if (/<link[^>]+rel=["']?(?:shortcut\s+)?icon["']?/i.test(html)) return html;  // already declared
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head([^>]*)>/i, '<head$1>' + FAVICON_TAGS);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html([^>]*)>/i, '<html$1><head>' + FAVICON_TAGS + '</head>');
  return html;
}

/* CITY PALETTE (26 Sep 2026): the condo platform mirrors the City Markets - light content,
   dark chrome, the orange accent. Content colours were converted in place; this gives the
   header and footer containers the city chrome background, on the seam every page passes. */
const CITY_CHROME_CSS = '<style id="cm-city-chrome">'
  + 'header.cm,header.masthead,.masthead,.cm-masthead,.topnav,.cm-header,.cm-drawer,.cm-ticker,header.site,header.top,header.header,'
  + 'body>header:not(.hero):not(.pf-hero):not(.cmr-hero):not(.page-hero),body>footer,footer.cf,footer.footer,.cm-footer'
  + '{background:#12151d;color:#ece7db;border-color:#262c3a}'
  + ':is(header,footer,.masthead,.cm-masthead,.cf) :is(.wordmark,.cm-wordmark) em{color:#e85d2a}'
  + 'footer.cf a{color:#e85d2a}.cf-fine{color:#93a3b8}.cf-fine a{color:#b9c4d6}'
  + 'body>footer :is(p,span,li,small){color:inherit}.cm-hero .cm-eyebrow{color:#e85d2a}'
  + '</style>';
function ensureChrome(html) {
  if (html.indexOf('id="cm-city-chrome"') !== -1 || html.indexOf('/assets/cm-city-ui.css') !== -1) return html;
  const i = html.search(/<\/head>/i);
  return i === -1 ? html : html.slice(0, i) + CITY_CHROME_CSS + html.slice(i);
}

async function withFavicon(res, mk, path) {
  try {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html')) return res;
    if (!res.body) return res;
    const body = await res.text();
    /* One seam, on the path every HTML response already takes - so a map
       added later cannot miss the key. */
    let out = ensureMarketNav(ensureBrand(ensureChrome(ensureGlobals(ensureIntent(ensureFavicon(body)), mk))));   // brand first, then the nav links
    out = ensureHeader(out, path);   // one header on every public page (16 Nov 2026)
    if (out.indexOf(CARTO_TOKEN) !== -1) out = out.split(CARTO_TOKEN).join(CARTO_KEY);
    out = keyBareTiles(out);
    if (out === body) return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    return new Response(out, { status: res.status, statusText: res.statusText, headers });
  } catch (e) {
    return res;   // never let favicon injection break a page
  }
}

function applyMarketSwaps(s, mk) {
  if (!mk || !s) return s;
  if (mk.accent) {
    s = s.replace(/#9fb4d8/gi, mk.accent)
         .replace(/#91a1ba/gi, mk.accent)
         .replace(/#5a73a8/gi, mk.accentDeep || mk.accent)
         .replace(/#6a7fa3/gi, mk.accentDeep || mk.accent)
         .replace(/159,180,216/g, mk.accentRgb);
  }
  /* City palette (26 Sep 2026): the light theme writes San Francisco's orange directly; another
     market gets its deep accent on light surfaces and its bright accent on the dark chrome. */
  if (mk.accent && mk.accent.toLowerCase() !== '#c2410c') {
    s = s.replace(/#c2410c/gi, mk.accentDeep || mk.accent).replace(/194,65,12/g, '0,109,117').replace(/#e85d2a/gi, mk.accent);
  }
  if (mk.region && mk.region !== 'San Francisco') {
    s = s.replace(/San Francisco/g, mk.region);
  }
  if (mk.tag && mk.tag !== 'sf') {
    s = s.replace(/\/og-sf\.jpg/g, '/og-' + mk.tag + '.jpg');   // its own card, not San Francisco's (S26)
  }
  if (!mk.dirPath) s = s.replace(/href="\/san-francisco-condos"/g, 'href="/"');
  if (mk.domain && mk.domain !== 'sanfranciscocondomarket.com') {
    s = s.replace(/sanfranciscocondomarket\.com/g, mk.domain);
  }
  if (mk.brand && mk.brand !== 'Condo Market SF') {
    s = s.replace(/Condo Market SF/g, mk.brand);
  }
  if (mk.tag && mk.tag !== 'sf') {
    s = s.replace(/Market<\/em> \u00b7 sf\b/g, 'Market</em> \u00b7 ' + mk.tag);
    s = s.replace(/Market \u00b7 sf\b/g, 'Market \u00b7 ' + mk.tag);
  }
  return s;
}

/* ---- the intelligence terminal's data: sf_intel_explorer, cached 15 minutes per market ---- */
async function sfIntelData(mk) {
  const key = new Request('https://sfi.cache/' + mk.domain + '/v1');
  let cache = null;
  try { cache = caches.default; const hit = await cache.match(key); if (hit) return await hit.json(); } catch (e) { cache = null; }
  try {
    const ctl = new AbortController(); const t = setTimeout(function () { ctl.abort(); }, 6000);
    const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/sf_intel_explorer', { method: 'POST', signal: ctl.signal,
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_domain: mk.domain }) });
    clearTimeout(t);
    if (!r.ok) return null;
    const d = await r.json();
    if (!d || !d.ok) return null;
    if (cache) { try { await cache.put(key, new Response(JSON.stringify(d), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=900' } })); } catch (e) {} }
    return d;
  } catch (e) { return null; }
}
function sfiNum(n) { return n == null ? '—' : Number(n).toLocaleString('en-US'); }
function sfiMoney(n) { if (n == null) return '—'; if (n >= 1e6) return '$' + (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/0+$/, '').replace(/[.]$/, '') + 'M'; return '$' + Math.round(n / 1000) + 'K'; }
function sfiDay(iso) { const M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; if (!iso) return ''; const p = String(iso).split('-'); return M[(+p[1]) - 1] + ' ' + (+p[2]) + ', ' + p[0]; }
/* the quote and the tiles as the server's first paint; the client redraws the same figures with sparklines */
function sfiFigures(D, mk) {
  const Q = D.quarters || [], LFQ = D.last_full_quarter, T = D.totals || {};
  let li = -1; for (let i = Q.length - 1; i >= 0; i--) { if (Q[i].t_ppsf != null && (!LFQ || Q[i].end <= LFQ)) { li = i; break; } }
  const q = li >= 0 ? Q[li] : null, ya = li >= 4 ? Q[li - 4] : null;
  let quote = '<div class="mi-px">—</div><div class="mi-meta">Too few recorded sales for a quarterly median yet.</div>';
  if (q) {
    const p = ya && ya.t_ppsf ? Math.round((q.t_ppsf / ya.t_ppsf - 1) * 1000) / 10 : null;
    const chg = p == null ? '<span class="mi-flat">—</span>' : p === 0 ? '<span class="mi-flat">level</span>' : '<span class="' + (p > 0 ? 'mi-up' : 'mi-dn') + '">' + (p > 0 ? '▲ +' : '▼ ') + (Math.abs(p) >= 10 ? Math.round(Math.abs(p)) : Math.abs(p).toFixed(1)) + '%</span>';
    quote = '<div class="mi-sym">' + cityEsc(mk.region.toUpperCase()) + ' CONDOS · $/SF INDEX</div><div class="mi-px">$' + sfiNum(q.t_ppsf) + '<span>/sf</span></div>' +
      '<div class="mi-chg">' + chg + ' <span class="mi-mute">vs the 12 months to ' + cityEsc(ya ? ya.q : 'a year earlier') + '</span></div>' +
      '<div class="mi-meta">Median $/sf of ' + sfiNum(q.t_np != null ? q.t_np : q.t_n) + ' recorded condo sales in the 12 months to ' + cityEsc(q.q) + ' · through ' + cityEsc(sfiDay(D.through)) + '</div>';
  }
  const tile = function (l, v, n) { return '<div class="mi-tile"><div class="mi-tl">' + l + '</div><div class="mi-tv">' + v + '</div><div class="mi-tn">' + n + '</div></div>'; };
  const tiles = tile('Median sale · 12 mo', sfiMoney(T.med12), 'n = ' + sfiNum(T.n12) + ' sales') + tile('Sales · 12 mo', sfiNum(T.n12), 'recorded closings') +
    tile('Buildings', sfiNum(T.buildings), sfiNum(T.homes) + ' homes · ' + sfiNum(T.hoods) + ' neighborhoods') + tile('Recorded sales', sfiNum(T.sales), 'since 2010, each counted once');
  return { quote: quote, tiles: tiles, through: D.through ? 'Recorded sales through ' + cityEsc(sfiDay(D.through)) + ' · ' : '' };
}
async function injectIntel(html, mk) {
  if (html.indexOf('<!--SFI-DATA-->') === -1) return html;
  const D = await sfIntelData(mk);
  const cfg = { sb: SUPABASE_URL, key: SUPABASE_ANON_KEY, domain: mk.domain, region: mk.region };
  let data = '<script>window.__SFIC=' + JSON.stringify(cfg).replace(/</g, '\\u003c') + ';' + (D ? 'window.__SFI=' + JSON.stringify(D).replace(/</g, '\\u003c') + ';' : '') + '</script>';
  html = html.replace('<!--SFI-DATA-->', function () { return data; });
  if (D) {
    const F = sfiFigures(D, mk);
    html = html.replace('<!--SFI-QUOTE-->', function () { return F.quote; }).replace('<!--SFI-TILES-->', function () { return F.tiles; }).replace('<!--SFI-THROUGH-->', function () { return F.through; });
  }
  return html;
}

async function renderChrome(request, env, kind) {
  const res = await env.ASSETS.fetch(request);
  const ct = res.headers.get('content-type') || '';
  if (!res.ok || !ct.includes('text/html')) return res;

  const mk = resolveMarket(new URL(request.url).hostname);
  const c  = chromeFor(mk, kind);
  let html = await res.text();

  const inject =
    '\n<script>window.__CM_MARKET__=' + JSON.stringify(mk.slug) + ';</script>' +
    '\n<script src="/assets/cm-track.js?v=' + TRACK_VER + '" defer></script>' +
    '\n<link rel="canonical" href="' + attr(c.url) + '">';
  html = html.replace('<head>', '<head>' + inject);

  html = html
    .replace(/<title>[\s\S]*?<\/title>/i, '<title>' + attr(c.title) + '</title>')
    .replace(/<meta\s+name="description"[^>]*>/i, '<meta name="description" content="' + attr(c.desc) + '">')
    .replace(/<meta\s+property="og:title"[^>]*>/i, '<meta property="og:title" content="' + attr(c.title) + '">')
    .replace(/<meta\s+property="og:description"[^>]*>/i, '<meta property="og:description" content="' + attr(c.desc) + '">')
    .replace(/<meta\s+property="og:url"[^>]*>/i, '<meta property="og:url" content="' + attr(c.url) + '">');

  if (mk.ogImage) {
    /* Serve the card from the host the crawler is actually on. og:image was
       hardcoded to www.; a crawl that lands on the apex then has to follow a
       redirect for the image, and X fetches a card image once and does not
       follow. Same-origin removes the hop entirely. */
    let ogAbs = mk.ogImage;
    try {
      const reqUrl = new URL(request.url);
      ogAbs = reqUrl.origin + new URL(mk.ogImage).pathname;
    } catch (e) { /* keep the registry value */ }
    ogAbs += (ogAbs.indexOf('?') === -1 ? '?v=' : '&v=') + OG_VER;
    const ogImg = attr(ogAbs);
    if (/<meta\s+property="og:image"[^>]*>/i.test(html)) {
      html = html.replace(/<meta\s+property="og:image"[^>]*>/i, '<meta property="og:image" content="' + ogImg + '">');
    } else {
      html = html.replace('<head>', '<head>\n<meta property="og:image" content="' + ogImg + '">');
    }
    if (/<meta\s+name="twitter:image"[^>]*>/i.test(html)) {
      html = html.replace(/<meta\s+name="twitter:image"[^>]*>/i, '<meta name="twitter:image" content="' + ogImg + '">');
    } else {
      html = html.replace('<head>', '<head>\n<meta name="twitter:image" content="' + ogImg + '">\n<meta name="twitter:card" content="summary_large_image">');
    }
    /* The tags a strict crawler looks for and this page never had. Declared
       once, after the two replacements above, so they cannot be duplicated. */
    if (html.indexOf('og:image:secure_url') === -1) {
      html = html.replace('<head>',
        '<head>\n<meta property="og:image:secure_url" content="' + ogImg + '">' +
        '\n<meta property="og:image:type" content="' + (/\.png(\?|$)/i.test(ogAbs) ? 'image/png' : 'image/jpeg') + '">' +
        '\n<meta property="og:image:alt" content="' + attr(mk.brand) + '">' +
        '\n<meta name="twitter:image:alt" content="' + attr(mk.brand) + '">');
    }
    if (html.indexOf('twitter:card') === -1) {
      html = html.replace('<head>', '<head>\n<meta name="twitter:card" content="summary_large_image">');
    }
  }

  if (kind === 'home') {
    /* S39: who runs the site, as markup. S58: the hero sized to the screen, not 2400 px on a phone. */
    html = html.replace('</head>', '<script type="application/ld+json">' + JSON.stringify(siteEntityLd(mk)).replace(/</g, '\\u003c') + '</script>\n</head>');
    const m0 = html.match(/<img class="cm-hero-img" src="([^"]*)"/i);
    const heroSrc = mk.heroImage || (m0 && m0[1]) || '';
    if (/[?&]w=\d+/.test(heroSrc)) {
      const at = function (w) { return heroSrc.replace(/([?&])w=\d+/, '$1w=' + w); };
      const set = [640, 1080, 1600, 2400].map(function (w) { return at(w) + ' ' + w + 'w'; }).join(', ');
      html = html
        .replace(/<img class="cm-hero-img" src="[^"]*"/i, '<img class="cm-hero-img" src="' + attr(at(1600)) + '" srcset="' + attr(set) + '" sizes="100vw" fetchpriority="high"')
        .replace(/<link rel="preload" as="image" href="[^"]*"/i, '<link rel="preload" as="image" href="' + attr(at(1600)) + '" imagesrcset="' + attr(set) + '" imagesizes="100vw"');
    }
  }
  if (false && kind === 'home' && mk.heroImage) {
    const hero = attr(mk.heroImage);
    html = html
      .replace(/(<img class="cm-hero-img" src=")[^"]*(")/i, function (m, a, b) { return a + hero + b; })
      .replace(/(<link rel="preload" as="image" href=")[^"]*(")/i, function (m, a, b) { return a + hero + b; });
  }

  // (Home active-listings teaser removed — replaced by building-list highlights.)

  /* The intelligence terminal (22 Oct 2026): the page is static; its data, the quote and the latest figures are
     stitched in here so the first paint has the numbers and a crawler sees them. The neighborhood and price-movement
     widgets this replaced are no longer injected; the terminal's neighborhood table does both. */
  if (kind === 'intel') html = await injectIntel(html, mk);

  // Comprehensive sitewide footer: replace the static page footer with CM_FOOTER.
  try {
    const fd = await fetchFooterData(mk);
    const cf = CM_FOOTER(fd);
    const fStart = html.indexOf('<footer');
    if (fStart !== -1) {
      const fEnd = html.indexOf('</footer>', fStart);
      if (fEnd !== -1) {
        html = html.slice(0, fStart) + cf + html.slice(fEnd + '</footer>'.length);
      } else {
        html = html.replace('</body>', cf + '</body>');
      }
    } else if (html.indexOf('</main>') !== -1) {
      html = html.replace('</main>', '</main>' + cf);
    } else {
      html = html.replace('</body>', cf + '</body>');
    }
  } catch (e) { /* leave original footer on failure */ }

  html = applyMarketSwaps(html, mk);

  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.set('content-type', 'text/html;charset=utf-8');
  return new Response(html, { status: 200, headers });
}

async function wrapStaticWithSwaps(request, env, mk) {
  const resp = await env.ASSETS.fetch(request);
  /* The 404 page gets the market's name too (it said "Condo Market SF" on every host, S26). */
  if (resp.status === 404 && (resp.headers.get('content-type') || '').toLowerCase().includes('text/html')) {
    let nf; try { nf = await resp.text(); } catch (e) { return resp; }
    const h404 = new Headers(resp.headers); h404.delete('content-length');
    return new Response(applyMarketSwaps(nf, mk), { status: 404, headers: h404 });
  }
  if (!resp.ok) return resp;
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  const isText = ct.startsWith('text/') || ct.includes('javascript') || ct.includes('xml') || ct.includes('json');
  if (!isText) return resp;
  let body;
  try { body = await resp.text(); } catch (e) { return resp; }
  body = applyMarketSwaps(body, mk);
  if (/^\/how-it-works\/?(index\.html)?$/.test(new URL(request.url).pathname)) body = localizeHowItWorks(body, mk);
  /* Meet Tim on every public SF page (Tim, 2 Nov 2026: "add it on more pages, including the home page"): the static
     pages carry their own footer, so the card goes just above it. Desk, account and tool pages are left alone. */
  if (ct.includes('text/html') && /sanfranciscocondomarket\.com$/.test(String(mk && mk.domain || '')) && body.indexOf('mt-sf') === -1 && body.indexOf('class="meet-agent"') === -1
      && !/^\/(admin|auth|dashboard|building-dashboard|upload|campaigns|petition|welcome|claim|owner-signup|contractor|partner(?:\/|$)|documents|disclosure|cma|hoa-pitch|404)/.test(new URL(request.url).pathname)) {
    const fi = body.search(/<footer[\s>]/);
    body = fi !== -1 ? body.slice(0, fi) + meetTimSF() + body.slice(fi) : body.replace('</body>', meetTimSF() + '</body>');
  }
  body = applyOgRotation(body, new URL(request.url), mk);
  const headers = new Headers(resp.headers);
  headers.delete('content-length');
  return new Response(body, { status: resp.status, statusText: resp.statusText, headers });
}

/* BACK IN A FEW MINUTES (Tim, 23 Oct 2026). What a Build A Page link shows while the database behind it is
   down: a tower going up under a crane, so it reads as work in progress rather than a dead link. 503 with
   Retry-After, never cached or indexed; the page checks itself every 20 s and opens as soon as it answers. */
function pageOutageResponse(mk) {
  const A = mk.accent || '#C2410C', ink = '#e8e3d8';
  const ph = String(mk.agentPhone || '+14156919272').replace(/\D/g, '').slice(-10);
  const phDisp = '(' + ph.slice(0, 3) + ') ' + ph.slice(3, 6) + '-' + ph.slice(6);
  let wins = '';
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
    wins += '<rect class="bk-w" x="' + (126 + c * 19) + '" y="' + (134 + r * 16) + '" width="11" height="9" rx="1" style="animation-delay:'
      + ((3 - r) * 0.32 + c * 0.14).toFixed(2) + 's"/>';
  }
  const svg = '<svg class="bk-art" viewBox="0 0 320 214" role="img" aria-label="A building going up under a crane">'
    + '<line x1="24" y1="200" x2="296" y2="200" stroke="rgba(232,227,216,.28)" stroke-width="1.5"/>'
    + '<rect x="118" y="126" width="84" height="74" fill="#161b27" stroke="rgba(232,227,216,.55)" stroke-width="1.5"/>' + wins
    + '<rect class="bk-sc" x="118" y="96" width="84" height="30" fill="none" stroke="' + A + '" stroke-width="1.5"/>'
    + '<line class="bk-sc" x1="118" y1="111" x2="202" y2="111" stroke="' + A + '" stroke-width="1"/>'
    + '<line class="bk-sc" x1="146" y1="96" x2="146" y2="126" stroke="' + A + '" stroke-width="1"/><line class="bk-sc" x1="174" y1="96" x2="174" y2="126" stroke="' + A + '" stroke-width="1"/>'
    + '<g stroke="rgba(232,227,216,.7)" stroke-width="1.4" fill="none">'
    + '<line x1="238" y1="200" x2="238" y2="30"/><line x1="246" y1="200" x2="246" y2="30"/>'
    + '<polyline points="238,200 246,186 238,172 246,158 238,144 246,130 238,116 246,102 238,88 246,74 238,60 246,46 238,32"/>'
    + '<line x1="140" y1="30" x2="290" y2="30"/><line x1="242" y1="30" x2="242" y2="12"/>'
    + '<line x1="242" y1="12" x2="146" y2="30"/><line x1="242" y1="12" x2="288" y2="30"/></g>'
    + '<rect x="274" y="31" width="14" height="10" fill="rgba(232,227,216,.35)"/>'
    + '<rect x="234" y="33" width="16" height="9" rx="1.5" fill="#161b27" stroke="rgba(232,227,216,.7)" stroke-width="1.2"/>'
    + '<g class="bk-tr"><rect x="-5" y="29" width="10" height="4" fill="' + ink + '"/>'
    + '<rect class="bk-cb" x="-0.5" y="33" width="1" height="55" fill="rgba(232,227,216,.75)"/>'
    + '<g class="bk-ld"><rect x="-8" y="88" width="16" height="8" rx="1" fill="' + A + '"/></g></g>'
    + '</svg>';
  const css = '*{box-sizing:border-box;margin:0;padding:0}'
    + 'body{background:#0f131d;color:' + ink + ';font-family:"DM Sans",system-ui,sans-serif;font-weight:300;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:40px 20px;-webkit-font-smoothing:antialiased}'
    + '.bk{max-width:580px;width:100%;text-align:center}'
    + '.bk-art{width:min(340px,86vw);height:auto;display:block;margin:0 auto 14px;overflow:visible}'
    + '.bk-bar{position:relative;height:2px;width:min(260px,70vw);margin:0 auto 30px;background:rgba(232,227,216,.12);border-radius:2px;overflow:hidden}'
    + '.bk-bar i{position:absolute;top:0;left:0;height:100%;width:38%;background:' + A + ';border-radius:2px;animation:bk-bar 1.8s ease-in-out infinite}'
    + '.bk-k{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:' + A + ';margin-bottom:20px}'
    + 'h1{font-family:"Playfair Display",Georgia,serif;font-style:italic;font-weight:500;font-size:clamp(40px,7vw,68px);line-height:1.04;margin-bottom:20px}'
    + 'h1 span{color:' + A + '}'
    + 'p{font-size:17px;color:rgba(232,227,216,.66);max-width:44ch;margin:0 auto 18px}'
    + '.bk-st{display:inline-flex;align-items:center;gap:9px;font-size:13px;color:rgba(232,227,216,.55);margin-bottom:30px}'
    + '.bk-st i{width:7px;height:7px;border-radius:50%;background:' + A + ';animation:bk-pulse 1.6s ease-in-out infinite}'
    + '.bk-row{display:flex;gap:14px;justify-content:center;flex-wrap:wrap}'
    + '.bk-b{display:inline-block;padding:13px 24px;border-radius:999px;font:500 14px "DM Sans",system-ui,sans-serif;text-decoration:none;cursor:pointer;transition:all .15s}'
    + '.bk-p{background:' + A + ';color:#fff;border:1px solid ' + A + '}.bk-p:hover{opacity:.88}'
    + '.bk-s{background:transparent;color:' + ink + ';border:1px solid rgba(232,227,216,.22)}.bk-s:hover{border-color:' + A + ';color:' + ink + '}'
    + '.bk-w{fill:' + A + ';opacity:.1;animation:bk-win 3.4s ease-in-out infinite}'
    + '.bk-sc{stroke-dasharray:5 4;animation:bk-ants 1s linear infinite}'
    + '.bk-tr{animation:bk-tr 6s ease-in-out infinite}'
    + '.bk-cb{transform-box:fill-box;transform-origin:50% 0;animation:bk-cb 6s ease-in-out infinite}'
    + '.bk-ld{animation:bk-ld 6s ease-in-out infinite}'
    + '@keyframes bk-win{0%,100%{opacity:.1}35%,55%{opacity:.95}}'
    + '@keyframes bk-ants{to{stroke-dashoffset:-9}}'
    + '@keyframes bk-tr{0%{transform:translateX(222px)}25%,78%{transform:translateX(160px)}100%{transform:translateX(222px)}}'
    + '@keyframes bk-cb{0%,25%{transform:scaleY(.24)}45%,58%{transform:scaleY(1)}78%,100%{transform:scaleY(.24)}}'
    + '@keyframes bk-ld{0%,25%{transform:translateY(-41.8px)}45%,58%{transform:translateY(0)}78%,100%{transform:translateY(-41.8px)}}'
    + '@keyframes bk-bar{0%{transform:translateX(-100%)}100%{transform:translateX(270%)}}'
    + '@keyframes bk-pulse{0%,100%{opacity:.35}50%{opacity:1}}'
    + '@media (prefers-reduced-motion:reduce){.bk-w,.bk-sc,.bk-tr,.bk-cb,.bk-ld,.bk-bar i,.bk-st i{animation:none}.bk-w{opacity:.6}.bk-tr{transform:translateX(160px)}}';
  const js = '(function(){var n=20,busy=false,tries=0,el=document.getElementById("bk-n");'
    + 'function check(){busy=true;el.textContent="now";fetch(location.href,{cache:"no-store",credentials:"same-origin"})'
    + '.then(function(r){if(r.status===200){location.reload();return;}done();}).catch(done);}'
    + 'function done(){busy=false;tries++;n=tries>15?60:20;el.textContent="in "+n+"s";}'
    + 'document.getElementById("bk-go").addEventListener("click",function(){if(!busy)check();});'
    + 'setInterval(function(){if(busy)return;n--;if(n<=0)check();else el.textContent="in "+n+"s";},1000);})();';
  const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="robots" content="noindex, nofollow"><title>Back in a few minutes · ' + cityEsc(mk.brand || 'Condo Market') + '</title>'
    + '<link rel="icon" href="/favicon.svg"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
    + '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;1,500&family=DM+Sans:wght@300;400;500&display=swap" rel="stylesheet">'
    + '<style>' + css + '</style></head><body><main class="bk">' + svg
    + '<div class="bk-bar" aria-hidden="true"><i></i></div>'
    + '<div class="bk-k">Back in a few minutes</div>'
    + '<h1>This page is <span>being worked on.</span></h1>'
    + '<p>We&rsquo;re doing some work on the system behind it. Nothing has been lost, and the page will open by itself the moment it&rsquo;s ready.</p>'
    + '<div class="bk-st" aria-live="polite"><i></i><span>Checking again <b id="bk-n">in 20s</b></span></div>'
    + '<div class="bk-row"><button type="button" id="bk-go" class="bk-b bk-p">Try again now</button>'
    + '<a class="bk-b bk-s" href="tel:+1' + ph + '">Call ' + cityEsc(mk.agentFirst || 'Tim') + ' &middot; ' + phDisp + '</a></div>'
    + '</main><script>' + js + '</script></body></html>';
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '30',
    'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow, noarchive' } });
}


/* ============================================================================
   CITY UI ON THE CONDO MARKET (26 Sep 2026)
   The condo market takes the City Markets' UI and UX page by page. The design
   system is the City Markets' own stylesheet, published as
   /assets/cm-city-ui.css (the accent swapped to the condo orange). These are
   its shared pieces - header, agent strip, footer - and the pages built on it.
   ========================================================================== */
const CITY_UI_VER = '7';

function cityEsc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function citySlug(s) { return String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

function cityHead(title, desc, canonical, extra) {
  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n' +
    '<title>' + cityEsc(title) + '</title>\n<meta name="description" content="' + cityEsc(desc) + '">\n' +
    '<link rel="canonical" href="' + canonical + '">\n' +
    '<meta property="og:title" content="' + cityEsc(title) + '">\n<meta property="og:description" content="' + cityEsc(desc) + '">\n' +
    '<meta property="og:url" content="' + canonical + '">\n' + ((extra || '').indexOf('property="og:image"') === -1 ? '<meta property="og:image" content="https://www.sanfranciscocondomarket.com/og-sf.jpg">\n' : '') +
    '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,600;1,500&family=DM+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">\n' +
    '<link rel="stylesheet" href="/assets/cm-city-ui.css?v=' + CITY_UI_VER + '">\n' + (extra || '') + '</head>\n';
}

function cityNav(active) {
  const a = (href, label, key, extra) => '<a href="' + href + '"' + (active === key ? ' aria-current="page" class="on"' : '') + (extra || '') + '>' + label + '</a>';
  return '<body>\n<nav class="nav">\n  <div class="nav-inner">\n' +
    '    <a class="wordmark" href="/" style="--bs:1.00"><b>Condo</b> Market<span class="tag">SF</span></a>\n' +
    '    <div class="nav-links">\n' +
    '      ' + a('/active-listings/', '<span class="live-dot"></span>For sale', 'forsale') + '\n' +
    '      ' + a('/off-market/', 'Off market', 'offmarket') + '\n' +
    '      ' + a('/#atlas', 'Buildings', 'buildings') + '\n' +
    '      ' + a('/market-reports/', 'Reports', 'reports') + '\n' +
    '      ' + a('/intelligence/', 'Intelligence', 'intelligence') + '\n' +
    '      ' + a('/how-it-works/', 'How it works', 'how') + '\n' +
    '    </div>\n' +
    '    <div class="nav-right"><a class="nav-cta" href="#signin" data-cm-auth="login">Sign in</a></div>\n' +
    '    <button class="burger" aria-label="Open menu" aria-expanded="false" id="burger"><span></span><span></span><span></span></button>\n' +
    '  </div>\n</nav>\n' +
    /* The phone menu (20 Oct 2026). The burger toggled a class on <nav> that no stylesheet knew, and the links and
       the sign-in pill were display:none under 700px — so on a phone the menu opened nothing and there was no way
       to sign in. The drawer the stylesheet already styles (.drawer, .drawer.open) now exists, and its Sign in
       hands the click to the header's control, which cm-auth-nav.js binds (it binds the first one only). */
    '<div class="drawer" id="drawer">\n' +
    '  ' + a('/active-listings/', '<span class="live-dot"></span>For sale', 'forsale') + '\n' +
    '  ' + a('/off-market/', 'Off market', 'offmarket') + '\n' +
    '  ' + a('/#atlas', 'Buildings', 'buildings') + '\n' +
    '  ' + a('/market-reports/', 'Reports', 'reports') + '\n' +
    '  ' + a('/intelligence/', 'Intelligence', 'intelligence') + '\n' +
    '  ' + a('/how-it-works/', 'How it works', 'how') + '\n' +
    '  <a href="/methodology/">Methodology</a>\n' +
    '  <a class="nav-cta" href="#signin" id="drawerSignin" data-cta="nav:signin">Sign in</a>\n' +
    '</div>\n';
}

/* MEET TIM, SHOWCASED (Tim, 2 Nov 2026: "include the Meet Tim section at the bottom of all the same pages as the CITY
   markets on the SF condo market > aka showcase it more"). The city markets' card (the cartoon, the name, the licence,
   what he does, the link), larger, self-styled so it reads the same under either footer, on every SF page. */
const SF_CARTOON = '/assets/tim-sf-cartoon-v4.jpg';
function meetTimSF() {
  /* Tim, 2 Nov 2026: "Stick to the current version > add it on more pages, including the home page": the same card the
     city-style SF pages already had (round cartoon, one line, Meet Tim), self-styled so it shows under either footer. */
  return '<section class="mt-sf" data-sec="agent"><style>' +
    '.mt-sf{padding:44px 0;background:#f3f5f8}.mt-sf .wrap{max-width:1440px;margin:0 auto;padding:0 clamp(16px,4vw,64px)}' +
    '.mt-sf .mt-card{display:flex;gap:22px;align-items:center;justify-content:space-between;flex-wrap:wrap;border:1px solid #dde2ea;border-radius:14px;padding:20px 24px;background:#f7f8fa}' +
    '.mt-sf .mt-img{width:96px;height:96px;flex:0 0 96px;border-radius:50%;object-fit:cover;border:3px solid rgba(255,255,255,.85);box-shadow:0 2px 10px rgba(0,0,0,.12)}' +
    '.mt-sf .mt-text{flex:1 1 220px;min-width:0}' +
    '.mt-sf .mt-eb{display:block;font-family:\'JetBrains Mono\',monospace;font-size:.6rem;letter-spacing:.16em;text-transform:uppercase;color:#c2410c;margin-bottom:7px}' +
    '.mt-sf p{margin:0;max-width:56ch;font-size:.95rem;line-height:1.55;color:#20242e}' +
    '.mt-sf .mt-cta{flex-shrink:0;border:1px solid #c2410c;border-radius:999px;padding:11px 20px;color:#c2410c;font-weight:600;text-decoration:none;white-space:nowrap}' +
    '.mt-sf .mt-cta:hover{background:#c2410c;color:#fff}' +
    /* 20 Nov 2026: the card follows the theme of the page it sits on (script below) */
    '.mt-sf.mt-dark .mt-card{background:linear-gradient(180deg,rgba(255,255,255,.03),rgba(255,255,255,0));border-color:rgba(217,154,78,.24)}' +
    '.mt-sf.mt-dark .mt-eb{color:#e6b26f}.mt-sf.mt-dark p{color:#c6cbd6}.mt-sf.mt-dark .mt-img{border-color:rgba(217,154,78,.45);box-shadow:none}' +
    '.mt-sf.mt-dark .mt-cta{border-color:rgba(217,154,78,.6);color:#e6b26f}.mt-sf.mt-dark .mt-cta:hover{background:#d99a4e;border-color:#d99a4e;color:#0b0d12}' +
    '@media(max-width:640px){.mt-sf .mt-card{padding:18px}.mt-sf .mt-cta{width:100%;text-align:center}}' +
    '</style><div class="wrap"><div class="mt-card">' +
    '<img class="mt-img" src="' + SF_CARTOON + '" alt="Tim McMullen" width="96" height="96" loading="lazy">' +
    '<div class="mt-text"><span class="mt-eb">The agent behind Condo Market SF</span>' +
    '<p>Condo Market SF is run by one licensed agent, not a portal. Tim publishes the record, answers the questions and takes the calls.</p></div>' +
    '<a class="mt-cta" href="https://mcmullenresidential.com/meet-tim" target="_blank" rel="noopener" data-cta="meet_agent">Meet Tim &#8599;</a>' +
    '</div></div></section>' + MT_THEME_JS + '\n';
}
/* 20 Nov 2026 (Tim: "the agent section background and palette should always follow the theme of the page"): the card
   takes the background of the section above it (or that section's last child, when it is a transparent wrapper) and
   its dark palette when that background is dark. */
const MT_THEME_JS = '<script>(function(){var s=document.currentScript&&document.currentScript.previousElementSibling;if(!s||!s.classList.contains("mt-sf"))return;' +
  'function bg(e){if(!e)return "";var b=getComputedStyle(e).backgroundColor||"",v=b.match(/[0-9.]+/g);if(!v||v.length<3||(v.length>3&&+v[3]===0))return "";return b}' +
  'function prev(e){e=e&&e.previousElementSibling;while(e&&/^(SCRIPT|STYLE|LINK|TEMPLATE|NOSCRIPT)$/.test(e.tagName))e=e.previousElementSibling;return e}' +
  'function last(e){e=e&&e.lastElementChild;while(e&&/^(SCRIPT|STYLE|LINK|TEMPLATE|NOSCRIPT)$/.test(e.tagName))e=e.previousElementSibling;return e}' +
  'var e=prev(s),c="",i=0;while(e&&!c&&i<6){c=bg(e);if(!c)e=last(e);i++}' +
  'if(!c)return;var v=c.match(/[0-9.]+/g);s.style.setProperty("background",c,"important");if((0.299*v[0]+0.587*v[1]+0.114*v[2])/255<0.45)s.classList.add("mt-dark")})();</script>';

function cityFooter(payload) {
  const hoods = (payload.hoods || []).slice(0, 12);
  const blds = (payload.buildings || []).slice(0, 12);
  /* The cartoon (Tim, 1 Nov 2026: "Make a cartoon image of Tim for San Francisco ... add this to all sf pages") */
  return meetTimSF() +
    '<footer>\n  <div class="wrap">\n    <div class="seo-foot" aria-label="Explore San Francisco condos">\n' +
    '  <style>.seo-foot{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:26px 30px;padding:6px 0 30px;margin-bottom:26px;border-bottom:1px solid rgba(255,255,255,.08)}' +
    '.seo-foot h4{font-family:\'JetBrains Mono\',monospace;font-size:.6rem;letter-spacing:.14em;text-transform:uppercase;opacity:.75;margin:0 0 10px}' +
    '.seo-foot ul{list-style:none;margin:0;padding:0}.seo-foot li{margin:0 0 5px;line-height:1.35}' +
    '.seo-foot a{color:inherit;opacity:.78;text-decoration:none;font-size:.82rem}.seo-foot a:hover{opacity:1;text-decoration:underline}' +
    '.seo-foot .sf-more{display:inline-block;margin-top:6px;font-size:.78rem;opacity:.95}</style>\n' +
    (payload.hubPages === false ? '' :
    '  <div class="sf-col"><h4>Neighborhoods in San Francisco</h4><ul>' +
    hoods.map((h) => '<li><a href="/neighborhood/' + citySlug(h.h) + '">' + cityEsc(h.h) + '</a></li>').join('') +
    '</ul><a class="sf-more" href="/neighborhoods">All neighborhoods &rarr;</a></div>\n') +
    '  <div class="sf-col"><h4>Condo buildings</h4><ul>' +
    blds.map((b) => '<li><a href="/building/' + cityEsc(b.s) + '">' + cityEsc(b.n) + '</a></li>').join('') +
    '</ul><a class="sf-more" href="/san-francisco-condos">All buildings &rarr;</a></div>\n' +
    '  <div class="sf-col"><h4>The condo markets</h4><ul>' +
    '<li><a href="https://www.sanfranciscocondomarket.com/">San Francisco condos</a></li>' +
    '<li><a href="https://www.siliconvalleycondomarket.com/">Silicon Valley condos</a></li>' +
    '<li><a href="https://www.eichlermarket.com/">Eichler homes</a></li></ul></div>\n' +
    '    </div>\n' +
    '    <div class="foot-grid">\n' +
    '      <div><a class="wordmark" href="/" style="--bs:1.00"><b>Condo</b> Market<span class="tag">SF</span></a>\n' +
    '        <p style="color:var(--slate-dim);font-size:.84rem;margin-top:12px;max-width:36ch">The complete record of San Francisco condominiums.</p></div>\n' +
    '      <div><h4>Index</h4><a href="/active-listings/">For sale</a><a href="/off-market/">Off market</a><a href="/#atlas">Buildings</a>' +
    (payload.hubPages === false ? '' : '<a href="/neighborhoods">Neighborhoods</a><a href="/san-francisco-condo-market-stats">Market stats</a><a href="/san-francisco-condo-rankings">Rankings</a>') +
    '<a href="/market-reports/">Market reports</a><a href="/news/">News</a>' +
    '<a href="/intelligence/">Intelligence</a><a href="/how-it-works/">How it works</a><a href="/investor-exchange/">The Exchange</a></div>\n' +
    '      <div><h4>Contact</h4><a href="mailto:tim@mcmullen.properties">tim@mcmullen.properties</a><a href="/methodology/">Methodology</a></div>\n' +
    '    </div>\n' +
    '    <p class="disclosure">&copy; 2026 Condo Market SF &middot; Platform operated by McMullen Properties LLC, which is not a real estate brokerage &middot; ' +
    'Real estate services provided by Tim McMullen, Broker, CA DRE #02016832. Condo Market SF is a marketing platform and is not a real estate brokerage. ' +
    'Building and sales information is compiled from public records and other sources; it is deemed reliable but not guaranteed and should be independently verified.</p>\n' +
    '  </div>\n</footer>\n';
}

function cityTail(scripts) {
  return (scripts || '') +
    '<script type="module" src="/assets/cm-auth-nav.js?v=' + NAV_VER + '"></script>\n' +
    '<script>' + "(function(){var b=document.getElementById('burger'),d=document.getElementById('drawer');if(!b||!d)return;var H=document.documentElement;\nvar x=document.createElement('button');x.type='button';x.className='drawer-x';x.setAttribute('aria-label','Close menu');x.innerHTML='&times;';d.insertBefore(x,d.firstChild);\nvar w=document.querySelector('.nav .wordmark');if(w){var br=document.createElement('div');br.className='drawer-brand';br.innerHTML=w.innerHTML;d.insertBefore(br,d.firstChild);}\nvar sc=document.createElement('div');sc.className='drawer-scrim';d.parentNode.insertBefore(sc,d.nextSibling);\nfunction set(o){d.classList.toggle('open',o);H.classList.toggle('drawer-open',o);b.setAttribute('aria-expanded',o?'true':'false');}\nb.addEventListener('click',function(){set(!d.classList.contains('open'));});x.addEventListener('click',function(){set(false);});sc.addEventListener('click',function(){set(false);});\nd.addEventListener('click',function(e){if(e.target.closest&&e.target.closest('a'))set(false);});\ndocument.addEventListener('keydown',function(e){if(e.key==='Escape')set(false);});\n/* a swipe from the left edge opens it, a swipe left on it closes it */\nvar sx=null,sy=null,edge=false;document.addEventListener('touchstart',function(e){var t=e.touches[0];sx=t.clientX;sy=t.clientY;edge=sx<24;},{passive:true});\ndocument.addEventListener('touchend',function(e){if(sx==null)return;var t=e.changedTouches[0],dx=t.clientX-sx,dy=Math.abs(t.clientY-sy);sx=null;if(dy>80)return;if(edge&&dx>60&&!d.classList.contains('open')&&window.innerWidth<=700)set(true);else if(dx<-60&&d.classList.contains('open'))set(false);},{passive:true});\n})();" +
    '(function(){var d=document.getElementById("drawer"),ds=document.getElementById("drawerSignin");if(ds)ds.addEventListener("click",function(e){var h=document.querySelector(".nav-right [data-cm-auth]")||document.querySelector("[data-cm-auth]");if(h){e.preventDefault();if(d){d.classList.remove("open");document.documentElement.classList.remove("drawer-open");}h.click();}});})();' +
    '(function(){' +
    'var io="IntersectionObserver" in window?new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add("in");io.unobserve(e.target);}});},{rootMargin:"0px 0px -8% 0px"}):null;' +
    'document.querySelectorAll(".reveal").forEach(function(el){io?io.observe(el):el.classList.add("in");});})();</script>\n' +
    '</body>\n</html>\n';
}

/* ---------------------------------------------------------------------------
   /off-market/  - the City Markets' Off Market page, for condos.
   No address, no price, no owner in the HTML. A Make Me Move price is
   members-only; the page never carries one.
   COMING SOON (Tim, 16 Oct 2026): every coming-soon condo from the MLS portal,
   "the same way we display Probate listings on the developer page: Pin +
   property card + sign-up gate in order to see the address, price, photos".
   The public card carries the neighbourhood, beds, baths and size; the public
   pin is moved 120-260 m off the home (coming_soon_public). A signed-in member
   gets the exact pin, the address, the price, the photos and the requests from
   offmarket_member_payload, through /assets/cm-offmarket.js.
   MAP FIRST (Tim, 16 Oct 2026): the map is the first fold, with layer tabs
   (Coming soon by default, Investor Exchange, Owners' numbers, Every building).
   No active-listing pins: a building pin opens its dossier. Featured listings
   (exchange_featured_public on the city platform: premium distribution and a
   signed listing agreement) are pinned on every layer and carded in the panel.
   The map itself is /assets/cm-offmarket-map.js, reading <script id="omData">.
   ------------------------------------------------------------------------- */
/* cm-auth-nav.js (the account menu). Bump on every change: /assets/* is edge-cached. */
const NAV_VER = '5';
const OM_VER = '23';
const OM_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function omDay(iso) { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? OM_MON[+m[2] - 1] + ' ' + (+m[3]) : ''; }
function omSpec(c) {
  return [c.bd != null && c.bd !== '' ? c.bd + ' bd' : '', c.ba != null && c.ba !== '' ? c.ba + ' ba' : '',
    c.sf ? Number(c.sf).toLocaleString('en-US') + ' sq ft' : ''].filter(Boolean).join(' \u00b7 ');
}
/* The attributes cm-offmarket.js reads: which market, and where the Investor Exchange lives. */
function omCfgAttrs(om) {
  om = om || {};
  return ' data-om-domain="' + cityEsc(om.domain || 'sanfranciscocondomarket.com') + '"' +
    (om.aMarket ? ' data-om-a-url="' + SB_A_URL + '" data-om-a-key="' + SB_A_KEY + '" data-om-a-market="' + om.aMarket + '"' : '');
}
function renderOffMarket(payload) {
  const T = payload.totals || {};
  const num = (n) => Number(n || 0).toLocaleString('en-US');
  const mmm = Number(T.mmm_named || 0);
  const cs = Array.isArray(payload.coming_soon) ? payload.coming_soon : [];
  const csN = cs.length;
  const feat = Array.isArray(payload.featured) ? payload.featured : [];
  const exAll = Array.isArray(payload.exchange) ? payload.exchange : [];
  const exN = exAll.length;
  const bySlug = {};
  (payload.buildings || []).forEach((b) => { bySlug[b.s] = b; });
  /* THE SAN FRANCISCO LIST (Tim, 16 Nov 2026): "make the Off Market section require an email to see the VIP list ...
     Replicate the VIP market experience for off market condos", and "Ensure Off Market condos in san francisco is still SEO
     relevant, AI searchable". The page is the City Markets' VIP List (renderVipList on the city platform) for condos: a
     private list behind an email. In public it carries counts and locked cards only, in the City Markets' public wording
     ("Exclusive Deals": no Coming Soon, no MLS, nothing from a listing). An email opens a free account on the spot
     (/assets/cm-vip-join.js), and the member's cards, pins and requests load as before (cm-offmarket.js). The words people
     search for (off-market condos in San Francisco) lead the title, the H1 and an FAQ with its FAQPage markup, and every
     building is linked by neighborhood. */
  const region = payload.region || 'San Francisco';
  const listName = 'The ' + region + ' List';
  const crest = region.split(/\s+/).map((w) => w.charAt(0)).join('').slice(0, 3).toUpperCase();
  const newN = cs.filter((c) => c.since && (Date.now() - Date.parse(c.since + 'T12:00:00Z')) < 7 * 864e5).length;
  const title = 'Off-Market Condos in San Francisco — The San Francisco List | Condo Market SF';
  const desc = 'Off-market condos in San Francisco: ' + (csN ? num(csN) + ' Exclusive Deals' : 'Exclusive Deals') + ' shown only to members of The San Francisco List, ' +
    (exN ? num(exN) + ' investor-owned units on The Exchange, ' : 'investor-owned units on The Exchange, ') +
    'owners’ private prices, and an offer on any of ' + num(T.homes) + ' homes in ' + num(T.buildings) + ' buildings. Free to join with an email.';
  const canonical = 'https://www.sanfranciscocondomarket.com/off-market/';
  const head = '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">\n' +
    '<style>' +
    /* the map: under the List since 16 Nov 2026 (it was the first fold) */
    '.om-top{padding:64px 0 34px!important}' +
    '.omt-head{display:flex;justify-content:space-between;align-items:flex-end;gap:10px 32px;flex-wrap:wrap;margin:0 0 16px}' +
    '.omt-h1{font-family:"Playfair Display",serif;font-size:clamp(1.9rem,4vw,2.9rem);line-height:1.06;letter-spacing:-.01em;margin:8px 0 0;color:var(--ink)}' +
    '.omt-h1 em{color:#C2410C}.omt-sub{max-width:52ch;color:var(--slate);font-size:.95rem;line-height:1.55;margin:0}' +
    '.omt-tabs{display:flex;gap:8px;overflow-x:auto;padding:2px 2px 12px;margin:0 -2px;scrollbar-width:none}.omt-tabs::-webkit-scrollbar{display:none}' +
    '.omt-tab{appearance:none;flex:0 0 auto;display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);background:#fff;color:var(--ink);font:600 .86rem "DM Sans",system-ui,sans-serif;padding:9px 14px;border-radius:999px;cursor:pointer;white-space:nowrap}' +
    '.omt-tab b{font-family:"JetBrains Mono",monospace;font-weight:500;font-size:.74rem;color:var(--slate);background:#f1f3f6;border-radius:999px;padding:2px 7px}' +
    '.omt-tab.on{background:#12151d;border-color:#12151d;color:#fff}.omt-tab.on b{background:rgba(255,255,255,.14);color:#fff}' +
    '.omt-tab i{display:inline-block;width:20px;height:10px;border-radius:999px}' +
    '.omt-tab i.cs{background:#12151d;border:2px solid #C2410C}.omt-tab i.ex{background:#fff;border:2px solid #C2410C}.omt-tab i.mm{background:#fff;border:2px solid #12151d}.omt-tab i.b{width:10px;background:#5d6575}' +
    '.omt-tab.on i.cs{border-color:#f28c63}.omt-tab.on i.mm{border-color:#fff}' +
    '.om-top #cbmap{height:clamp(420px,calc(100vh - 290px),640px)}' +
    /* the panel sits inside the map and scrolls inside it; an X closes it to show the whole map (Tim, 16 Oct 2026) */
    '.om-top .mact-side{top:12px;right:12px;width:min(340px,40%);max-height:calc(100% - 24px);overflow:auto;border-radius:14px;scrollbar-width:thin}' +
    '.om-top .mact-card{position:relative;padding:18px 18px 16px;border-radius:14px;background:#fff}' +
    '.om-top .mact-h{font-size:1.15rem;line-height:1.25;margin-top:6px;padding-right:28px}.om-top .mact-lede{font-size:.84rem;margin-top:6px}' +
    '.om-top .act-k{padding-right:34px}' +
    '.om-x{position:absolute;top:10px;right:10px;width:30px;height:30px;border-radius:50%;border:0;background:#f1f3f6;color:#1a1f2e;font-size:19px;line-height:30px;text-align:center;cursor:pointer;z-index:3;padding:0}' +
    '.om-x:hover{background:#12151d;color:#fff}' +
    '.om-closed .mact-side{display:none!important}' +
    '.om-reopen{position:absolute;top:12px;right:12px;z-index:1000;appearance:none;border:0;background:#12151d;color:#fff;font:600 .84rem "DM Sans",system-ui,sans-serif;padding:9px 14px;border-radius:999px;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.25)}' +
    '.om-reopen[hidden]{display:none}.om-reopen:hover{background:#C2410C}' +
    '.om-pane[hidden]{display:none}' +
    '.om-pane .mact-lede b{color:var(--ink)}' +
    '.om-find{display:flex;gap:8px;margin-top:14px}.om-find input{flex:1;min-width:0;border:1px solid var(--line);border-radius:10px;padding:11px 12px;font:inherit;font-size:16px;background:#fff;color:var(--ink)}' +
    '.om-find button{appearance:none;border:0;background:#C2410C;color:#fff;font:600 .9rem "DM Sans",system-ui,sans-serif;padding:0 16px;border-radius:10px;cursor:pointer}' +
    '.om-row{appearance:none;display:block;width:100%;text-align:left;background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-top:8px;cursor:pointer;font:inherit;color:var(--ink)}' +
    '.om-row:hover{border-color:#C2410C}.om-row b{display:block;font-size:.92rem}.om-row span{font-size:.8rem;color:var(--slate)}' +
    '.leaflet-div-icon.om-di{background:none;border:0}' +
    '.om-pin{display:inline-block;transform:translate(-50%,-50%);border-radius:999px;font:600 9.5px/1 "JetBrains Mono",monospace;letter-spacing:.06em;text-transform:uppercase;padding:5px 7px;white-space:nowrap;max-width:150px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(0,0,0,.35);cursor:pointer}' +
    '.om-pin b{display:inline-block;margin-left:5px;padding:1px 5px;border-radius:999px;background:#C2410C;color:#fff;font-weight:600}.om-pin.on b{background:#12151d}' +
    '.om-pin.cs.st{font-family:"DM Sans",system-ui,sans-serif;font-size:11px;letter-spacing:0;text-transform:none;padding:5px 9px}' +
    '.om-bhero{position:relative;height:130px;border-radius:12px;background:#e8ebf1 center/cover no-repeat;margin:10px 0 6px}' +
    '.om-bhero span{position:absolute;left:8px;bottom:8px;background:rgba(18,21,29,.8);color:#fff;font:600 11px/1 "DM Sans",system-ui,sans-serif;padding:6px 9px;border-radius:999px}' +
    '.om-bhero i{position:absolute;right:8px;bottom:8px;width:54px;height:54px;border-radius:8px;border:2px solid #fff;background:#ccc center/cover no-repeat;box-shadow:0 2px 8px rgba(0,0,0,.3)}' +
    '.om-pin.cs{background:#12151d;color:#fff;border:2px solid #C2410C}.om-pin.mm{background:#fff;color:#12151d;border:2px solid #12151d}' +
    '.om-pin.ex{background:#fff;color:#9a360c;border:2px solid #C2410C}.om-pin.ft{background:#C2410C;color:#fff;border:2px solid #fff;font-size:10.5px;padding:6px 9px;box-shadow:0 4px 14px rgba(194,65,12,.45)}' +
    '.om-pin.on{background:#C2410C;border-color:#fff;color:#fff}' +
    '.om-sc-ph{height:120px;border-radius:12px;background:#e8ebf1 center/cover no-repeat;margin:10px 0 4px}' +
    /* the featured card, compact inside the map panel */
    '.omf-c{display:grid;grid-template-columns:96px minmax(0,1fr);margin-top:14px}' +
    '.omf-c .omf-ph{height:auto;min-height:118px}.omf-c .omf-badge{left:6px;top:6px;font-size:8.5px;padding:4px 6px}.omf-c .omf-n,.omf-c .omf-up{display:none}' +
    '.omf-c .omf-b{padding:10px 12px 12px}.omf-c .omf-t{font-size:1rem;margin:2px 0}.omf-c .omf-s{font-size:.78rem}.omf-c .omf-p{font-size:.84rem;margin-top:4px}.omf-c .omf-p b{font-size:1.05rem}' +
    '.omf-c .omf-acts{margin-top:8px;gap:5px}.omf-c .omf-go,.omf-c .omf-btn{padding:6px 10px;font-size:11.5px}' +
    '.om-sc-blur{filter:blur(5px);user-select:none}.mact-card .om-sc-note{font-size:.8rem;color:var(--slate);margin-top:10px;line-height:1.5}' +
    '#omPanel .act-k{color:#9a360c}#omPanel .mact-prop{border-color:rgba(194,65,12,.28);background:rgba(194,65,12,.05)}' +
    /* the featured listing card */
    '.omf{margin-top:16px;border:1px solid rgba(194,65,12,.35);border-radius:14px;overflow:hidden;background:#fff;transition:box-shadow .3s}.omf.omf-hit{box-shadow:0 0 0 3px #C2410C}' +
    '.omf-ph{position:relative;height:150px;background:#e8ebf1 center/cover no-repeat}' +
    '.omf-badge{position:absolute;left:10px;top:10px;background:#C2410C;color:#fff;font:600 10px/1 "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;padding:6px 9px;border-radius:999px}' +
    '.omf-n{position:absolute;right:10px;bottom:10px;background:rgba(18,21,29,.75);color:#fff;font:500 11px/1 "JetBrains Mono",monospace;padding:5px 8px;border-radius:999px}' +
    '.omf-b{padding:14px 16px 16px}.omf-k{font:500 10px/1.4 "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;color:#9a360c}' +
    '.omf-t{font-family:"Playfair Display",serif;font-size:1.25rem;line-height:1.2;margin:4px 0 4px;color:var(--ink)}' +
    '.omf-s{font-size:.84rem;color:var(--slate);line-height:1.5}.omf-p{margin-top:8px;font-size:.95rem;color:var(--ink)}.omf-p b{font-family:"Playfair Display",serif;font-size:1.3rem}' +
    '.omf-lock{font-size:.82rem;color:var(--slate)}.omf-rent{font-size:.82rem;color:var(--slate)}' +
    '.omf-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}.omf-acts [hidden]{display:none!important}' +
    '.omf-go,.omf-btn{appearance:none;display:inline-block;text-decoration:none;font:600 12.5px/1.2 "DM Sans",system-ui,sans-serif;padding:9px 12px;border-radius:999px;cursor:pointer}' +
    '.omf-go{background:#C2410C;color:#fff;border:1px solid #C2410C}.omf-go:hover{background:#9a360c}' +
    '.omf-btn{background:#fff;color:var(--ink);border:1px solid var(--line)}.omf-btn:hover{border-color:#C2410C;color:#C2410C}' +
    '.omf-up{display:inline-block;margin-top:10px;font-size:.8rem;font-weight:600;color:#C2410C;text-decoration:none}' +
    '.om-feat-row{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px;margin:0 0 26px}.om-feat-row .omf{margin-top:0}' +
    /* the cards below the map */
    '.om-doors{grid-template-columns:repeat(auto-fit,minmax(210px,1fr))}' +
    '.om-cs-ph{height:96px;border-radius:10px;margin:0 0 14px;background:linear-gradient(135deg,rgba(236,231,219,.10),rgba(236,231,219,.03));display:flex;align-items:flex-end;padding:8px 10px;box-sizing:border-box}' +
    '.om-cs-ph span{font-family:"JetBrains Mono",monospace;font-size:.6rem;letter-spacing:.12em;text-transform:uppercase;color:var(--chrome-soft)}' +
    '.om-cs-ph.om-cs-b{height:130px;background-size:cover;background-position:center;position:relative}' +
    '.om-cs-ph.om-cs-b span{background:rgba(18,21,29,.78);color:#fff;padding:5px 8px;border-radius:999px;font-size:.62rem}' +
    '.om-card .om-tag{display:inline-block;margin-bottom:6px}' +
    '.om-open{appearance:none;border:1px solid #C2410C;background:#C2410C;color:#fff;font:600 .82rem "DM Sans",system-ui,sans-serif;padding:8px 13px;border-radius:999px;cursor:pointer;white-space:nowrap}' +
    '.om-open:hover{background:#9a360c;border-color:#9a360c}' +
    '.om-empty{grid-column:1/-1}.om-empty .om-sp{line-height:1.6;margin-top:8px}' +
    '.om-below{padding-top:64px!important}.om-more{margin:16px 0 0;text-align:center}.om-more a{color:#f28c63;font-weight:600;text-decoration:none}' +
    '@media(max-width:900px){.om-top{padding-top:48px!important}.om-top .mact-side{width:auto;max-height:none;overflow:visible;top:auto;right:auto}' +
    '.om-top #cbmap{height:calc(100vh - 210px);height:calc(100svh - 210px);min-height:420px;max-height:620px}.om-reopen{top:10px;right:10px}}' +
    /* phones: a tapped pin brings its home up over the map, Zillow's way (cm-offmarket-map.js) */
    '.om-peek{position:fixed;padding:0;left:10px;right:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));z-index:10020;max-width:520px;margin:0 auto;animation:omPkUp .22s cubic-bezier(.2,.8,.2,1)}' +
    '.om-peek[hidden]{display:none}@keyframes omPkUp{from{transform:translateY(26px);opacity:0}to{transform:none;opacity:1}}' +
    '.om-peek-x{position:absolute;top:-13px;right:-3px;z-index:3;width:32px;height:32px;border-radius:50%;border:2px solid #fff;background:#12151d;color:#fff;font-size:19px;line-height:28px;padding:0;box-shadow:0 4px 12px rgba(0,0,0,.3);cursor:pointer}' +
    '.om-peek-k{display:inline-block;margin:0 0 7px 2px;background:#12151d;color:#fff;font:600 11.5px/1 "DM Sans",system-ui,sans-serif;padding:7px 11px;border-radius:999px;box-shadow:0 4px 12px rgba(0,0,0,.25)}' +
    '.om-peek-row{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none;overscroll-behavior-x:contain;padding:2px 0 4px}' +
    '.om-peek-row::-webkit-scrollbar{display:none}' +
    '.om-pk{position:relative;flex:0 0 100%;scroll-snap-align:center;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 14px 40px rgba(10,13,18,.32);cursor:pointer;text-align:left;outline:none;-webkit-tap-highlight-color:transparent}' +
    '.om-peek-row.many .om-pk{flex-basis:calc(100% - 34px)}.om-pk:focus-visible{box-shadow:0 0 0 3px #C2410C,0 14px 40px rgba(10,13,18,.32)}' +
    '.om-pk-media{position:relative}.om-pk-ph{position:relative;height:150px;background:#dfe3ea center/cover no-repeat}' +
    '.om-pk-ph i{position:absolute;right:10px;bottom:10px;width:56px;height:56px;border-radius:9px;border:2px solid #fff;background:#ccc center/cover no-repeat;box-shadow:0 2px 8px rgba(0,0,0,.3)}' +
    '.om-pk .omp.omp-panel{height:150px;margin:0;border-radius:0}' +
    '.om-pk-tag{position:absolute;left:10px;top:10px;z-index:2;pointer-events:none;background:#12151d;color:#fff;font:500 10px/1 "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;padding:6px 9px;border-radius:999px}' +
    '.om-pk-tag.cs,.om-pk-tag.ft{background:#C2410C}.om-pk-tag.mmm{background:#fff;color:#12151d}' +
    '.om-pk-b{position:relative;padding:11px 46px 13px 14px}' +
    '.om-pk-bare .om-pk-b{padding-top:13px}.om-pk-bare .om-pk-tag{position:static;display:inline-block;margin:0 0 8px}' +
    '.om-pk-p{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;font-family:"Playfair Display",Georgia,serif;font-size:1.5rem;font-weight:600;line-height:1.15;color:#1a1f2e}' +
    '.om-pk-p small{font:500 10px/1.3 "JetBrains Mono",monospace;letter-spacing:.1em;text-transform:uppercase;color:#5d6575}' +
    '.om-pk-lock span{filter:blur(6px);user-select:none}' +
    '.om-pk-s{font-size:.92rem;color:#1a1f2e;margin-top:3px}.om-pk-s b{font-weight:700}.om-pk-s i{font-style:normal;color:#b6bbc5;margin:0 7px}' +
    '.om-pk-a{font-size:.92rem;color:#1a1f2e;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.om-pk-m{font-size:.78rem;color:#5d6575;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.om-pk-go{position:absolute;right:12px;top:50%;margin-top:-15px;width:30px;height:30px;border-radius:50%;background:#f1f3f6;color:#1a1f2e;font:600 21px/28px "DM Sans",system-ui,sans-serif;text-align:center}' +
    'body.om-peek-on .cmi-launch,body.om-peek-on .cmi-prompt,body.om-sheet-on .cmi-launch,body.om-sheet-on .cmi-prompt{display:none!important}' +
    'body.om-sheet-on{overflow:hidden}' +
    '.om-sheet{position:fixed;inset:0;padding:0;margin:0;z-index:10040}.om-sheet[hidden]{display:none}' +
    '.om-sheet-bg{position:absolute;inset:0;background:rgba(18,21,29,.5);opacity:0;transition:opacity .22s}.om-sheet.on .om-sheet-bg{opacity:1}' +
    '.om-sheet-card{position:absolute;left:0;right:0;bottom:0;max-height:92vh;max-height:92svh;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;background:#fff;color:var(--ink);' +
      'border-radius:20px 20px 0 0;padding:0 18px calc(20px + env(safe-area-inset-bottom,0px));transform:translateY(100%);transition:transform .26s cubic-bezier(.2,.8,.2,1);box-shadow:0 -10px 40px rgba(10,13,18,.3)}' +
    '.om-sheet.on .om-sheet-card{transform:none}' +
    '@media(min-width:600px){.om-sheet-card{left:50%;right:auto;width:560px;margin-left:-280px}}' +
    '.om-sheet-grab{position:sticky;top:0;z-index:4;display:flex;justify-content:center;padding:9px 0 12px;margin:0 -18px;background:#fff}' +
    '.om-sheet-grab i{width:42px;height:5px;border-radius:3px;background:#d4d8df}' +
    '.om-sheet-x{position:absolute;top:8px;right:12px;width:34px;height:34px;border-radius:50%;border:0;background:#f1f3f6;color:#1a1f2e;font-size:22px;line-height:34px;padding:0;cursor:pointer}' +
    '.om-sheet-body .act-k{color:#9a360c;padding-right:44px}.om-sheet-body .mact-h{font-size:1.4rem;line-height:1.2;margin-top:6px}.om-sheet-body .mact-lede{font-size:.9rem}' +
    '.om-sheet-body .mact-prop{border:1px solid rgba(194,65,12,.28);background:rgba(194,65,12,.05);border-radius:12px;padding:12px 14px;margin-top:12px}' +
    '.om-sheet-body .omp.omp-panel{height:230px;margin:12px -18px 8px;border-radius:0}.om-sheet-body .om-bhero{height:200px}' +
    '.om-sheet-body .omf{margin-top:4px;border:0}.om-sheet-body .omf-ph{height:230px;margin:0 -18px}.om-sheet-body .omf-b{padding:14px 0 0}' +
    '.om-sheet-back{display:block;margin-top:18px}' +
    /* PHONES (Tim, 17 Oct 2026: "Optimize UI for mobile"). The map runs edge to edge like an app; the panel under it
       loses its box-in-a-box; the counts become a 2 by 2; a locked card with a building photo becomes a compact row;
       the Ask bar steps aside while the map fills the screen. */
    '@media(max-width:720px){' +
      '.om-top .omap-frame{margin:0 -24px;border-radius:0;border-left:0;border-right:0;box-shadow:none}' +
      '.om-top .omt-tabs{-webkit-mask-image:linear-gradient(90deg,#000 82%,transparent);mask-image:linear-gradient(90deg,#000 82%,transparent);padding-right:28px}' +
      '.om-top .omt-sub{font-size:.9rem}' +
      '.om-top .mact-side{padding:0!important;background:transparent!important}' +
      '.om-top .mact-card{border:0!important;border-radius:0;padding:18px 24px 8px;box-shadow:none!important;background:#fff}' +
      '.om-top .om-x{display:none}' +
      '.om-top .map-note{padding:8px 24px 0!important;font-size:.72rem}' +
      '.om-top .omf-c{display:block}.om-top .omf-c .omf-ph{height:170px;min-height:0}.om-top .omf-c .omf-n{display:block}' +
      '.om-top .omf-c .omf-badge{left:10px;top:10px;font-size:10px;padding:6px 9px}.om-top .omf-c .omf-b{padding:12px 14px 14px}' +
      '.om-top .omf-c .omf-t{font-size:1.15rem}.om-top .omf-c .omf-s{font-size:.84rem}' +
      '.om-top .omf-c .omf-go,.om-top .omf-c .omf-btn{padding:9px 13px;font-size:12.5px}' +
      '.om-doors{grid-template-columns:1fr 1fr!important;gap:10px!important}.om-door{padding:14px 14px 12px!important}' +
      '.om-door-n{font-size:1.9rem!important}.om-door-l{font-size:.86rem;line-height:1.3}' +
      '.om-door-b{font-size:.74rem!important;line-height:1.45!important;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}' +
      '.om-grid{gap:10px!important}' +
      '.om-card{padding:14px 16px!important}.om-card .om-lock{margin-top:10px!important;padding-top:10px!important}.om-card .om-blur{font-size:1.25rem}' +
      '.om-card.om-cs .om-cs-ph:not(.om-cs-b){display:none}' +
      '.om-card.om-cs:has(.om-cs-b){display:grid;grid-template-columns:96px minmax(0,1fr);column-gap:14px;align-items:start}' +
      '.om-card.om-cs:has(.om-cs-b) .om-cs-ph{grid-row:1/span 3;height:100%;min-height:96px;margin:0;border-radius:10px;padding:6px}' +
      '.om-card.om-cs:has(.om-cs-b) .om-cs-ph span{font-size:.52rem;padding:4px 6px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.om-card.om-cs:has(.om-cs-b) .om-lock{grid-column:1/-1}' +
      '.om-card .om-ad{font-size:1.05rem}' +
      '.om-card .om-lock{flex-wrap:wrap;gap:10px}' +
    '}' +
    '@media(max-width:900px){body.om-map-view .cmi-launch,body.om-map-view .cmi-prompt{display:none!important}}' +
    /* list rows in the panel: a photo when there is one (members) */
    '.om-row.om-row-ph{display:flex;align-items:center;gap:12px;padding:8px 10px 8px 8px}' +
    '.om-row-th{flex:0 0 64px;width:64px;height:56px;border-radius:8px;background:#e8ebf1 center/cover no-repeat}' +
    '.om-row-tx{min-width:0;flex:1}.om-row-tx b,.om-row-tx span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '</style>\n';

  /* The VIP List's look (the City Markets' vl-/vx- styles, gold written out so no market accent swaps it). */
  const vipCss = '<style>' +
    '[data-om-mem][hidden],[data-om-anon][hidden]{display:none!important}' +
    '.vl-hero{position:relative;overflow:hidden;color:#ece7db;padding:118px 20px 72px;background:radial-gradient(700px 420px at 50% 0%,rgba(217,154,78,.22),transparent 65%),radial-gradient(900px 600px at 50% 120%,rgba(217,154,78,.10),transparent 60%),#0b0d12}' +
    '.vl-hero:before{content:"";position:absolute;inset:0;pointer-events:none;opacity:.5;background-image:repeating-linear-gradient(45deg,rgba(255,255,255,.012) 0 2px,transparent 2px 6px)}' +
    '.vl-in{max-width:1080px;margin:0 auto}.vl-inv{position:relative;max-width:820px;margin:0 auto}' +
    '.vl-frame{position:relative;text-align:center;padding:52px 40px 44px;border:1px solid rgba(217,154,78,.42);border-radius:4px;background:linear-gradient(180deg,rgba(255,255,255,.025),rgba(255,255,255,0));box-shadow:0 0 0 6px #0b0d12,0 0 0 7px rgba(217,154,78,.18),0 40px 120px rgba(0,0,0,.55)}' +
    '.vl-corner{position:absolute;width:18px;height:18px;border-color:#d99a4e;border-style:solid;opacity:.9}' +
    '.vl-corner.tl{top:10px;left:10px;border-width:1px 0 0 1px}.vl-corner.tr{top:10px;right:10px;border-width:1px 1px 0 0}.vl-corner.bl{bottom:10px;left:10px;border-width:0 0 1px 1px}.vl-corner.br{bottom:10px;right:10px;border-width:0 1px 1px 0}' +
    '.vl-crest{color:#d99a4e;display:flex;justify-content:center;margin-bottom:18px}' +
    '.vl-ey,.vx-ey{font-family:"JetBrains Mono",monospace;font-size:.62rem;letter-spacing:.32em;text-transform:uppercase;color:#d99a4e}' +
    '.vl-h1{font-family:"Playfair Display",serif;font-weight:500;font-size:clamp(2.4rem,6.6vw,4.3rem);line-height:1;margin:18px 0 0;color:#f3ede0;letter-spacing:-.01em}.vl-h1 em{color:#e8c58a}' +
    '.vl-h1k{display:block;font-style:italic;font-size:clamp(1.05rem,2.4vw,1.4rem);line-height:1.3;color:#c6cbd6;letter-spacing:0;margin:0 0 14px}' +
    '.vl-rule{display:flex;align-items:center;justify-content:center;gap:14px;margin:26px auto 24px;color:#d99a4e;font-size:.6rem}' +
    '.vl-rule span{display:block;width:72px;height:1px;background:linear-gradient(90deg,transparent,rgba(217,154,78,.7),transparent)}.vl-rule i{font-style:normal}' +
    '.vl-cn{font-family:"Playfair Display",serif;font-size:clamp(4.4rem,13vw,7.2rem);line-height:.95;color:#f3ede0;background:linear-gradient(180deg,#f6e7c8 0%,#d99a4e 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}' +
    '.vl-cl{font-family:"Playfair Display",serif;font-style:italic;font-size:clamp(1.3rem,3vw,1.7rem);color:#f3ede0;margin-top:6px}' +
    '.vl-cs{font-family:"JetBrains Mono",monospace;font-size:.6rem;letter-spacing:.14em;text-transform:uppercase;color:#93a3b8;margin-top:12px;line-height:1.7}' +
    '.vl-sealed .vl-cn{position:relative;display:inline-flex;align-items:center;justify-content:center;background:none;-webkit-text-fill-color:initial;min-width:2.2em}' +
    '.vl-cn-blur{color:#e8c58a;filter:blur(16px);opacity:.75;user-select:none}.vl-cn-lock{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#f6e7c8}' +
    '.vl-sub{color:#c6cbd6;font-size:1.02rem;line-height:1.65;max-width:54ch;margin:26px auto 0}' +
    '.vl-ctas{display:flex;flex-wrap:wrap;gap:12px;margin-top:30px;justify-content:center;align-items:center}' +
    '.vl-btn{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:13px 28px;border-radius:999px;font:600 .95rem "DM Sans",system-ui,sans-serif;text-decoration:none;letter-spacing:.01em;cursor:pointer;border:0;background:none}' +
    '.vl-btn.gold{background:linear-gradient(180deg,#e2a85c,#b06f24);color:#fff;box-shadow:0 8px 24px rgba(176,111,36,.35),inset 0 1px 0 rgba(255,255,255,.25)}.vl-btn.gold:hover{filter:brightness(1.06)}' +
    '.vl-btn.line{border:1px solid rgba(217,154,78,.45);color:#f3ede0}.vl-btn.line:hover{border-color:#d99a4e}' +
    '.vl-not{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 22px;margin-top:26px;font-family:"JetBrains Mono",monospace;font-size:.58rem;letter-spacing:.16em;text-transform:uppercase;color:#93a3b8}' +
    '.vl-not span:before{content:"\\25C6";color:#d99a4e;margin-right:8px;font-size:.5rem;vertical-align:1px}' +
    '.vl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:16px;margin-top:28px}' +
    '.vl-card{display:block;text-decoration:none;color:#f3ede0;background:#12151d;border:1px solid rgba(217,154,78,.28);border-radius:6px;overflow:hidden;transition:transform .2s,box-shadow .2s,border-color .2s}' +
    '.vl-card:hover{transform:translateY(-3px);border-color:rgba(217,154,78,.7);box-shadow:0 18px 40px rgba(0,0,0,.45)}' +
    '.vl-ph{position:relative;aspect-ratio:16/10;background:linear-gradient(135deg,#2c3140,#1b1f29 55%,#3a3222);overflow:hidden}' +
    '.vl-ph:after{content:"";position:absolute;inset:0;background:repeating-linear-gradient(115deg,rgba(255,255,255,.04) 0 14px,transparent 14px 28px);filter:blur(1px)}.vl-ph.own{background:linear-gradient(135deg,#3a3222,#22262f)}' +
    '.vl-badge{position:absolute;left:12px;top:12px;z-index:1;background:rgba(12,15,21,.72);color:#d99a4e;font-family:"JetBrains Mono",monospace;font-size:.58rem;letter-spacing:.14em;text-transform:uppercase;padding:6px 10px;border-radius:999px}' +
    '.vl-lock{position:absolute;inset:0;z-index:1;display:flex;align-items:center;justify-content:center;color:rgba(236,231,219,.75)}' +
    '.vl-lock i{display:flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:50%;background:rgba(11,13,18,.55);border:1px solid rgba(217,154,78,.35)}' +
    '.vl-ph.img{background-size:cover;background-position:center}.vl-ph.img:after{background:linear-gradient(180deg,rgba(11,13,18,.05) 40%,rgba(11,13,18,.5));filter:none}' +
    '.vl-ph.img .vl-lock{color:#f6e7c8}' +
    '.vl-body{padding:16px 18px 18px}.vl-type{font-family:"Playfair Display",serif;font-size:1.15rem;color:#f3ede0}.vl-facts{font-size:.88rem;color:#c6cbd6;margin-top:4px}' +
    '.vl-row{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:14px;padding-top:12px;border-top:1px solid rgba(217,154,78,.18)}' +
    '.vl-blur{font-size:.88rem;color:#c6cbd6;white-space:nowrap;overflow:hidden;min-width:0;filter:blur(5px);user-select:none}.vl-since{font-size:.72rem;color:#8b94a7;white-space:nowrap}' +
    '.vl-more{margin:16px 0 0;color:#c6cbd6}.vl-more:empty{display:none}.vl-more a{color:#e8c58a;font-weight:600;text-decoration:none}' +
    '.vl-veil{margin-top:30px;text-align:center;padding:48px 24px;border:1px solid rgba(217,154,78,.3);border-radius:6px;background:radial-gradient(500px 220px at 50% 0%,rgba(217,154,78,.12),transparent 70%),#12151d}' +
    '.vl-veil-lock{color:#d99a4e;display:flex;justify-content:center}.vl-veil-h{font-family:"Playfair Display",serif;font-style:italic;font-size:1.6rem;color:#f3ede0;margin-top:12px}' +
    '.vl-veil p{color:#c6cbd6;max-width:54ch;margin:12px auto 22px;line-height:1.65}' +
    '.vx{background:#0b0d12;color:#f3ede0;padding:84px 20px;position:relative}.vx + .vx{border-top:1px solid rgba(217,154,78,.12)}' +
    '.vx-list{background:linear-gradient(180deg,#0b0d12,#0f1218)}.vx-own{background:radial-gradient(800px 500px at 85% 30%,rgba(217,154,78,.12),transparent 60%),#0f1218}' +
    '.vx-close{background:radial-gradient(700px 400px at 50% 100%,rgba(217,154,78,.14),transparent 65%),#0b0d12;padding-bottom:64px}' +
    '.vx-h2{font-family:"Playfair Display",serif;font-weight:500;font-size:clamp(1.9rem,4.6vw,3rem);line-height:1.1;margin:14px 0 0;color:#f3ede0}.vx-h2 em{color:#e8c58a}' +
    '.vx-lede{color:#c6cbd6;max-width:60ch;margin-top:16px;line-height:1.7;font-size:1rem}.vx-c{text-align:center;margin-left:auto;margin-right:auto}' +
    '.vx .vl-ctas{justify-content:flex-start}.vx-close .vl-ctas{justify-content:center}' +
    '.vx-subk{margin:46px 0 14px;font-family:"JetBrains Mono",monospace;font-size:.6rem;letter-spacing:.24em;text-transform:uppercase;color:#d99a4e}' +
    '.vx-list .om-feat-row{margin:0}' +
    '.vx-own-in{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,.9fr);gap:56px;align-items:center}' +
    '.vx-tl{list-style:none;padding:0;margin:34px 0 8px;position:relative}' +
    '.vx-tl:before{content:"";position:absolute;left:21px;top:8px;bottom:8px;width:1px;background:linear-gradient(180deg,rgba(217,154,78,.7),rgba(217,154,78,.1))}' +
    '.vx-tl li{display:grid;grid-template-columns:44px 1fr;gap:18px;padding:0 0 26px;position:relative}' +
    '.vx-tl-n{width:43px;height:43px;border-radius:50%;border:1px solid rgba(217,154,78,.6);background:#0f1218;display:flex;align-items:center;justify-content:center;font-family:"Playfair Display",serif;font-style:italic;color:#d99a4e;font-size:.95rem;position:relative;z-index:1}' +
    '.vx-tl-when{font-family:"JetBrains Mono",monospace;font-size:.56rem;letter-spacing:.2em;text-transform:uppercase;color:#8b94a7;padding-top:4px}' +
    '.vx-tl h3{font-family:"Playfair Display",serif;font-weight:500;font-size:1.25rem;margin:6px 0 6px;color:#f3ede0}.vx-tl p{color:#c6cbd6;font-size:.93rem;line-height:1.6;max-width:56ch;margin:0}' +
    '.vx-free{align-self:center;font-size:.8rem;color:#8b94a7}.vx-mini{padding:44px 30px 34px}' +
    '.vx-mini-p{font-family:"Playfair Display",serif;font-size:clamp(2.2rem,5vw,3rem);margin-top:16px;letter-spacing:.02em}' +
    '.vx-blurred{display:inline-block;color:#e8c58a;filter:blur(7px);opacity:.9;user-select:none}.vx-mini-f{font-size:.95rem;color:#c6cbd6}' +
    '.vx-mini-tags{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:18px}.vx-mini-tags span{border:1px solid rgba(217,154,78,.4);color:#f3ede0;border-radius:999px;padding:6px 12px;font-size:.74rem}' +
    '.vx-mini-note{margin-top:22px;font-family:"JetBrains Mono",monospace;font-size:.55rem;letter-spacing:.18em;text-transform:uppercase;color:#6f7686}' +
    '.vx-tiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;margin-top:34px;background:rgba(217,154,78,.22);border:1px solid rgba(217,154,78,.22);border-radius:6px;overflow:hidden}' +
    '.vx-tile{background:#0f1218;padding:28px 26px}.vx-tile-k{font-family:"Playfair Display",serif;font-weight:500;font-size:1.3rem;color:#f3ede0;margin:0}.vx-tile p{color:#c6cbd6;font-size:.92rem;line-height:1.6;margin:10px 0 0}' +
    '.vx-close-frame{padding:52px 34px 44px}.vl-fine{font-size:.78rem;line-height:1.55;max-width:80ch}.vx-fine{color:#6f7686;margin:34px auto 0;text-align:center}' +
    /* 20 Nov 2026: the agent card under the List sits on the List's night background, no seam (the card brings its own
       light styles, so these use a doubled class to win) */
    '.vx-close{background:radial-gradient(700px 380px at 50% 62%,rgba(217,154,78,.13),transparent 68%),#0b0d12;padding-bottom:36px}' +
    'section.mt-sf.mt-sf{background:#0b0d12;padding:4px 0 72px}' +
    '.mt-sf.mt-sf .mt-card{background:linear-gradient(180deg,rgba(255,255,255,.025),rgba(255,255,255,0)),#0f1218;border-color:rgba(217,154,78,.24)}' +
    '.mt-sf.mt-sf .mt-eb{color:#e6b26f}.mt-sf.mt-sf p{color:#c6cbd6}.mt-sf.mt-sf .mt-img{border-color:rgba(217,154,78,.45);box-shadow:none}' +
    '.mt-sf.mt-sf .mt-cta{border-color:rgba(217,154,78,.6);color:#e6b26f}.mt-sf.mt-sf .mt-cta:hover{background:#d99a4e;border-color:#d99a4e;color:#0b0d12}' +
    '.omt-lock{display:inline-flex;vertical-align:-1px;margin-left:2px;color:#b06f24}.omt-tab.on .omt-lock{color:#e8c58a}' +
    /* the FAQ and the buildings, on light */
    '.vf{padding:72px 0;background:#f5f3ee;color:#1a1f2e}.vf-head h2,.vf-dir h2{font-family:"Playfair Display",serif;font-weight:500;font-size:clamp(1.8rem,3.8vw,2.6rem);line-height:1.12;margin:10px 0 0;color:#1a1f2e}' +
    '.vf-head h2 em,.vf-dir h2 em{color:#9a5b1c}' +
    '.vf-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px 34px;margin-top:30px}' +
    '.vf-q{border-top:1px solid rgba(26,31,46,.14);padding-top:16px}.vf-q h3{font-family:"Playfair Display",serif;font-weight:600;font-size:1.15rem;line-height:1.3;margin:0;color:#1a1f2e}' +
    '.vf-q p{margin:8px 0 0;color:#4a5263;font-size:.95rem;line-height:1.65}.vf-q a{color:#9a5b1c;font-weight:600;text-decoration:none}.vf-q a:hover{text-decoration:underline}' +
    '.vf-dir{margin-top:60px}.vf-sub{color:#4a5263;margin:10px 0 0;max-width:62ch;line-height:1.6}' +
    '.vf-hoods{columns:3 240px;column-gap:24px;margin-top:24px}' +
    '.vf-hood{break-inside:avoid;border-bottom:1px solid rgba(26,31,46,.1);padding:10px 0}' +
    '.vf-hood summary{cursor:pointer;font-weight:600;color:#1a1f2e;list-style:none;display:flex;justify-content:space-between;gap:10px}.vf-hood summary::-webkit-details-marker{display:none}' +
    '.vf-hood summary:after{content:"+";color:#9a5b1c;font-weight:500}.vf-hood[open] summary:after{content:"\\2212"}.vf-hood summary span{margin-left:auto;font:500 .78rem "JetBrains Mono",monospace;color:#6b7280}' +
    '.vf-hood ul{list-style:none;margin:10px 0 4px;padding:0}.vf-hood li{margin:0 0 6px;font-size:.9rem;line-height:1.35}.vf-hood li a{color:#1a1f2e;text-decoration:none}.vf-hood li a:hover{color:#9a5b1c;text-decoration:underline}' +
    '.vf-hood li span{color:#6b7280;font-size:.78rem}.vf-hl{display:inline-block;margin:4px 0 6px;font-size:.84rem;font-weight:600;color:#9a5b1c;text-decoration:none}' +
    '@media(max-width:900px){.vx-own-in{grid-template-columns:1fr;gap:36px}.vf-grid{grid-template-columns:1fr}}' +
    '@media(max-width:820px){.vx-tiles{grid-template-columns:1fr}}' +
    '@media(max-width:600px){.vl-frame{padding:40px 18px 34px}.vl-hero{padding:92px 12px 52px}.vl-btn{width:100%}.vl-ey,.vx-ey{letter-spacing:.2em;font-size:.56rem}.vl-sub{font-size:.97rem}' +
      '.vl-rule span{width:52px}.vx-mini{padding:36px 18px 28px}.vx-tl li{grid-template-columns:40px 1fr;gap:14px}.vx-tl-n{width:39px;height:39px}.vx-tl:before{left:19px}.vx-free{width:100%;text-align:center}' +
      '.vx{padding:60px 16px}.vf{padding:56px 0}}' +
    '</style>\n';

  /* ---- the featured listing card (premium distribution + a signed listing agreement, from the city platform) ---- */
  const featCard = (f, compact) => {
    const b = f.building || {};
    const hood = (bySlug[b.slug] && bySlug[b.slug].h) || '';
    /* A PREVIEW IN PUBLIC (Tim, 16 Nov 2026: "The only way a non-account holder should be able to see this listing is if it
       was shared to them via email: public site should show a preview, but no price & terms, price and terms require an
       account to see"). The card carries the building's street address (no unit), the size and the photos. The unit, the
       asking price, the HOA, the rent and the lease terms are not in the page: a member's price and rent are filled in by
       cm-offmarket.js, and the full listing (its address names the unit) is reached from the member's own list. */
    const street = String(f.street || f.address || '').split(',')[0].replace(/\s*#\s*\S+\s*$/, '').trim();
    const spec = omSpec({ bd: f.beds, ba: f.baths, sf: f.sqft });
    const item = { type: 'ex', ref: 'ex:' + f.token, key: f.token, title: street || b.name || 'An Exchange listing', building: b.slug || null, bname: b.name || null };
    /* The building's hero photo shows at once; the listing's own cover (private bucket, signed in the page) replaces it. */
    const bImg = bySlug[b.slug] && bySlug[b.slug].img;
    const fp = Array.isArray(f.photos) ? f.photos.filter(Boolean) : [];
    const total = Math.max(Number(f.photo_count) || 0, fp.length);
    const strip = !compact && fp.length >= 2;
    /* One photo or none: the photo-day note (same words as the member cards in cm-offmarket.js). */
    const photoDay = !compact && total <= 1
      ? '<div class="omp-note"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l1.6-2.2A1.5 1.5 0 0 1 9.8 5h4.4a1.5 1.5 0 0 1 1.2.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.4"/></svg><div>' +
        '<b>Photos coming soon</b><p>Off-market homes often haven&rsquo;t had their photo day yet. See this one before then.</p>' +
        '<button type="button" data-om-act="tour" data-cta="offmarket:photo-day-tour">Schedule a tour &rarr;</button></div></div>'
      : '';
    return '<div class="omf' + (compact ? ' omf-c' : '') + '" data-om-feat="' + cityEsc(f.token) + '" data-om-item="' + cityEsc(JSON.stringify(item)) + '">' +
      (strip
        /* Tim, 17 Oct 2026: a listing's photos on the card, in a sideways strip (cm-offmarket.js styles and drives it;
           the page signs each photo). The first six come from exchange_featured_public; the rest are on the listing. */
        ? '<div class="omf-ph omp" data-omp-total="' + total + '"><div class="omp-s" tabindex="0" role="group" aria-label="' + total + ' photos of this home. Scroll sideways for more.">' +
          fp.map((p, i) => '<img data-om-sign="' + cityEsc(p) + '" alt="Photo ' + (i + 1) + ' of ' + total + '" loading="' + (i < 2 ? 'eager' : 'lazy') + '" decoding="async">').join('') +
          (total > fp.length ? '<a class="omp-more" href="#the-list" data-om-signup="" data-cta="offmarket:featured-all-photos">All ' + num(total) + ' photos for members &rarr;</a>' : '') +
          '</div><span class="omf-badge">Featured</span><span class="omp-n">1 / ' + total + '</span>' +
          '<button type="button" class="omp-p" data-omp-dir="-1" aria-label="Previous photo" disabled>&lsaquo;</button><button type="button" class="omp-p nx" data-omp-dir="1" aria-label="Next photo">&rsaquo;</button></div>'
        : '<div class="omf-ph"' + (bImg ? ' style="background-image:url(\'' + cityEsc(bImg).replace(/'/g, '%27') + '\')"' : '') +
      (f.photos && f.photos[0] ? ' data-om-cover="' + cityEsc(f.photos[0]) + '"' : '') + '><span class="omf-badge">Featured</span>' +
      (f.photo_count > 1 ? '<span class="omf-n">' + num(f.photo_count) + ' photos</span>' : '') + '</div>') +
      '<div class="omf-b"><div class="omf-k">' + (compact ? 'Featured &middot; Exchange' : 'The Exchange' + (hood ? ' &middot; ' + cityEsc(hood) : '')) + '</div>' +
      '<div class="omf-t">' + cityEsc(street || b.name || 'An Exchange listing') + '</div>' +
      '<div class="omf-s">' + cityEsc([spec, b.name && street && b.name !== street ? b.name : ''].filter(Boolean).join(' · ')) + '</div>' +
      '<div class="omf-p">Asking <span data-om-fprice="' + cityEsc(f.token) + '"><span class="omf-lock">&middot; unit, price &amp; terms for members</span></span></div>' +
      photoDay +
      '<div class="omf-acts">' +
      '<button type="button" class="omf-go" data-om-anon data-om-signup="" data-cta="offmarket:featured-signup">' + 'Create account to view &rarr;</button>' +
      '<button type="button" class="omf-go" data-om-mem hidden data-om-act="tour" data-cta="offmarket:featured-tour">' + (compact ? 'Tour' : 'Schedule a tour') + '</button>' +
      '<button type="button" class="omf-btn" data-om-mem hidden data-om-act="disclosures" data-cta="offmarket:featured-disclosures">Disclosures</button>' +
      '<a class="omf-btn" data-om-mem hidden href="/account/off-market/#investor-exchange" data-cta="offmarket:featured-listing">' + (compact ? 'Listing' : 'Full listing') + ' &rarr;</a>' +
      '</div>' +
      (b.slug ? '<a class="omf-up" href="/building/' + cityEsc(b.slug) + '#dossier" data-cta="offmarket:featured-any-unit">Every unit in ' + cityEsc(b.name || 'the building') + ', and an offer on any &rarr;</a>' : '') +
      '</div></div>';
  };
  const featHtml = feat.map((f) => featCard(f, false)).join('');
  const featMini = feat.map((f) => featCard(f, true)).join('');

  /* ---- the map: every building, and for a member the List's homes ---- */
  const tab = (k, label, n, on) => '<button type="button" role="tab" class="omt-tab' + (on ? ' on' : '') + '" aria-selected="' + (on ? 'true' : 'false') + '" data-om-layer="' + k + '">' +
    '<i class="' + k + '"></i>' + label + ' <b>' + num(n) + '</b></button>';
  const lockSvg = (w) => '<svg viewBox="0 0 24 24" width="' + w + '" height="' + w + '" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
  const top = '<section class="map-section omap om-top" id="map"' + omCfgAttrs(payload.om) + '>\n  <div class="wrap">\n' +
    '    <div class="omt-head"><div><span class="eyebrow">Every building &middot; listed or not</span>\n' +
    '      <h2 class="omt-h1">Make an offer on <em>any San Francisco condo.</em></h2></div>\n' +
    '      <p class="omt-sub">Open any of ' + num(T.buildings) + ' buildings for its record: every unit, its recorded sales, and an offer on any of them. Members also see ' + listName + ' on this map.</p></div>\n' +
    '    <div class="omt-tabs" role="tablist" aria-label="Map layers">' +
    tab('cs', 'The List <span class="omt-lock" data-om-anon>' + lockSvg(12) + '</span>', csN, false) + tab('ex', 'The Exchange', exN, false) + tab('mm', 'Owners&rsquo; numbers', mmm, false) + tab('b', 'Every building', T.buildings, true) +
    '</div>\n' +
    '    <div class="omap-frame"><div class="mact-grid">\n' +
    '      <div class="mact-map"><div id="cbmap" role="region" aria-label="Map of San Francisco condo buildings"></div>\n' +
    '        <p class="map-note">A building pin opens its record. Members see the homes on ' + listName + ' here too &mdash; see <a href="/methodology/">methodology</a>.</p>' +
    '<button type="button" class="om-reopen" data-om-open hidden aria-controls="omPanel">Show the list</button></div>\n' +
    '      <aside class="mact-side"><div class="mact-card" id="omPanel">\n' +
    '        <button type="button" class="om-x" data-om-close aria-label="Close this panel and see the whole map" title="See the whole map">&times;</button>\n' +
    /* the List: locked until the email; a member's homes are drawn by cm-offmarket-map.js */
    '        <div class="om-pane" data-pane="cs" hidden>' +
    '<div data-om-anon><div class="act-k">' + listName + ' &middot; members only</div>' +
    '<h3 class="mact-h">' + (csN ? num(csN) + ' Exclusive ' + (csN === 1 ? 'Deal' : 'Deals') : 'Exclusive Deals') + '</h3>' +
    '<p class="mact-lede">Members see every home on the List on this map, with the address, the price and the photos. An email opens it.</p>' +
    '<button class="btn btn-gold" data-om-signup="" data-cta="offmarket:pane-list" style="margin-top:12px;width:100%">Request your membership &rarr;</button></div>' +
    '<div data-om-mem hidden><div class="act-k">' + listName + ' &middot; ' + num(csN) + '</div><h3 class="mact-h">Every home on the List</h3>' +
    '<p class="mact-lede">Click a pin or a home below for the address, the price, the photos and your requests.</p></div>' +
    '<div id="omCsList"></div>' +
    featMini + '</div>\n' +
    /* the exchange */
    '        <div class="om-pane" data-pane="ex" hidden><div class="act-k">The Exchange &middot; ' + num(exN) + '</div>' +
    '<h3 class="mact-h">Offered privately, to investors</h3><p class="mact-lede">Investor-owned condos for sale without a public listing, often with the tenant in place.</p>' +
    featMini +
    (exN > feat.length ? '<a class="mp-rec" href="/account/off-market/#investor-exchange" data-cta="offmarket:pane-ex-more">' + num(exN - feat.length) + ' more on The Exchange, for members &rarr;</a>' : '') +
    '</div>\n' +
    /* owners' numbers */
    '        <div class="om-pane" data-pane="mm" hidden><div class="act-k">Owners&rsquo; private numbers &middot; ' + num(mmm) + '</div>' +
    '<h3 class="mact-h">' + (mmm === 1 ? 'One owner has named a number' : num(mmm) + ' owners have named a number') + '</h3>' +
    '<p class="mact-lede">The price that would make them move, with no listing. An offer at or near it goes to the owner through Tim.</p>' +
    '<button class="btn btn-gold" data-om-anon data-om-signup="" data-cta="offmarket:pane-mm" style="margin-top:12px;width:100%">Create account to view &rarr;</button>' +
    '<div id="omMmList"></div></div>\n' +
    /* every building */
    '        <div class="om-pane" data-pane="b" hidden><div class="act-k">Every building &middot; ' + num(T.buildings) + '</div>' +
    '<h3 class="mact-h">Write an offer on any unit</h3>' +
    '<p class="mact-lede">Click a building to open its dossier: every unit, its recorded sales, and an offer on any of them, listed or not.</p>' +
    '<div class="om-find"><input id="omFind" type="text" placeholder="Building name or address" autocomplete="off" list="omFindList" aria-label="Find a building">' +
    '<button type="button" id="omFindGo">Open</button></div>' +
    '<datalist id="omFindList">' + (payload.buildings || []).map((b) => '<option value="' + cityEsc(b.n) + '">').join('') + '</datalist>' +
    '<p class="mact-lede" id="omFindMiss" hidden>Not one of the buildings on file yet. <a href="/san-francisco-condos">Browse every building &rarr;</a></p></div>\n' +
    /* one property */
    '        <div class="om-pane" data-pane="item" hidden><div id="omSide"></div><button class="mact-back" data-om-back>&larr; Back</button></div>\n' +
    '      </div></aside>\n' +
    '    </div></div>\n  </div>\n</section>\n';

  /* ---- the VIP List, as on the City Markets ---- */
  /* Membership is the account app's List, as on the City Markets (Tim, 20 Nov 2026: "make the VIP page on the condo
     market mirror the structure and function of the VIP list on the city market"): every join, sign-in and card goes to
     app.<domain>/list, which carries the same homes (synced to the city platform by sync-sf-list, same tokens), the
     requests and the alerts. */
  const omDomain = (payload.om && payload.om.domain) || 'sanfranciscocondomarket.com';
  const appUrl = 'https://app.' + omDomain;
  const join = (next) => appUrl + '/signin?mode=signup&next=' + encodeURIComponent(next);
  const signin = (next) => appUrl + '/signin?next=' + encodeURIComponent(next);
  const corners ='<span class="vl-corner tl"></span><span class="vl-corner tr"></span><span class="vl-corner bl"></span><span class="vl-corner br"></span>';
  const rule = '<div class="vl-rule" aria-hidden="true"><span></span><i>&#9670;</i><span></span></div>';
  const ownWord = (n) => n === 1 ? 'owner&rsquo;s private price' : 'owners&rsquo; private prices';
  const extras = [newN ? num(newN) + ' added this week' : '', 'members only', mmm ? 'plus ' + num(mmm) + ' ' + ownWord(mmm) : '',
    exN ? num(exN) + ' on The Exchange' : ''].filter(Boolean).join(' &middot; ');
  const hero = '<section class="vl-hero" id="the-list" data-vip-name="' + cityEsc(listName) + '" data-sec="vip_hero"><div class="vl-inv"><div class="vl-frame">' + corners +
    '<div class="vl-crest" aria-hidden="true"><svg viewBox="0 0 64 64" width="54" height="54" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="32" cy="32" r="30"/>' +
    '<circle cx="32" cy="32" r="25.5" stroke-dasharray="1.5 3"/><text x="32" y="39" text-anchor="middle" font-family="Playfair Display,Georgia,serif" font-size="19" font-style="italic" fill="currentColor" stroke="none">' +
    cityEsc(crest) + '</text></svg></div>' +
    '<div class="vl-ey">Private membership &middot; San Francisco condos</div>' +
    '<h1 class="vl-h1"><span class="vl-h1k">Off-market condos in San Francisco</span>The San Francisco <em>List.</em></h1>' + rule +
    (csN
      ? '<div class="vl-count"><div class="vl-cn">' + num(csN) + '</div><div class="vl-cl">Exclusive ' + (csN === 1 ? 'Deal' : 'Deals') + '</div><div class="vl-cs">' + extras + '</div></div>'
      : '<div class="vl-count vl-sealed"><div class="vl-cn"><span class="vl-cn-blur" aria-hidden="true">00</span><span class="vl-cn-lock">' + lockSvg(26) + '</span></div>' +
        '<div class="vl-cl">Exclusive Deals</div><div class="vl-cs">The count is revealed to members</div></div>') +
    '<p class="vl-sub" data-om-anon>A private list of off-market condos in San Francisco: Exclusive Deals shown only to members, investor-owned units on The Exchange, and the prices owners would quietly accept. Your email opens it.</p>' +
    '<p class="vl-sub" data-om-mem hidden>Welcome to the List. Every home on it is open below, with the address, the price and the photos.</p>' +
    '<div class="vl-ctas">' +
    '<a class="vl-btn gold" href="' + join('/list') + '" data-om-anon data-cta="vip:join">Request your membership</a>' +
    '<a class="vl-btn line" href="' + signin('/list') + '" data-om-anon data-cta="vip:signin">Members, sign in</a>' +
    '<a class="vl-btn gold" href="' + appUrl + '/list" data-om-mem hidden data-cta="vip:open_list">Open the List</a>' +
    '<a class="vl-btn line" href="' + appUrl + '/list#alerts" data-om-mem hidden data-cta="vip:prefs">Your searches &amp; alerts</a></div>' +
    '<div class="vl-not"><span>Complimentary</span><span>Private</span><span>No public address, price or photos</span></div>' +
    '</div></div></section>\n';

  /* Inside the List: one locked card per home and per owner's price (real counts, nothing from the listing). A member's own
     cards replace them (cm-offmarket.js mountAll on [data-om-grid]); a card's handle brings them to that home once in. */
  /* Tim, 16 Nov 2026: "Include the building address and cover image, but not the individual unit number, specifics".
     The building's cover photo, its name and street address (cs_bldg: the listing's address without the unit) and the
     neighbourhood; the unit, price, size and the home's own photos stay for members. A home with no unit outside a
     catalogued building shows only its street, since its address would be the home itself. */
  const csAd = payload.cs_bldg || {};
  const dealCard = (c) => {
    const ad = csAd[c.t] || '', named = c.bn && !/^\d/.test(c.bn);
    const t1 = named ? c.bn : (ad || c.bn || (c.st ? 'A home on ' + c.st : 'San Francisco'));
    const t2 = [named ? ad : '', c.h || ''].filter(Boolean).join(' · ') || 'San Francisco';
    return '<a class="vl-card" href="' + cityEsc(join('/list?t=' + c.t)) + '" data-cta="vip:card_deal">' +
      '<div class="vl-ph' + (c.img ? ' img' : '') + '"' + (c.img ? ' style="background-image:url(\'' + cityEsc(c.img).replace(/'/g, '%27') + '\')"' : '') + '>' +
      '<span class="vl-badge">Exclusive deal</span><span class="vl-lock"><i>' + lockSvg(18) + '</i></span></div>' +
      '<div class="vl-body"><div class="vl-type">' + cityEsc(t1) + '</div><div class="vl-facts">' + cityEsc(t2) + '</div>' +
      '<div class="vl-row"><span class="vl-blur" aria-label="Members only">Unit #000 &middot; $0,000,000</span><span class="vl-since">Unit &amp; price for members</span></div></div></a>';
  };
  const ownerCard = '<a class="vl-card" href="' + cityEsc(join('/list?side=owners')) + '" data-cta="vip:card_owner">' +
    '<div class="vl-ph own"><span class="vl-badge">Owner&rsquo;s private price</span><span class="vl-lock">' + lockSvg(18) + '</span></div>' +
    '<div class="vl-body"><div class="vl-type">San Francisco</div><div class="vl-facts">Building, unit and price for members</div>' +
    '<div class="vl-row"><span class="vl-blur" aria-label="Members only">$0,000,000</span><span class="vl-since">Not listed</span></div></div></a>';
  const SHOWN = 12;
  const locked = cs.slice(0, SHOWN).map(dealCard).join('') + Array.from({ length: Math.min(mmm, 6) }, () => ownerCard).join('');
  const veil = '<div class="vl-veil"><div class="vl-veil-lock">' + lockSvg(22) + '</div><div class="vl-veil-h">For members&rsquo; eyes only.</div>' +
    '<p>What is on ' + listName + ', and what arrives next, is shown inside your membership. An email opens it.</p>' +
    '<a class="vl-btn gold" href="' + join('/list') + '" data-cta="vip:veil_join">Request your membership</a></div>';
  /* the page's settings (domain, the city platform's URL and key for Exchange covers) ride on the List section now that
     the map section is gone (Tim, 20 Nov 2026: everything it did is in the account app) */
  const list = '<section class="vx vx-list" id="list"' + omCfgAttrs(payload.om) + '><div class="vl-in">\n' +
    '  <div class="vx-ey">Inside the List &middot; today</div>\n  <h2 class="vx-h2">What members <em>are seeing.</em></h2>\n' +
    '  <p class="vx-lede" data-om-anon>' + (locked ? 'Each card is a home on ' + listName + ' right now. The address, the price, the photos and the details open inside your membership.'
      : 'The List is never shown in public. Members see every home on it, with the address, the price and the photos.') + '</p>\n' +
    '  <p class="vx-lede" data-om-mem hidden>The newest homes on ' + listName + ', open to you. Ask for a showing, the disclosures or a Comp Report from any card.</p>\n' +
    (locked ? '  <div class="vl-grid" id="omGrid" data-om-grid>' + locked + '</div>\n' : '  <div data-om-grid>' + veil + '</div>\n') +
    '  <p class="vl-more om-more">' + (csN > SHOWN ? 'And ' + num(csN - SHOWN) + ' more inside.' : '') + '</p>\n' +
    (locked ? '  <div class="vl-ctas" data-om-anon><a class="vl-btn gold" href="' + join('/list') + '" data-cta="vip:list_join">Request your membership</a></div>\n' : '') +
    (featHtml ? '  <div class="vx-subk">Featured on The Exchange &middot; open to everyone</div>\n  <div class="om-feat-row">' + featHtml + '</div>\n' : '') +
    '</div></section>\n';

  const buyers = '<section class="vx vx-buy"><div class="vl-in">\n  <div class="vx-ey">For buyers</div>\n  <h2 class="vx-h2">First look. <em>First offer.</em></h2>\n' +
    '  <div class="vx-tiles">' +
    '<div class="vx-tile"><h3 class="vx-tile-k">Exclusive Deals</h3><p>San Francisco condos shown only to members, with the address, the price, the photos and the details.</p></div>' +
    '<div class="vx-tile"><h3 class="vx-tile-k">The Exchange</h3><p>Investor-owned condos offered privately, often with the tenant in place.</p></div>' +
    '<div class="vx-tile"><h3 class="vx-tile-k">Owners&rsquo; private prices</h3><p>Numbers owners have named on homes that are not for sale at all. Make an offer on any of them.</p></div>' +
    '<div class="vx-tile"><h3 class="vx-tile-k">Your own search</h3><p>Bedrooms, neighborhoods, price and the buildings you want. An email when a home that fits joins the List, and Tim on call for a showing, the disclosures or a Comp Report.</p></div>' +
    '</div>\n  <div class="vl-ctas" data-om-anon><a class="vl-btn gold" href="' + join('/list') + '" data-cta="vip:door_buyer">Join as a buyer</a></div>\n</div></section>\n';

  const owners = '<section class="vx vx-own" id="owners"><div class="vl-in vx-own-in">\n  <div class="vx-own-copy">\n' +
    '    <div class="vx-ey">For owners &middot; a year or two out</div>\n    <h2 class="vx-h2">Sell on your terms, <em>before you ever list.</em></h2>\n' +
    '    <p class="vx-lede">Most owners list the month they decide to move and take what that month&rsquo;s market offers. On ' + listName + ' you can name your price a year or two ahead, set it at the top of the market if you like, and let the buyers already looking in San Francisco come to you.</p>\n' +
    '    <ol class="vx-tl">\n' +
    '      <li><span class="vx-tl-n">I</span><div><div class="vx-tl-when">Now</div><h3>Name your number, privately.</h3><p>No sign, no open house, no days on market, no listing history. Your name is never shown; members see the home and the number.</p></div></li>\n' +
    '      <li><span class="vx-tl-n">II</span><div><div class="vx-tl-when">The months ahead</div><h3>Buyers write offers.</h3><p>Members see your home beside the Exclusive Deals and can send a written offer through Tim. You change the number or take it down whenever you like.</p></div></li>\n' +
    '      <li><span class="vx-tl-n">III</span><div><div class="vx-tl-when">When an offer makes sense</div><h3>Then you engage.</h3><p>Accept it, counter it, or keep waiting. If you would rather test the open market, list it with the offers you have already seen in hand.</p></div></li>\n' +
    '    </ol>\n' +
    '    <div class="vl-ctas"><a class="vl-btn gold" href="/owner-signup/" data-cta="vip:door_owner">Put my price on the List</a><span class="vx-free">Complimentary. Change or remove it anytime.</span></div>\n' +
    '  </div>\n  <div class="vx-own-card" aria-hidden="true"><div class="vl-frame vx-mini">' + corners +
    '<div class="vx-ey">Owner&rsquo;s private price</div><div class="vx-mini-p"><span class="vx-blurred">$0,000,000</span></div>' + rule +
    '<div class="vx-mini-f">2 bd &middot; 2 ba &middot; San Francisco</div><div class="vx-mini-tags"><span>Not listed</span><span>Offers welcome</span><span>Owner unnamed</span></div>' +
    '<div class="vx-mini-note">How your home appears to members</div></div></div>\n</div></section>\n';

  const how = '<section class="om-how" id="how"><div class="wrap">\n' +
    '  <div class="om-how-head reveal"><span class="eyebrow">How it works</span><h2>Two ways to trade <em>without a listing.</em></h2>\n' +
    '    <p class="sub">Neither needs a sign, a listing, or an agreement. Neither costs anything until a sale closes.</p></div>\n' +
    '  <div class="om-how-grid">\n' +
    '    <div class="om-path reveal"><div class="om-path-k">For buyers</div><h3>Write an offer</h3>\n      <ol class="om-steps">\n' +
    '        <li><b>Find the unit</b><p>Open any San Francisco condo building &mdash; listed, off-market, or never on the market &mdash; and pick the unit.</p></li>\n' +
    '        <li><b>Read the record</b><p>Every recorded sale in the building, price per foot against the neighborhood, and the HOA figures, on every building&rsquo;s page.</p></li>\n' +
    '        <li><b>Name your terms</b><p>Price, funding, closing and deposit. Tim drafts a non-binding Letter of Intent and reviews it with you.</p></li>\n' +
    '        <li><b>The owner decides, privately</b><p>Tim presents it to the owner of record. Nothing reaches them until you have seen the draft.</p></li>\n' +
    '      </ol>\n      <a class="btn btn-gold" href="/san-francisco-condos" data-cta="offmarket:how-offer">Browse every building &rarr;</a>\n    </div>\n' +
    '    <div class="om-path reveal"><div class="om-path-k">For owners</div><h3>Make Me Move</h3>\n      <ol class="om-steps">\n' +
    '        <li><b>Name your number</b><p>The price that would make you move. No sign, no listing, no agreement.</p></li>\n' +
    '        <li><b>It stays private</b><p>Your price opens only to people with a free account here &mdash; never on Zillow, never on the MLS.</p></li>\n' +
    '        <li><b>A buyer meets it</b><p>When an offer reaches your number, Tim brings it to you. Until then, nothing happens.</p></li>\n' +
    '        <li><b>Change it any time</b><p>Adjust your number or withdraw it whenever you like, at no cost.</p></li>\n' +
    '      </ol>\n      <a class="btn btn-line" href="/owner-signup/" data-cta="offmarket:how-mmm">Set my number &rarr;</a>\n    </div>\n' +
    '  </div>\n  <p class="om-how-foot reveal">Questions? <a href="/how-it-works/">See how Condo Market SF works &rarr;</a></p>\n</div></section>\n';

  /* ---- off-market condos in San Francisco, explained: the FAQ (with its FAQPage markup) and every building ---- */
  const faq = [
    ['What is an off-market condo in San Francisco?', 'A condo that is for sale, or could be, without a public listing: you will not find it on Zillow, Redfin or the other listing sites. On Condo Market SF there are three kinds: Exclusive Deals shown only to members of ' + listName + ', investor-owned units offered privately on The Exchange (often with the tenant in place), and the private prices owners have named for homes that are not for sale at all.'],
    ['How do I see off-market condos in San Francisco?', 'Join ' + listName + '. It is free and needs only an email. Members see every home on the List with its address, price and photos, on the map and in their account, save searches by bedrooms, neighborhood, price and building, and can ask Tim for a private showing, the disclosures or a Comp Report on any home.'],
    ['How many off-market condos are there in San Francisco right now?', 'Today ' + listName + ' has ' + num(csN) + ' Exclusive ' + (csN === 1 ? 'Deal' : 'Deals') + ' and The Exchange has ' + num(exN) + ' investor-owned ' + (exN === 1 ? 'unit' : 'units') +
      (mmm ? '; ' + (mmm === 1 ? 'one owner has' : num(mmm) + ' owners have') + ' named a private price' : '') + '. The List is updated twice a day.'],
    ['Can I make an offer on a San Francisco condo that is not for sale?', 'Yes. Every unit in the ' + num(T.buildings) + ' buildings on file is open to an offer, listed or not, including ' + num(T.not_sold_10y) + ' units with no recorded sale in ten years. Pick the building, read its recorded sales, name your price and terms, and Tim drafts a non-binding letter of intent, reviews it with you and presents it to the owner of record.'],
    ['Can I sell my San Francisco condo off-market?', 'Yes. Name the price that would make you move, privately: no sign, no listing and no agreement, and your name is never shown. Members can send a written offer through Tim, and you can change or withdraw the number at any time, at no cost. Owners of rented units can also offer them to investors on The Exchange.'],
    ['Is membership free, and is it private?', 'Membership is complimentary and opens the moment you enter your email. Nothing about you is shown on the site, and no address, price or photo from the List is shown in public. You can stop the emails with one click.'],
    ['Who runs Condo Market SF?', 'Tim McMullen, Broker, CA DRE #02016832, publishes the record and answers every request. Condo Market SF is a marketing platform and is not a real estate brokerage; real estate services are provided by Tim.'],
  ];
  const faqMore = ['', '', '', ' <a href="/san-francisco-condos">Browse every building &rarr;</a>', ' <a href="/owner-signup/">Name your price</a> or <a href="/investor-exchange/">see The Exchange</a>.', '', ' <a href="https://mcmullenresidential.com/meet-tim" target="_blank" rel="noopener">Meet Tim &#8599;</a>'];
  const faqLd = '<script type="application/ld+json">' + JSON.stringify({ '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: faq.map((q) => ({ '@type': 'Question', name: q[0], acceptedAnswer: { '@type': 'Answer', text: q[1] } })) }).replace(/</g, '\\u003c') + '</script>\n';
  const byHood = {};
  (payload.buildings || []).forEach((b) => { const h = b.h || 'Other'; (byHood[h] = byHood[h] || []).push(b); });
  const dir = Object.keys(byHood).sort((a, b) => (a === 'Other' ? 1 : b === 'Other' ? -1 : a.localeCompare(b))).map((h) =>
    '<details class="vf-hood"><summary>' + cityEsc(h) + ' <span>' + byHood[h].length + '</span></summary><ul>' +
    byHood[h].slice().sort((a, b) => (b.u || 0) - (a.u || 0)).map((b) => '<li><a href="/building/' + cityEsc(b.s) + '">' + cityEsc(b.n) + '</a>' + (b.u ? ' <span>' + num(b.u) + ' units</span>' : '') + '</li>').join('') +
    '</ul>' + (payload.hubPages !== false && h !== 'Other' ? '<a class="vf-hl" href="/neighborhood/' + citySlug(h) + '">' + cityEsc(h) + ' condos &rarr;</a>' : '') + '</details>').join('');
  const seo = '<section class="vf" id="faq"><div class="wrap">\n' +
    '  <div class="vf-head"><span class="eyebrow">Questions</span><h2>Off-market condos in San Francisco, <em>explained.</em></h2></div>\n' +
    '  <div class="vf-grid">' + faq.map((q, i) => '<div class="vf-q"><h3>' + cityEsc(q[0]) + '</h3><p>' + cityEsc(q[1]) + (faqMore[i] || '') + '</p></div>').join('') + '</div>\n' +
    '  <p class="vf-sub" style="margin-top:22px">Guides: <a href="/off-market/buy/">How to buy an off-market condo in San Francisco &rarr;</a> &nbsp;&middot;&nbsp; <a href="/off-market/sell/">How to sell your San Francisco condo off-market &rarr;</a></p>\n' +
'  <div class="vf-dir"><h2>Every condo building in San Francisco, <em>by neighborhood.</em></h2>' +
    '<p class="vf-sub">' + num(T.buildings) + ' buildings and ' + num(T.homes) + ' homes. Each building&rsquo;s page has every unit, its recorded sales, and an offer on any of them.</p>' +
    '<div class="vf-hoods">' + dir + '</div></div>\n</div></section>\n';
  const close = '<section class="vx vx-close"><div class="vl-in"><div class="vl-inv"><div class="vl-frame vx-close-frame">' + corners +
    '<div class="vx-ey">' + listName + '</div><h2 class="vx-h2 vx-c">Your membership <em>is waiting.</em></h2>' +
    '<p class="vx-lede vx-c" data-om-anon>Complimentary, private, and open the moment you enter your email.</p>' +
    '<p class="vx-lede vx-c" data-om-mem hidden>You&rsquo;re a member. Your searches and alerts are in your account.</p>' +
    '<div class="vl-ctas"><a class="vl-btn gold" href="' + join('/list') + '" data-om-anon data-cta="vip:join_bottom">Request your membership</a>' +
    '<a class="vl-btn line" href="' + signin('/list') + '" data-om-anon data-cta="vip:signin_bottom">Members, sign in</a>' +
    '<a class="vl-btn gold" href="' + appUrl + '/list#alerts" data-om-mem hidden data-cta="vip:prefs_bottom">Your searches &amp; alerts</a>' +
    '<a class="vl-btn line" href="' + appUrl + '/list" data-om-mem hidden data-cta="vip:account_bottom">Open the List</a></div></div></div>' +
    '<p class="vl-fine vx-fine">Details of Exclusive Deals are shown to members and are not guaranteed. A home leaves the List when it reaches the open market, goes under contract or sells. ' +
    'An owner&rsquo;s price is the owner&rsquo;s own number, not an opinion of value from Tim or anyone else, and no buyer or offer is promised. Tim McMullen, Broker, CA DRE #02016832.</p>' +
    '</div></section>\n';

  /* The map's data. No address and no price: buildings and the Exchange by building. The List's homes are not in it at
     all (16 Nov 2026): a member's pins come from offmarket_member_payload. */
  const featTok = {}; feat.forEach((f) => { featTok[f.token] = 1; });
  const data = {
    /* [slug, name, units, lat, lng, neighbourhood] */
    b: (payload.buildings || []).filter((b) => b.la != null && b.lo != null).map((b) => [b.s, b.n, b.u, b.la, b.lo, b.h || '']),
    cs: [],
    ex: exAll.map((x) => { const sl = x.building && x.building.slug, bb = sl && bySlug[sl];
      return [x.token, sl || null, (x.building && x.building.name) || null, bb ? bb.la : null, bb ? bb.lo : null, x.beds, x.baths, x.sqft, featTok[x.token] ? 1 : 0]; }),
  };
  /* A featured listing the teaser does not carry still gets its pin. */
  feat.forEach((f) => { if (!exAll.some((x) => x.token === f.token)) { const sl = f.building && f.building.slug, bb = sl && bySlug[sl];
    data.ex.push([f.token, sl || null, (f.building && f.building.name) || null, bb ? bb.la : null, bb ? bb.lo : null, f.beds, f.baths, f.sqft, 1]); } });
  const script = '<script type="application/json" id="omData">' + JSON.stringify(data).replace(/</g, '\\u003c') + '</script>\n' +
    '<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>\n' +
    '<script src="/assets/cm-offmarket.js?v=' + OM_VER + '"></script>\n' +
    '<script src="/assets/cm-offmarket-map.js?v=' + OM_VER + '"></script>\n' +
    '<script type="application/json" id="vipData">' + JSON.stringify({ hoods: (payload.hoods || []).map((h) => h.h).filter(Boolean),
      domain: (payload.om && payload.om.domain) || 'sanfranciscocondomarket.com', n: csN }).replace(/</g, '\\u003c') + '</script>\n' +
    '<script src="/assets/cm-vip-join.js?v=' + OM_VER + '"></script>\n' +
    '<script>(function(){document.querySelectorAll("[data-om-goto]").forEach(function(a){a.addEventListener("click",function(ev){' +
    'if(!window.OMMAP)return;ev.preventDefault();window.OMMAP.setLayer(a.getAttribute("data-om-goto"));document.getElementById("map").scrollIntoView({behavior:"smooth"});});});' +
    /* Featured covers live in the city platform\'s private bucket: sign the ones on the page. */
    'if(window.OM&&window.OM.css)window.OM.css();' +
    'var A=document.querySelector("[data-om-a-url]"),U=A&&A.getAttribute("data-om-a-url"),K=A&&A.getAttribute("data-om-a-key");if(!U||!K)return;var done={};' +
    'function sg(p){return done[p]||(done[p]=fetch(U+"/storage/v1/object/sign/exchange-photos/"+encodeURI(p),{method:"POST",headers:{apikey:K,Authorization:"Bearer "+K,"Content-Type":"application/json"},body:JSON.stringify({expiresIn:3600})})' +
    '.then(function(r){return r.ok?r.json():null;}).catch(function(){return null;}));}' +
    'document.querySelectorAll(".omf img[data-om-sign]").forEach(function(el){sg(el.getAttribute("data-om-sign")).then(function(x){if(x&&x.signedURL)el.src=U+"/storage/v1"+x.signedURL;});});' +
    'document.querySelectorAll(".omf-ph[data-om-cover]").forEach(function(el){var p=el.getAttribute("data-om-cover");' +
    '(done[p]||(done[p]=fetch(U+"/storage/v1/object/sign/exchange-photos/"+encodeURI(p),{method:"POST",headers:{apikey:K,Authorization:"Bearer "+K,"Content-Type":"application/json"},body:JSON.stringify({expiresIn:3600})})' +
    '.then(function(r){return r.ok?r.json():null;}).catch(function(){return null;}))).then(function(x){if(x&&x.signedURL)el.style.backgroundImage="url("+U+"/storage/v1"+x.signedURL+")";});});' +
    '})();</script>\n';

  return cityHead(title, desc, canonical, head + vipCss + faqLd) + cityNav('offmarket') + hero + list + owners + buyers + close + how + seo +
    cityFooter(payload) + cityTail(script);
}


/* /account/off-market/ - the member's off-market list (Tim, 16 Oct 2026). Signed out, it says what is
   behind the account and offers it. Signed in, cm-offmarket.js draws coming soon, owners' numbers and the
   Investor Exchange, each card with its requests, and the up-sell to an offer on any unit in the building. */
function renderAccountOffMarket(payload) {
  const T = payload.totals || {};
  const num = (n) => Number(n || 0).toLocaleString('en-US');
  const title = 'Your Off-Market Listings | Condo Market SF';
  const desc = 'Coming-soon condos before the listing sites, owners\u2019 private numbers and The Exchange, for members.';
  const canonical = 'https://www.sanfranciscocondomarket.com/account/off-market/';
  const head = '<meta name="robots" content="noindex,follow">\n<style>' +
    '.oma{padding:132px 0 70px;background:#f5f7fa;min-height:70vh}' +
    '.oma h1{font-family:"Playfair Display",serif;font-size:clamp(2rem,4.4vw,3rem);line-height:1.08;margin:8px 0 10px;color:#1a1f2e}' +
    '.oma .sub{max-width:68ch;color:var(--slate);font-size:1.02rem;line-height:1.6;margin:0 0 34px}' +
    '.oma-gate{background:#fff;border:1px solid var(--line);border-radius:18px;padding:28px 28px 26px;max-width:640px}' +
    '.oma-gate h2{font-family:"Playfair Display",serif;font-size:1.6rem;margin:0 0 10px;color:#1a1f2e}' +
    '.oma-gate ul{margin:0 0 20px;padding:0 0 0 18px;color:var(--slate);line-height:1.7}' +
    '.oma-gate .btn{margin-right:10px;margin-top:6px}' +
    '.oma-wait{color:var(--slate);font-size:.95rem}' +
    '.oma-any{margin-top:10px;background:#12151d;color:#ece7db;border-radius:18px;padding:26px 28px;display:flex;gap:20px;align-items:center;justify-content:space-between;flex-wrap:wrap}' +
    '.oma-any h3{font-family:"Playfair Display",serif;font-size:1.4rem;margin:0 0 6px;color:#fff}.oma-any p{margin:0;color:#c6cbd6;max-width:60ch;line-height:1.55}' +
    '@media(max-width:600px){.oma{padding-top:104px}.oma-gate{padding:22px 18px}.oma-any{padding:22px 18px}}' +
    '</style>\n';
  const body = '<section class="oma"><div class="wrap"' + omCfgAttrs(payload.om) + '>\n' +
    '  <span class="eyebrow">Your account &middot; off-market</span>\n' +
    '  <h1>Off-market listings</h1>\n' +
    '  <p class="sub">San Francisco condos before they reach the listing sites, the prices owners have named privately, and The Exchange. Ask for the disclosures, a Comp Report or a tour on any of them, and Tim has it straight away.</p>\n' +
    /* The San Francisco List (16 Nov 2026): the member's searches and alerts (cm-vip-join.js draws it once signed in) */
    '  <div data-vip-panel data-vip-name="The San Francisco List"></div>\n' +
    '  <div data-om-account>\n' +
    '    <p class="oma-wait" data-om-wait>Loading your list&hellip;</p>\n' +
    '    <div class="oma-gate" data-om-anon hidden>\n' +
    '      <h2>Sign in to see them</h2>\n' +
    '      <ul><li><b>' + num(T.coming_soon) + '</b> coming soon now, with the address, price and photos</li>' +
    '<li><b>' + num(T.mmm_named) + '</b> ' + (Number(T.mmm_named) === 1 ? 'owner has' : 'owners have') + ' named a private number</li>' +
    '<li>The Exchange, and a request button on every one</li></ul>\n' +
    '      <button class="btn btn-gold" data-om-signup="" data-cta="account-offmarket:signup">Create a free account &rarr;</button>' +
    '<button class="btn btn-line" data-cm-auth="login" data-cta="account-offmarket:login">Sign in</button>\n' +
    '    </div>\n' +
    '    <div data-om-body></div>\n' +
    '  </div>\n' +
    '  <div class="oma-any"><div><h3>Every condo here is open to an offer.</h3>' +
    '<p>Listed or not. Pick the building, choose the unit in its dossier, and write the offer; Tim drafts it with you and brings it to the owner.</p></div>' +
    '<a class="btn btn-gold" href="/san-francisco-condos" data-cta="account-offmarket:any-unit">Pick a building &rarr;</a></div>\n' +
    '</div></section>\n';
  return cityHead(title, desc, canonical, head) + cityNav('offmarket') + body + cityFooter(payload) +
    cityTail('<script src="/assets/cm-offmarket.js?v=' + OM_VER + '"></script>\n' +
      '<script src="/assets/cm-offmarket-explore.js?v=' + OM_VER + '"></script>\n' +
      '<script type="application/json" id="vipData">' + JSON.stringify({ hoods: (payload.hoods || []).map((h) => h.h).filter(Boolean),
        domain: (payload.om && payload.om.domain) || 'sanfranciscocondomarket.com', b: (payload.buildings || []).map((b) => [b.s, b.n]) }).replace(/</g, '\\u003c') + '</script>\n' +
      '<script src="/assets/cm-vip-join.js?v=' + OM_VER + '"></script>\n');
}


/* THE MARKET NAV (Tim, 26 Sep 2026): For sale and Off market lead every header, as on the City
   Markets. Added once, at the output seam every HTML response passes, rather than in each template
   and static page: every older header style (masthead nav-meta, the homepage cm-nav, how-it-works
   topnav, press site-nav) gets the two links first, styled like its own links; an existing
   Active Listings link is replaced by For sale so nothing appears twice. */
function ensureMarketNav(html) {
  if (typeof html !== 'string' || html.indexOf('data-cm-mkt-nav') !== -1) return html;
  /* The neighbourhood / news / stats header: <header class="cm"> ... <nav class="nav">. "nav" alone
     is too generic a class to match site-wide, so only inside that header. */
  html = html.replace(/(<header class="cm">[\s\S]{0,600}?<nav class="nav">)(?![\s\S]{0,1200}?href="[^"]*\/off-market)/,
    '$1<a href="/active-listings/" data-cm-mkt-nav>For sale</a><a href="/off-market/" data-cm-mkt-nav>Off market</a>');
  /* The press header squeezes on a phone once it carries two more links: wrap whole links. */
  if (html.indexOf('class="site-nav"') !== -1 && /<\/head>/i.test(html)) {
    html = html.replace(/<\/head>/i, '<style>@media(max-width:640px){.site-nav{flex-wrap:wrap;gap:6px 14px;justify-content:flex-end}.site-nav a{white-space:nowrap}}</style></head>');
  }
  return html.replace(/(<(nav|div)\b[^>]*\bclass="(?:[^"]*\s)?(?:nav-meta|cm-nav|cm-drawer|topnav|site-nav)(?:\s[^"]*)?"[^>]*>)([\s\S]*?)(<\/\2>)/g,
    function (all, open, tag, inner, close) {
      if (/href="\/off-market\/?"/.test(inner)) return all;
      inner = inner.replace(/<a\b[^>]*href="\/active-listings\/?"[^>]*>[\s\S]*?<\/a>/g, '');
      const first = inner.match(/<a\b(?![^>]*(?:signin|data-cm-auth|btn|cta|wordmark|cm-wordmark|class="wm"))[^>]*>/);
      if (!first) return all;
      const cls = (first[0].match(/\sclass="[^"]*"/) || [''])[0];
      const add = '<a href="/active-listings/"' + cls + ' data-cm-mkt-nav>For sale</a><a href="/off-market/"' + cls + ' data-cm-mkt-nav>Off market</a>';
      const at = inner.indexOf(first[0]);
      return open + inner.slice(0, at) + add + inner.slice(at) + close;
    });
}

/* ONE BRAND IN EVERY HEADER (Tim, 27 Sep 2026): the Condo Market SF wordmark - "Condo Market"
   in white Playfair, "· sf" in the orange italic - and the orange accent button. Six wordmark
   variants and five sign-in button styles had grown across the templates and static pages;
   they are normalised here, at the seam every HTML page passes. */
const CM_BRAND_CSS = '<style id="cm-brand">'
  + 'a.wordmark,a.wm,a.cm-wordmark{font-family:"Playfair Display",Georgia,serif!important;font-weight:600!important;font-style:normal!important;'
  + 'color:#ffffff!important;text-decoration:none!important;letter-spacing:-.01em;white-space:nowrap}'
  + 'a.wordmark .cm-sf,a.wm .cm-sf,a.cm-wordmark .cm-sf{color:#e85d2a!important;font-style:italic!important;font-weight:500!important;margin-left:.12em}'
  + ':is(header,nav,.nav,.masthead,.cm-masthead,.cm-header,.topnav) :is(a.signin-btn,a.nav-cta,a.cm-signin,a.cm-signin-mini,a.signin-pill,.nav-right a[data-cm-auth]){'
  + 'background:#C2410C!important;color:#ffffff!important;border:1px solid #C2410C!important;box-shadow:none!important}'
  + ':is(header,nav,.nav,.masthead,.cm-masthead,.cm-header,.topnav) :is(a.signin-btn,a.nav-cta,a.cm-signin,a.cm-signin-mini,a.signin-pill,.nav-right a[data-cm-auth]):hover{'
  + 'background:#a8370a!important;border-color:#a8370a!important;color:#ffffff!important}'
  + '.topnav a.cm-wordmark{font-size:20px;line-height:1.2}'
  + '.nav .nav-inner a.wordmark{font-size:20px;line-height:1.2}'
  + '</style>';
function ensureBrand(html) {
  if (typeof html !== 'string' || html.indexOf('id="cm-brand"') !== -1) return html;
  html = html.replace(/<a\b([^>]*\bclass="(?:[^"]*\s)?(?:wordmark|wm|cm-wordmark)(?:\s[^"]*)?"[^>]*)>[\s\S]{0,240}?<\/a>/g,
    function (all, attrs) {
      if (/<a\b/i.test(all.slice(2))) return all;          // never swallow a neighbouring link
      return '<a' + attrs + '>Condo Market<span class="cm-sf"> \u00b7 sf</span></a>';
    });
  /* the How it works pages carry a text brand ("Condo Market · How it works"): the standard wordmark, linked home */
  html = html.replace(/<div class="topnav-brand">(?:(?!<\/div>)[\s\S]){0,200}<\/div>/,
    '<a class="cm-wordmark topnav-brand" href="/">Condo Market<span class="cm-sf"> \u00b7 sf</span></a>');
  const i = html.search(/<\/head>/i);
  return i === -1 ? html : html.slice(0, i) + CM_BRAND_CSS + html.slice(i);
}

/* ONE HEADER (Tim, 16 Nov 2026: "Refer header link shouldnt exist. Review all pages > the header is different on some
   pages > ensure universal header menu for the condo market"). Six header styles had grown across the templates and the
   static pages (the home page's cm-header, the masthead of the building, listing, intelligence, buy and sell pages, the
   How it works topnav, the stats and news header.cm, the press header.site, the payout calculator's header.header), each
   with its own links. At the seam every HTML page passes, the first of them is swapped for the City Markets header the
   For sale and Off market pages carry (cityNav): the wordmark; For sale, Off market, Buildings, Reports, Intelligence,
   How it works; Sign in; and on a phone the burger and drawer. It is self-styled (.cmu), because most of those pages do
   not load cm-city-ui.css, and sticky rather than fixed, so no page needs new padding; the page's own sticky bars are
   moved down under it. Ids inside the old header are kept as hidden stubs, so a page script that looks one up still finds
   it. Internal and token pages keep what they have. */
const CMU_SKIP = /^\/(?:admin|cma|tools|progress|campaigns|upload-csv|building-dashboard|dashboard|auth-callback|petition|hoa-pitch|disclosure|sign|lease|partners?|welcome|save-10k|refer|rent|tenant|landlord)(?:\/|\.html|$)|\/(?:shared|unit-map)(?:\/|\.html)?$/;
const CMU_VARIANTS = [/<header class="cm-header">[\s\S]*?<\/header>/, /<header class="masthead">[\s\S]*?<\/header>/, /<nav class="topnav">[\s\S]*?<\/nav>/,
  /<header class="cm">[\s\S]*?<\/header>/, /<header class="site">[\s\S]*?<\/header>/, /<header class="header">[\s\S]*?<\/header>/];
const CMU_CSS = '<style id="cmu-css">:root{--cmu-h:56px}@media(max-width:700px){:root{--cmu-h:52px}}'
  + 'header.cmu{position:sticky!important;top:0!important;z-index:950!important;height:var(--cmu-h)!important;display:flex!important;align-items:center!important;justify-content:flex-start!important;flex-wrap:nowrap!important;gap:0!important;'
  + 'margin:0!important;padding:0!important;width:100%;box-sizing:border-box;background:rgba(18,21,29,.96)!important;-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);'
  + 'border:0!important;border-bottom:1px solid #262c3a!important;color:#ece7db!important;font-family:"DM Sans",system-ui,-apple-system,sans-serif!important;text-align:left}'
  + '.cmu *,.cmu-drawer *{box-sizing:border-box}'
  + '.cmu-in{max-width:1180px;width:100%;margin:0 auto;padding:0 24px;display:flex;align-items:center;gap:28px}'
  + 'header.cmu a.cmu-wm{font-size:20px!important;line-height:1.2!important;flex:0 0 auto}'
  + 'header.cmu .cmu-links{display:flex!important;align-items:center;gap:22px;margin:0 0 0 auto!important;padding:0!important;background:none!important;border:0!important;position:static!important;height:auto!important;width:auto!important;flex:0 1 auto!important;max-width:none!important}'
  + 'header.cmu .cmu-links a{font:400 .86rem/1.2 "DM Sans",system-ui,sans-serif!important;letter-spacing:0!important;text-transform:none!important;color:#93a3b8!important;text-decoration:none!important;white-space:nowrap;padding:0!important;margin:0!important;background:none!important;border:0!important}'
  + 'header.cmu .cmu-links a:hover,header.cmu .cmu-links a.on{color:#ece7db!important}'
  + '.cmu-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#4ade80;margin-right:6px;vertical-align:1px}'
  + 'header.cmu .cmu-right{display:flex;align-items:center;gap:14px;flex:0 0 auto}'
  + 'header.cmu .cmu-cta{display:inline-flex!important;align-items:center;gap:7px;font:600 .82rem/1.2 "DM Sans",system-ui,sans-serif!important;letter-spacing:0!important;text-transform:none!important;color:#fff!important;'
  + 'background:#C2410C!important;border:1px solid #C2410C!important;padding:8px 16px!important;border-radius:999px!important;white-space:nowrap;text-decoration:none!important;box-shadow:none!important;width:auto!important}'
  + 'header.cmu .cmu-cta:hover{background:#a8370a!important;border-color:#a8370a!important}'
  + 'header.cmu .cmu-burger{display:none;background:none!important;border:0!important;cursor:pointer;padding:8px!important;margin:0 0 0 auto!important;flex:0 0 auto;width:auto!important;height:auto!important;box-shadow:none!important}'
  + 'header.cmu .cmu-burger span{display:block;width:20px;height:2px;background:#ece7db;margin:4px 0;border-radius:0}'
  + '.cmu-drawer{position:fixed;top:0;bottom:0;left:0;width:min(78vw,340px);background:#0c0f15;border-right:1px solid #262c3a;z-index:1201;padding:calc(14px + env(safe-area-inset-top,0px)) 22px calc(26px + env(safe-area-inset-bottom,0px));'
  + 'display:flex;flex-direction:column;gap:4px;overflow-y:auto;-webkit-overflow-scrolling:touch;transform:translateX(-102%);visibility:hidden;transition:transform .28s cubic-bezier(.2,.8,.2,1),visibility 0s linear .28s;font-family:"DM Sans",system-ui,sans-serif;text-align:left}'
  + '.cmu-drawer.open{transform:none;visibility:visible;transition:transform .28s cubic-bezier(.2,.8,.2,1)}'
  + '.cmu-drawer a{display:block;padding:11px 0;border-bottom:1px solid #262c3a;font-size:.95rem;color:#93a3b8;text-decoration:none;text-transform:none;letter-spacing:0}.cmu-drawer a.on{color:#ece7db}'
  + '.cmu-drawer .cmu-dbrand{font-family:"Playfair Display",Georgia,serif;font-size:1.15rem;color:#ece7db;padding:2px 44px 14px 0;border-bottom:1px solid #262c3a;margin-bottom:6px}.cmu-drawer .cmu-dbrand span{color:#e85d2a;font-style:italic}'
  + '.cmu-drawer .cmu-dx{position:absolute;top:10px;right:10px;width:40px;height:40px;border:0;background:transparent;color:#93a3b8;font-size:26px;line-height:1;cursor:pointer;border-radius:50%;padding:0}'
  + '.cmu-drawer a.cmu-dcta{margin-top:14px;text-align:center;background:#C2410C;color:#fff;border:0;border-radius:999px;padding:11px 16px;font-weight:600}'
  + '.cmu-scrim{position:fixed;inset:0;background:rgba(8,10,16,.55);z-index:1200;opacity:0;pointer-events:none;transition:opacity .25s}html.cmu-open .cmu-scrim{opacity:1;pointer-events:auto}html.cmu-open,html.cmu-open body{overflow:hidden}'
  + '@media(max-width:700px){.cmu-in{gap:12px;padding:0 16px}header.cmu .cmu-links{display:none!important}header.cmu .cmu-right .cmu-cta{display:none!important}header.cmu .cmu-burger{display:block}}'
  + '@media(min-width:701px){.cmu-drawer,.cmu-scrim{display:none}}'
  /* the pages' own sticky bars sit under the header now */
  + '.bnav,.sticky-nav,.persona-bar,.hood-rail-wrap,#atlas .hood-rail-wrap{top:var(--cmu-h)!important}'
  + '</style>';
const CMU_JS = '<script>(function(){var d=document.querySelector(".cmu-drawer"),b=document.querySelector("header.cmu .cmu-burger"),s=document.querySelector(".cmu-scrim");if(!d||!b)return;var H=document.documentElement;'
  + 'function set(o){d.classList.toggle("open",o);H.classList.toggle("cmu-open",o);b.setAttribute("aria-expanded",o?"true":"false");d.setAttribute("aria-hidden",o?"false":"true");}'
  + 'b.addEventListener("click",function(){set(!d.classList.contains("open"));});d.querySelector(".cmu-dx").addEventListener("click",function(){set(false);});if(s)s.addEventListener("click",function(){set(false);});'
  + 'document.addEventListener("keydown",function(e){if(e.key==="Escape")set(false);});'
  + 'd.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a");if(!a)return;if(a.hasAttribute("data-cmu-signin")){e.preventDefault();set(false);'
  + 'var h=document.querySelector("header.cmu .cm-acct-btn")||document.querySelector("header.cmu [data-cm-auth]");if(h)h.click();return;}set(false);});})();</script>\n';
function cmuActive(path) {
  path = String(path || '');
  if (/^\/(?:active-listings|listing)(?:\/|$)/.test(path)) return 'forsale';
  if (/^\/(?:off-market|account\/off-market|investor-exchange)(?:\/|$)/.test(path)) return 'offmarket';
  if (/^\/(?:market-reports|news)(?:\/|$)/.test(path)) return 'reports';
  if (/^\/(?:intelligence(?:\/|$)|san-francisco-condo-(?:market-stats|rankings))/.test(path)) return 'intelligence';
  if (/^\/how-it-works(?:\/|$)/.test(path)) return 'how';
  if (/^\/(?:buildings|building|neighborhoods?|san-francisco-condos|condos-in-)/.test(path)) return 'buildings';
  return '';
}
function ensureHeader(html, path) {
  if (typeof html !== 'string' || html.indexOf('data-cmu') !== -1 || html.indexOf('class="nav-inner"') !== -1) return html;
  if (CMU_SKIP.test(path || '')) return html;
  const b = html.search(/<body\b[^>]*>/i);
  if (b === -1) return html;
  let hit = null, at = -1;
  for (const re of CMU_VARIANTS) {
    const m = re.exec(html.slice(b));
    if (m && (at === -1 || m.index < at)) { hit = m; at = m.index; }
  }
  if (!hit || at > 6000) return html;   // only a header at the top of the page
  const start = b + at;
  let end = start + hit[0].length, old = hit[0];
  /* the home page's own phone drawer goes with its header */
  const dr = /^\s*<div class="cm-drawer"[^>]*>[\s\S]*?<\/div>/.exec(html.slice(end));
  if (dr) { old += dr[0]; end += dr[0].length; }
  const ids = []; old.replace(/\bid="([^"]+)"/g, (m0, id) => { if (ids.indexOf(id) === -1) ids.push(id); return m0; });
  const on = cmuActive(path);
  const L = [['/active-listings/', '<span class="cmu-dot"></span>For sale', 'forsale'], ['/off-market/', 'Off market', 'offmarket'], ['/#atlas', 'Buildings', 'buildings'],
    ['/market-reports/', 'Reports', 'reports'], ['/intelligence/', 'Intelligence', 'intelligence'], ['/how-it-works/', 'How it works', 'how']];
  const a = (l) => '<a href="' + l[0] + '"' + (l[2] === on ? ' class="on" aria-current="page"' : '') + '>' + l[1] + '</a>';
  const header = '<header class="cmu" data-cmu><div class="cmu-in">' +
    '<a class="cm-wordmark cmu-wm" href="/">Condo Market<span class="cm-sf"> · sf</span></a>' +
    '<nav class="cmu-links" aria-label="Main">' + L.map(a).join('') + '</nav>' +
    '<div class="cmu-right"><a class="cmu-cta" href="#signin" data-cm-auth="login">Sign in</a></div>' +
    '<button type="button" class="cmu-burger" aria-label="Open menu" aria-expanded="false"><span></span><span></span><span></span></button>' +
    '</div></header>' +
    '<div class="cmu-drawer" aria-hidden="true"><button type="button" class="cmu-dx" aria-label="Close menu">&times;</button>' +
    '<div class="cmu-dbrand">Condo Market<span> · sf</span></div>' + L.map(a).join('') +
    '<a href="/methodology/">Methodology</a><a class="cmu-dcta" href="#signin" data-cmu-signin>Sign in</a></div><div class="cmu-scrim"></div>' +
    (ids.length ? '<div hidden aria-hidden="true" class="cmu-stubs">' + ids.map((id) => '<span id="' + id + '"></span>').join('') + '</div>' : '');
  html = html.slice(0, start) + header + html.slice(end);
  const h = html.search(/<\/head>/i);
  if (h !== -1) html = html.slice(0, h) + CMU_CSS + html.slice(h);
  const auth = html.indexOf('cm-auth-nav.js') === -1 ? '<script type="module" src="/assets/cm-auth-nav.js?v=' + NAV_VER + '"></script>\n' : '';
  const e = html.lastIndexOf('</body>');
  return e === -1 ? html + auth + CMU_JS : html.slice(0, e) + auth + CMU_JS + html.slice(e);
}


/* ---------------------------------------------------------------------------
   DISCLOSURE VIEWER - the City Markets' renderDisclosureSheet / renderCheatSheet, ported (26 Sep 2026).
   San Francisco's disclosure reviews are published on the city platform (market 5), where the
   agent desk writes them; this renders those tokens on the condo domain. /disclosure/?token= tries
   this first and falls back to the condo platform's own viewer (static /disclosure/) otherwise.
   ------------------------------------------------------------------------- */
const RPT_KEY = 'sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2';   // the city platform's public key
const RPT_M = { id: 5, name: 'Condo Market SF', city: 'San Francisco', agent: { name: 'Tim McMullen' } };
async function renderDisclosureSheet(token) {
  /* The structured cheat sheet first (published, or a draft to its token);
     a review from before v10 has no sheet and renders the older page. A sheet
     is only served on its own market's domain. */
  const cs = await rptRpc('get_disclosure_sheet', { p_token: token });
  if (cs && cs.ok === true && cs.sheet) {
    if (Number(cs.market_id) !== Number(RPT_M.id)) return null;
    return renderCheatSheet(cs);
  }
  const d = await rptRpc('get_published_disclosure', { p_token: token });
  if (!d || d.ok !== true) return null;
  const F = Array.isArray(d.key_findings) ? d.key_findings : [];
  const bySec = (s) => F.filter((f) => (f.section || 'confirm') === s);
  const findCard = (f) =>
    `<div class="rpt-find">${f.title ? `<h3>${esc(f.title)}</h3>` : (f.severity ? `<h3 class="rpt-sev ${esc(f.severity)}">${esc(String(f.severity).replace(/^./, (c) => c.toUpperCase()))}</h3>` : '')}` +
    `<p>${esc(f.body || f.finding || '')}</p><span class="rpt-src">${esc(f.source)}</span></div>`;   // older reviews: {finding, severity}
  const section = (title, em, list) => list.length
    ? `<section class="rpt-sec"><h2>${title} <em>${em}</em></h2>${list.map(findCard).join('')}</section>` : '';

  const flags = Array.isArray(d.financial_flags) ? d.financial_flags : [];
  const tierRows = (tier) => flags.filter((x) => (x.tier || 'near_term') === tier);
  const row = (x) => `<tr><td>${esc(x.item)}</td><td class="rpt-basis">${esc(x.basis || 'Estimate')}</td>` +
    `<td class="num">${rptMoney(x.low)}</td><td class="num">${rptMoney(x.high)}</td></tr>`;
  const sum = (list, k) => list.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  const near = tierRows('near_term'), def = tierRows('deferrable'), cont = tierRows('contingent');
  let budget = '';
  /* Older reviews carry money items as sourced notes, not low/high figures: list them. */
  if (flags.length && !flags.some((x) => x.low != null || x.high != null)) {
    budget = `<section class="rpt-sec"><h2>The money <em>side</em></h2>${flags.map((x) =>
      `<div class="rpt-find"><p>${esc(x.flag || x.item || '')}</p>${x.source ? `<span class="rpt-src">${esc(x.source)}</span>` : ''}</div>`).join('')}</section>`;
  } else if (flags.length) {
    budget = `<section class="rpt-sec"><h2>What to <em>budget for</em></h2>
<table class="rpt-table"><thead><tr><th>Item</th><th>Basis</th><th class="num">Low</th><th class="num">High</th></tr></thead><tbody>
${near.map(row).join('')}
${near.length ? `<tr class="subtotal"><td colspan="2">Near-term subtotal</td><td class="num">${rptMoney(sum(near,'low'))}</td><td class="num">${rptMoney(sum(near,'high'))}</td></tr>` : ''}
${def.map(row).join('')}${cont.map(row).join('')}
${flags.length > near.length ? `<tr class="subtotal"><td colspan="2">All items</td><td class="num">${rptMoney(sum(flags,'low'))}</td><td class="num">${rptMoney(sum(flags,'high'))}</td></tr>` : ''}
</tbody></table>
<p style="font-size:.76rem;color:#8a8f9c;margin-top:8px">Figures labeled "Formal bid" are the contractor's own numbers from the package. Everything else is a planning estimate — not a quote. Get trade bids before removing contingencies.</p></section>`;
  }

  const qs = Array.isArray(d.questions_to_ask) ? d.questions_to_ask : [];
  const questions = qs.length
    ? `<section class="rpt-sec"><h2>Confirm these <em>before you write</em></h2><ol class="rpt-q">${qs.map((q) => `<li>${esc(typeof q === 'string' ? q : ((q && (q.question || q.q)) || ''))}</li>`).join('')}</ol></section>` : '';

  const cross = d.cma_token
    ? `<a class="rpt-cross" href="/cma/?token=${encodeURIComponent(d.cma_token)}">See the Comp Report — the recorded comps →</a>` : '';

  const body = `<div class="rpt-page">
<p class="rpt-eyebrow">Disclosure cheat sheet · ${esc(RPT_M.name)}</p>
<h1>${esc(d.address)}</h1>
<p class="rpt-sub">${esc(RPT_M.city)}, CA${d.mls ? ' · MLS ' + esc(d.mls) : ''} · reviewed ${esc(String(d.published_at || '').slice(0, 10))}</p>
<div class="rpt-head">
${d.condition_score != null ? `<div class="rpt-score"><span class="v">${Number(d.condition_score)}</span><span class="l">Condition</span></div>` : ''}
<div><div class="rpt-strip">${d.risk_level ? `<span class="rpt-risk ${esc(d.risk_level)}">${esc(d.risk_level)} risk</span>` : ''}</div>
<p class="rpt-headline">${esc(d.headline || '')}</p></div>
</div>
${d.property_summary ? `<p style="font-size:.95rem;line-height:1.65;color:#3a3f4c;max-width:64ch">${esc(d.property_summary)}</p>` : ''}
${section("What's genuinely", 'strong', bySec('strong'))}
${section('Verify before', 'you write', bySec('confirm'))}
${section('Looks alarming,', "isn't", bySec('calm'))}
${budget}
${questions}
${d.condition_summary ? `<div class="rpt-bottom"><h2>The bottom line</h2><p>${esc(d.condition_summary)}</p></div>` : ''}
${cross}
<p class="rpt-meta">Prepared by ${esc(d.prepared_by || RPT_M.agent.name)}${d.prepared_dre ? ', DRE #' + esc(d.prepared_dre) : ''} · ${esc(RPT_M.name)} · Sourced from the seller's disclosure package for ${esc(d.address)}; every finding above names the document it came from. This summary does not replace reading the full package, and nothing here is an appraisal or an opinion of value.</p>
</div>`;
  return cityHead('Disclosure Cheat Sheet \u00b7 ' + d.address, 'What the disclosure package for ' + d.address + ' actually says \u2014 sourced finding by finding.', 'https://www.sanfranciscocondomarket.com/disclosure/', '<meta name="robots" content="noindex,nofollow"><style>' + rptCss() + '</style>') +
    cityNav('') + body + cityFooter({}) + cityTail('');
}

async function renderCheatSheet(d) {
  const S = d.sheet || {};
  const m = (n) => (n == null || isNaN(Number(n))) ? '\u2014' : '$' + Math.round(Number(n)).toLocaleString('en-US');
  const cite = (s) => s ? `<span class="cite">${esc(s)}</span>` : '';
  const L = Array.isArray(S.ledger) ? S.ledger : [];
  const buyer = L.filter((x) => x.basis !== 'seller_cost');
  const toSeller = L.filter((x) => x.basis === 'seller_cost');
  const sum = (list, k) => list.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  const cat = (c) => buyer.filter((x) => x.category === c);
  const safety = cat('safety'), future = cat('known_future'), elective = cat('elective');
  const other = [...future, ...elective];
  const allLo = sum(buyer, 'low'), allHi = sum(buyer, 'high');

  /* The Comp Report this sheet belongs to: its range and asking price, by the same
     rule the Comp Report page uses. No Comp Report, or no range, and the price sections are
     simply absent — never estimated here. */
  let R = null, asking = null, sqft = null, cmaHref = null;
  if (d.cma_slug) {
    const c = await rptRpc('get_cma_by_slug', { p_slug: d.cma_slug });
    if (c && c.ok === true) {
      const snap = c.comp_snapshot || {};
      sqft = Number((snap.subject || {}).sqft || 0) || null;
      R = cmaRange(snap.comps, sqft, c.mmm_range_low, c.mmm_range_high, c.implied);
      if (!R.lo || !R.hi) R = null;
      const ph = await rptRpc('cma_subject_photos', { p_token: c.public_token, p_limit: 1 });
      asking = (ph && ph.asking) ? Number(ph.asking) : null;
      cmaHref = '/cma/' + d.cma_slug + '/';
    }
  }
  const rangeName = R ? (R.agent ? 'Range on the Comp Report' : 'Supported range') : '';
  const pct = (a, b) => (a && b) ? (a / b * 100).toFixed(1) + '%' : '\u2014';
  const score = Number.isFinite(Number(d.condition_score)) ? Math.max(0, Math.min(100, Number(d.condition_score))) : null;
  const pkg = S.package || {};
  const pages = Number(pkg.pages) || null;
  const today = new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });
  const prepared = d.published_at || d.analyzed_at;
  const preparedOn = prepared ? new Date(prepared).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' }) : today;
  const foot = `${esc(RPT_M.name)} \u00b7 ${esc(d.prepared_by || RPT_M.agent.name)}${d.prepared_dre ? ', California DRE #' + esc(d.prepared_dre) : ''} \u00b7 Prepared ${esc(preparedOn)}`;

  const ledgerRows = (title, list, note) => list.length ? `
<tr class="grp"><td colspan="4">${title}</td></tr>
${list.map((x) => `<tr><td>${esc(x.item)}${x.basis === 'bid' ? ' <span class="bid">contractor bid</span>' : ''}</td><td class="src">${esc(x.source)}</td><td class="n">${m(x.low)}</td><td class="n">${m(x.high)}</td></tr>`).join('')}
<tr class="sub"><td colspan="2">${note}</td><td class="n">${m(sum(list, 'low'))}</td><td class="n">${m(sum(list, 'high'))}</td></tr>` : '';

  const work = Math.round((allLo + allHi) / 2 / 1000) * 1000;
  const offerRows = R ? [
    [R.lo, 'Bottom of the ' + (R.agent ? 'range on the Comp Report' : 'supported range')],
    [Math.round((R.lo + R.hi) / 2000) * 1000, 'Midpoint'],
    [R.hi, 'Top of the ' + (R.agent ? 'range on the Comp Report' : 'supported range')],
  ] : [];

  const body = `
<div class="bar noprint"><div class="in">
  <span>${d.is_draft ? '<b class="draft">Draft \u2014 not published</b> \u00b7 only you can see this link' : 'Disclosure cheat sheet'}</span>
  <span class="acts">${cmaHref ? `<a class="btn ghost" href="${cmaHref}">Back to the Comp Report</a>` : ''}<button class="btn" type="button" onclick="window.print()">Download PDF</button></span>
</div></div>
<main class="doc">
<header class="mast">
  <div>
    <h1>${esc(d.address)}</h1>
    <p class="kick">${esc(RPT_M.city)}${RPT_M.city ? ', CA' : ''} \u00b7 Property condition review \u00b7 Prepared for a buyer</p>
  </div>
  <div class="px">
    ${asking ? `<div class="k">Asking</div><div class="v">${m(asking)}</div>` : ''}
    ${R ? `<div class="k">${rangeName}</div><div class="r">${m(R.lo)} \u2013 ${m(R.hi)}</div>` : ''}
  </div>
</header>

${score != null ? `<section class="score">
  <div class="num"><b>${score}</b><span>out of 100</span></div>
  <div class="band"><b>${esc(S.band || '')}</b><span>${esc(S.band_note || '')}</span></div>
  <div class="scale"><div class="track"><i style="left:${score}%"></i></div>
    <div class="lbl"><span>Major problems</span><span>Typical older home</span><span>Turnkey</span></div></div>
</section>` : ''}

${S.thesis ? `<section class="thesis"><h2 class="eyebrow">What the ${pages ? pages + '-page ' : ''}package says, in one paragraph</h2><p>${esc(S.thesis)}</p></section>` : ''}

${buyer.length ? `<section class="money">
  <div><div class="k">To make it safe</div><div class="v">${m(sum(safety, 'low'))} \u2013 ${m(sum(safety, 'high'))}</div><p>${esc((S.money_notes || {}).safety || '')}</p></div>
  <div><div class="k">Everything else, over time</div><div class="v">${m(sum(other, 'low'))} \u2013 ${m(sum(other, 'high'))}</div><p>${esc((S.money_notes || {}).other || '')}</p></div>
  <div class="all"><div class="k">All open items</div><div class="v">${m(allLo)} \u2013 ${m(allHi)}</div><p>${R
      ? 'About ' + Math.max(1, Math.round(allLo / R.hi * 100)) + '% to ' + Math.max(1, Math.round(allHi / R.lo * 100)) + '% of a purchase in the ' + (R.agent ? 'range on the Comp Report' : 'supported range')
      : buyer.length + ' open item' + (buyer.length === 1 ? '' : 's') + ' in the ledger'}</p></div>
</section>` : ''}

${(S.matters || []).length ? `<section><h2>The ${S.matters.length === 2 ? 'two' : S.matters.length === 1 ? 'one' : 'three'} thing${S.matters.length === 1 ? '' : 's'} that matter${S.matters.length === 1 ? 's' : ''}</h2>
${S.matters.map((x, i) => `<div class="matter"><h3><span>${i + 1}.</span> ${esc(x.title)}</h3><p>${esc(x.body)} ${cite(x.source)}</p>${x.action ? `<p class="do">${esc(x.action)}</p>` : ''}</div>`).join('')}
</section>` : ''}

${(S.strong || []).length ? `<section class="strong"><h2>What is genuinely strong</h2><ul>
${S.strong.map((x) => `<li><b>${esc(x.title)}</b> ${esc(x.body)} ${cite(x.source)}</li>`).join('')}
</ul></section>` : ''}

${L.length ? `<section class="ledger"><h2>Every open item, grouped by urgency</h2>
<table><thead><tr><th>Item, in plain terms</th><th>Where it comes from</th><th class="n">Low</th><th class="n">High</th></tr></thead><tbody>
${ledgerRows('Safety \u2014 do these first, before or soon after you move in', safety, 'Safety subtotal')}
${ledgerRows('Known future \u2014 real costs, but on your timetable', future, 'Known-future subtotal')}
${ledgerRows('Elective \u2014 tidy-up and prevention, no urgency', elective, 'Elective subtotal')}
${buyer.length ? `<tr class="tot"><td colspan="2">All open items \u2014 ${buyer.length} line${buyer.length === 1 ? '' : 's'}</td><td class="n">${m(allLo)}</td><td class="n">${m(allHi)}</td></tr>` : ''}
${toSeller.length ? `<tr class="grp"><td colspan="4">Cost to the seller \u2014 repair requests, not buyer budget</td></tr>
${toSeller.map((x) => `<tr class="seller"><td>${esc(x.item)}</td><td class="src">${esc(x.source)}</td><td class="n" colspan="2">seller</td></tr>`).join('')}` : ''}
</tbody></table>
<p class="fine">Figures are planning estimates prepared by ${esc(RPT_M.name)}. They are not bids, quotes, or the inspector\u2019s opinion \u2014 lines marked contractor bid carry the bid\u2019s own figure. Get contractor numbers on the largest lines before you commit.</p>
</section>` : ''}

${(S.not_defect || []).length ? `<section class="calm"><h2>${S.not_defect.length === 1 ? 'One thing' : 'Two things'} to ask about, which ${S.not_defect.length === 1 ? 'is' : 'are'} not a defect</h2>
${S.not_defect.map((x) => `<h3>${esc(x.title)}</h3><p>${esc(x.body)} ${cite(x.source)}</p>`).join('')}
</section>` : ''}

<section class="uninspected"><h2>What was not inspected</h2>
${(S.not_inspected || []).length
    ? `<ul>${S.not_inspected.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
    : '<p>The reports in this package do not name any area as not entered, tested or scoped. That is worth confirming with the inspector rather than assuming.</p>'}
</section>

${R ? `<section class="offer"><h2>What this means for your offer</h2>
<table><thead><tr><th>Offer</th><th class="n">Per sq ft</th>${asking ? '<th class="n">Of asking</th>' : ''}<th class="n">All-in with ${m(work)} of work</th><th>How to read it</th></tr></thead><tbody>
${offerRows.map(([o, lab]) => `<tr><td class="n b">${m(o)}</td><td class="n">${sqft ? m(o / sqft) : '\u2014'}</td>${asking ? `<td class="n">${pct(o, asking)}</td>` : ''}<td class="n">${m(o + work)}</td><td>${esc(lab)}</td></tr>`).join('')}
</tbody></table>
<p class="fine">${R.agent ? 'The range is the one set on the Comp Report for this home.' : `The range is what the ${R.n} recorded comparable sales on the Comp Report imply per square foot, applied to this home\u2019s recorded area.`} All-in adds the midpoint of the open-items budget. Arithmetic on the Comp Report and the ledger, not an appraisal.</p>
</section>` : ''}

${(S.questions || []).length ? `<section class="qs"><h2>${S.questions.length === 1 ? 'One thing' : ['', '', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'][S.questions.length] + ' things'} to ask in writing, before the offer date</h2>
<table><thead><tr><th>Question</th><th>Why it matters</th></tr></thead><tbody>
${S.questions.map((x) => `<tr><td>${esc(x.q)}</td><td>${esc(x.why)}</td></tr>`).join('')}
</tbody></table></section>` : ''}

${S.bottom_line ? `<section class="bottom"><h2>The bottom line</h2><p>${esc(S.bottom_line)}</p></section>` : ''}

${d.agent_saw ? `<section class="saw"><h2>What I saw on site</h2><p>${esc(d.agent_saw)}</p>${d.agent_saw_on ? `<p class="fine">${esc(d.prepared_by || RPT_M.agent.name)}, ${esc(String(d.agent_saw_on))}</p>` : ''}</section>` : ''}

${(S.file_facts || []).length ? `<section class="facts">${S.file_facts.map((x) => `<div><span>${esc(x.label)}</span><b>${esc(x.value)}</b></div>`).join('')}</section>` : ''}

<footer class="src"><p>Prepared from the seller\u2019s disclosure package for ${esc(d.address)}${pkg.compiled ? ', compiled ' + esc(String(pkg.compiled)) : ''}. Every finding names the document it came from. The property condition score is ${esc(RPT_M.name)}\u2019s own measure of physical condition relative to comparable housing; it is not a warranty and not an inspection. Cost figures are planning estimates, not bids or quotes. This sheet is a summary and is not a substitute for reading the full package or commissioning your own inspections. Not an appraisal, a construction estimate, legal advice or tax advice.</p>
<p class="who">${foot}</p></footer>
</main>`;

  const title = d.address + ' \u2014 disclosure cheat sheet';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Lora:ital,wght@0,500;0,600;0,700;1,500&family=Poppins:wght@400;500;600&display=swap" rel="stylesheet">
<style>${cheatCss(foot)}</style></head><body>${body}</body></html>`;
}

function cheatCss(foot) {
  return `
:root{--cream:#faf7f1;--navy:#1a1f2e;--ink:#2a2f3c;--mute:#6b7180;--rule:#e3ddd0;--rust:#b0632a;--green:#3f7d4e;--amber:#c79a2e}
*{box-sizing:border-box}
html{background:#efeae0}
body{margin:0;color:var(--ink);font:400 14px/1.6 Poppins,system-ui,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.bar{position:sticky;top:0;z-index:5;background:var(--navy);color:#ece7db;padding:calc(10px + env(safe-area-inset-top,0px)) 16px 10px}
.bar .in{max-width:860px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;font-size:13px}
.bar .draft{color:#f2c27a}
.bar .acts{display:flex;gap:8px}
.btn{font:600 13px/1 Poppins,sans-serif;border:0;border-radius:999px;padding:11px 18px;background:#d99a4e;color:var(--navy);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;min-height:42px}
.btn.ghost{background:transparent;color:#ece7db;border:1px solid rgba(236,231,219,.3)}
.doc{max-width:860px;margin:24px auto 60px;background:var(--cream);padding:48px 52px;box-shadow:0 2px 24px rgba(26,31,46,.08)}
h1,h2,h3{font-family:Lora,Georgia,serif;color:var(--navy);margin:0}
h1{font-size:34px;line-height:1.1;font-weight:700}
h2{font-size:21px;margin:0 0 12px;font-weight:600}
h2.eyebrow{font:600 11px/1.3 Poppins,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:var(--mute);margin-bottom:8px}
h3{font-size:16px;margin:14px 0 4px;font-weight:600}
section{margin:30px 0 0;break-inside:auto}
.mast{display:flex;justify-content:space-between;gap:24px;align-items:flex-start;border-bottom:2px solid var(--navy);padding-bottom:18px}
.kick{font:600 10.5px/1.4 Poppins,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:var(--mute);margin:8px 0 0}
.px{text-align:right;min-width:170px}
.px .k{font:600 10px/1.2 Poppins,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:var(--mute);margin-top:6px}
.px .v{font:700 26px/1.1 Lora,serif;color:var(--navy)}
.px .r{font:600 15px/1.3 Lora,serif;color:var(--rust)}
.score{display:grid;grid-template-columns:auto auto 1fr;gap:26px;align-items:center;background:var(--navy);color:#ece7db;border-radius:10px;padding:22px 26px;break-inside:avoid}
.score .num b{display:block;font:700 58px/1 Lora,serif;color:#fff}
.score .num span{font:600 10px/1 Poppins,sans-serif;letter-spacing:.16em;text-transform:uppercase;opacity:.7}
.score .band b{display:block;font:600 19px/1.2 Lora,serif;color:#fff}
.score .band span{font-size:12.5px;opacity:.75}
.track{position:relative;height:10px;border-radius:99px;background:linear-gradient(90deg,#b8452e,#d99a4e 45%,#e2c86a 65%,#5e9b63)}
.track i{position:absolute;top:-5px;width:4px;height:20px;margin-left:-2px;background:#fff;border-radius:2px;box-shadow:0 0 0 2px var(--navy)}
.lbl{display:flex;justify-content:space-between;font-size:10.5px;opacity:.7;margin-top:8px}
.thesis p{font:500 16px/1.65 Lora,serif;color:var(--navy);margin:0}
.money{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;break-inside:avoid}
.money>div{border:1px solid var(--rule);border-radius:8px;padding:14px 16px;background:#fff}
.money .all{background:var(--navy);color:#ece7db;border-color:var(--navy)}
.money .k{font:600 10px/1.3 Poppins,sans-serif;letter-spacing:.13em;text-transform:uppercase;color:var(--mute)}
.money .all .k{color:rgba(236,231,219,.7)}
.money .v{font:700 19px/1.25 Lora,serif;color:var(--navy);margin:6px 0 6px}
.money .all .v{color:#fff}
.money p{font-size:12px;line-height:1.5;margin:0;color:var(--mute)}
.money .all p{color:rgba(236,231,219,.8)}
.matter{border-left:3px solid var(--rust);padding:2px 0 2px 16px;margin:0 0 16px;break-inside:avoid}
.matter h3 span{color:var(--rust)}
.matter p{margin:6px 0}
.matter .do{font-weight:500;color:var(--navy)}
.cite{display:inline-block;font:500 10.5px/1.4 Poppins,sans-serif;color:var(--rust);background:rgba(176,99,42,.08);border-radius:4px;padding:1px 6px;margin-left:2px;white-space:normal}
.strong ul{list-style:none;padding:0;margin:0}
.strong li{padding:8px 0 8px 22px;border-bottom:1px solid var(--rule);position:relative;break-inside:avoid}
.strong li:before{content:"";position:absolute;left:4px;top:15px;width:8px;height:8px;border-radius:50%;background:var(--green)}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th{font:600 10px/1.3 Poppins,sans-serif;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);text-align:left;padding:8px 8px;border-bottom:2px solid var(--navy)}
td{padding:7px 8px;border-bottom:1px solid var(--rule);vertical-align:top}
tr{break-inside:avoid}
.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.b{font-weight:600}
td.src{color:var(--mute);font-size:11.5px}
.bid{font-size:10px;color:var(--green);border:1px solid var(--green);border-radius:3px;padding:0 4px}
.grp td{font:600 12.5px/1.4 Lora,serif;color:var(--navy);background:rgba(26,31,46,.05);padding-top:10px}
.sub td{font-weight:600;border-bottom:2px solid var(--rule)}
.tot td{font-weight:700;color:#fff;background:var(--navy)}
.seller td{color:var(--mute)}
.fine{font-size:11px;color:var(--mute);margin:10px 0 0}
.calm{background:#fff;border:1px solid var(--rule);border-radius:8px;padding:18px 20px;break-inside:avoid}
.calm h3:first-of-type{margin-top:0}
.uninspected{border:1px dashed var(--mute);border-radius:8px;padding:14px 18px;break-inside:avoid}
.uninspected h2{font-size:17px}
.uninspected ul{margin:0;padding-left:18px}
.bottom{background:var(--navy);color:#ece7db;border-radius:10px;padding:20px 24px;break-inside:avoid}
.bottom h2{color:#fff}
.bottom p{margin:0;font:500 15px/1.65 Lora,serif}
.saw{border-left:3px solid var(--green);padding-left:16px}
.facts{display:grid;grid-template-columns:repeat(2,1fr);gap:0 24px;font-size:12px;border-top:2px solid var(--navy);padding-top:10px}
.facts div{display:flex;gap:10px;padding:6px 0;border-bottom:1px solid var(--rule)}
.facts span{color:var(--mute);min-width:110px}
footer.src{margin-top:26px;font-size:10.5px;color:var(--mute);line-height:1.55}
footer .who{font-weight:600;color:var(--navy)}
@media(max-width:700px){
  .doc{margin:0;padding:26px 18px;box-shadow:none}
  h1{font-size:26px}
  .mast{flex-direction:column}.px{text-align:left}
  .score{grid-template-columns:auto 1fr}.score .scale{grid-column:1/-1}
  .money{grid-template-columns:1fr}
  .facts{grid-template-columns:1fr}
  table{display:block;overflow-x:auto}
}
@page{size:letter;margin:.55in .6in .7in;
  @bottom-left{content:${JSON.stringify(String(foot).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'"))};font:9px Poppins,sans-serif;color:#6b7180}
  @bottom-right{content:"Page " counter(page) " of " counter(pages);font:9px Poppins,sans-serif;color:#6b7180}}
@media print{
  html,body{background:#fff}
  .noprint{display:none!important}
  .doc{max-width:none;margin:0;padding:0;box-shadow:none;background:#fff}
  body{font-size:11.5px}
  h1{font-size:28px} section{margin-top:20px}
  a{color:inherit;text-decoration:none}
}`;
}

function rptCss() {
  return `
.rpt-page{max-width:880px;margin:0 auto;padding:36px 20px 90px}
.rpt-eyebrow{font-family:'JetBrains Mono',monospace;font-size:.6rem;letter-spacing:.22em;text-transform:uppercase;color:var(--apricot);margin-bottom:10px}
.rpt-page h1{font-family:'Playfair Display',serif;font-size:clamp(1.7rem,4vw,2.5rem);line-height:1.12;margin:0 0 8px}
.rpt-sub{color:#5d6575;font-size:.95rem;margin-bottom:22px}
.rpt-strip{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 26px}
.rpt-chip{border:1px solid rgba(32,36,46,.14);border-radius:999px;padding:6px 14px;font-size:.82rem;background:#fff}
.rpt-chip b{font-weight:600}
.rpt-score{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;width:86px;height:86px;border-radius:50%;border:3px solid var(--apricot);background:#fff;font-family:'Playfair Display',serif}
.rpt-score .v{font-size:1.7rem;line-height:1}
.rpt-score .l{font-family:'JetBrains Mono',monospace;font-size:.44rem;letter-spacing:.14em;text-transform:uppercase;color:#5d6575;margin-top:3px}
.rpt-risk{font-family:'JetBrains Mono',monospace;font-size:.6rem;letter-spacing:.12em;text-transform:uppercase;border-radius:999px;padding:5px 13px}
.rpt-risk.low{background:rgba(63,125,78,.1);color:#3f7d4e}
.rpt-risk.moderate{background:rgba(176,125,36,.12);color:#8a6015}
.rpt-risk.elevated{background:rgba(168,67,31,.1);color:#a8431f}
.rpt-head{display:flex;gap:22px;align-items:center;margin-bottom:26px;flex-wrap:wrap}
.rpt-headline{font-size:1.06rem;line-height:1.55;font-weight:500;max-width:56ch}
.rpt-sec{margin:34px 0 0}
.rpt-sec h2{font-family:'Playfair Display',serif;font-size:1.28rem;margin:0 0 14px}
.rpt-sec h2 em{color:var(--apricot);font-style:italic}
.rpt-find{background:#fff;border:1px solid rgba(32,36,46,.12);border-radius:12px;padding:16px 18px;margin-bottom:11px}
.rpt-find h3{font-size:.98rem;margin:0 0 6px}
.rpt-find p{margin:0;font-size:.92rem;line-height:1.6;color:#3a3f4c}
.rpt-src{display:block;margin-top:8px;font-family:'JetBrains Mono',monospace;font-size:.62rem;color:#8a8f9c}
.rpt-table{width:100%;border-collapse:collapse;background:#fff;border:1px solid rgba(32,36,46,.12);border-radius:12px;overflow:hidden;font-size:.88rem}
.rpt-table th{font-family:'JetBrains Mono',monospace;font-size:.56rem;letter-spacing:.12em;text-transform:uppercase;color:#8a8f9c;text-align:left;padding:10px 14px;border-bottom:1px solid rgba(32,36,46,.1)}
.rpt-table td{padding:10px 14px;border-bottom:1px solid rgba(32,36,46,.07);color:#3a3f4c}
.rpt-table tr:last-child td{border-bottom:0}
.rpt-table .num{text-align:right;white-space:nowrap}
.rpt-table .subtotal td{font-weight:600;background:rgba(193,84,40,.05)}
.rpt-basis{font-family:'JetBrains Mono',monospace;font-size:.62rem;color:#8a8f9c}
.rpt-q{background:#fff;border:1px solid rgba(32,36,46,.12);border-radius:12px;padding:6px 18px}
.rpt-q li{margin:11px 0;font-size:.92rem;line-height:1.55;color:#3a3f4c}
.rpt-bottom{background:var(--chrome,#12151d);color:#ece7db;border-radius:14px;padding:24px 26px;margin-top:36px}
.rpt-bottom h2{font-family:'Playfair Display',serif;font-size:1.25rem;margin:0 0 10px;color:#fff}
.rpt-bottom p{margin:0;line-height:1.65;font-size:.95rem;color:#c6cbd6}
.rpt-cross{display:inline-block;margin-top:26px;background:var(--apricot);color:#fff;border-radius:11px;padding:13px 22px;font-weight:600;text-decoration:none}
.rpt-cross.ghost{background:transparent;border:1.5px solid var(--apricot);color:var(--apricot);margin-left:10px}
.rpt-meta{margin-top:34px;padding-top:18px;border-top:1px solid rgba(32,36,46,.12);font-size:.74rem;color:#8a8f9c;line-height:1.7}
.rpt-scatter{background:#fff;border:1px solid rgba(32,36,46,.12);border-radius:12px;padding:14px;margin-top:10px}
.rpt-scatter text{font-family:'JetBrains Mono',monospace;font-size:9px;fill:#8a8f9c}
@media print{
  header,footer,.rpt-cross,.site-header,.site-footer,nav{display:none !important}
  body{background:#fff}
  .rpt-page{padding:0;max-width:none}
  .rpt-find,.rpt-table,.rpt-q{break-inside:avoid;border-color:#ccc}
  .rpt-bottom{background:#fff;color:#111;border:2px solid #111}
  .rpt-bottom h2{color:#111}.rpt-bottom p{color:#333}
}`;
}

async function rptRpc(fn, body) {
  try {
    const r = await fetch('https://qinuukntpyulqjzndnho.supabase.co/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: { 'apikey': RPT_KEY, 'Authorization': 'Bearer ' + RPT_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}
function rptMoney(n) {
  if (n == null || n === '' || isNaN(Number(n))) return '\u2014';
  return '$' + Number(n).toLocaleString('en-US');
}

function cmaRange(comps, sqft, agentLo, agentHi, implied) {
  /* The range comes from the database's cma_implied_range — the one rule the
     composer and the cheat sheet read too: each sale adjusted to this home's
     size at half its own $/sf. The same arithmetic runs here only if a page
     arrives without it, so the two can only agree. */
  let impliedLo = null, impliedHi = null, n = 0;
  if (implied && Number(implied.n) > 0) {
    impliedLo = Number(implied.lo); impliedHi = Number(implied.hi); n = Number(implied.n);
  } else {
    const adj = (Array.isArray(comps) ? comps : [])
      .filter((x) => x && Number(x.soldPrice) > 0 && Number(x.sqft) > 100 && Number(sqft) > 100)
      .map((x) => Number(x.soldPrice) + (Number(sqft) - Number(x.sqft)) * (Number(x.soldPrice) / Number(x.sqft)) * 0.5);
    if (adj.length) {
      impliedLo = Math.round(Math.min(...adj) / 1000) * 1000;
      impliedHi = Math.round(Math.max(...adj) / 1000) * 1000;
      n = adj.length;
    }
  }
  return { impliedLo, impliedHi, lo: agentLo || impliedLo, hi: agentHi || impliedHi,
           agent: !!(agentLo && agentHi), n };
}


/* ---------------------------------------------------------------------------
   LISTING REPORTS SECTION - the City Markets listing 'lead magnet', ported (Tim, 26 Sep 2026).
   Every listing gets it: when a Comp Report / disclosure review is published for this unit (on the city
   platform, market 5, where the desk publishes), the preview + email gate that opens it and emails
   the links; otherwise the same section asks the buyer to request them.
   Only a listing WITH a unit is looked up: the city matcher treats a unit-less address as the
   whole building, and a review of #607 must never appear on another unit.
   ------------------------------------------------------------------------- */
const LM_CSS = ".lm{background:#161a24;color:#ece7db;padding:72px 0 80px;position:relative;overflow:hidden;scroll-margin-top:60px}\n.lm:before{content:\"\";position:absolute;inset:0;background:radial-gradient(900px 480px at 20% 110%,rgba(232,93,42,.16),transparent 60%),radial-gradient(700px 380px at 90% -10%,rgba(232,93,42,.12),transparent 60%);pointer-events:none}\n.lm:after{content:\"\";position:absolute;inset:0;pointer-events:none;opacity:var(--glow,0);transition:opacity .5s ease;\n  background:radial-gradient(520px circle at var(--mx,80%) var(--my,10%),rgba(232,93,42,.16),rgba(232,93,42,.05) 40%,transparent 70%)}\n.lm .wrap{position:relative;z-index:1}\n.lm-eyebrow{font-family:'JetBrains Mono',monospace;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#e85d2a}\n.lm h2{font-family:'Playfair Display',serif;font-size:clamp(2rem,4.2vw,3.1rem);line-height:1.08;color:#fff;margin:12px 0 12px;max-width:20ch}\n.lm h2 em{color:#e85d2a}\n.lm-sub{font-size:1.02rem;line-height:1.6;color:rgba(236,231,219,.78);max-width:62ch;margin:0}\n.lm-stage{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);gap:56px;margin-top:40px;align-items:center}\n/* the document, in miniature */\n.lm-vis{position:relative;min-height:480px;display:flex;align-items:center;justify-content:center}\n.pp{position:relative;width:min(420px,100%);background:#fbf8f2;color:#1a1f2e;border-radius:14px;padding:22px 22px 0;margin:0;\n  box-shadow:0 30px 70px rgba(0,0,0,.45),0 2px 0 rgba(255,255,255,.6) inset;overflow:hidden;height:460px;\n  transform:perspective(1000px) rotate(var(--rot,0deg)) translate(var(--tx,0px),var(--ty,0px)) rotateX(var(--rx,0deg)) rotateY(var(--ry,0deg)) translateY(var(--lift,0px));\n  transition:transform .35s cubic-bezier(.2,.7,.2,1);will-change:transform}\n.pp:before{content:\"\";position:absolute;inset:0;pointer-events:none;opacity:var(--shine,0);transition:opacity .35s ease;\n  background:radial-gradient(360px circle at var(--cx,50%) var(--cy,50%),rgba(255,255,255,.6),transparent 55%);mix-blend-mode:soft-light;z-index:2}\n.lm-vis .pp-cma{--rot:-2.5deg;z-index:2}\n.lm-vis.two .pp-cma{--tx:-26px;--ty:14px}\n.lm-vis .pp-disc{--rot:3deg;z-index:1}\n.lm-vis.two .pp-disc{position:absolute;--tx:46px;--ty:-18px;opacity:.97}\n.lm-vis:not(.two) .pp-disc{--rot:-2.5deg}\n.pp-head{display:flex;justify-content:space-between;align-items:center;gap:10px}\n.pp-kind{font-family:'JetBrains Mono',monospace;font-size:10px;letter-spacing:.13em;text-transform:uppercase;color:#b0632a}\n.pp-ok{font-size:11px;font-weight:700;color:#2f7a4f;background:rgba(47,122,79,.12);border-radius:999px;padding:4px 9px;white-space:nowrap}\n.pp-addr{font-family:'Playfair Display',serif;font-size:1.55rem;line-height:1.15;margin:12px 0 4px}\n.pp-by{font-size:12px;color:#6b7180}\n.pp-photo{height:132px;border-radius:10px;margin:14px 0 0;background:#e9e3d6 center/cover no-repeat}\n.pp-veil{padding:16px 0 30px;filter:blur(3.6px);-webkit-mask-image:linear-gradient(#000 55%,transparent);mask-image:linear-gradient(#000 55%,transparent);user-select:none}\n.pp-lbl{font-family:'JetBrains Mono',monospace;font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;color:#8a8f9a;margin-bottom:8px}\n.pp-range{display:flex;align-items:center;gap:8px;margin-bottom:14px}\n.pp-range i{height:22px;flex:1;border-radius:6px;background:#1a1f2e}\n.pp-range b{width:18px;height:3px;background:#b0632a}\n.pp-chart{width:100%;height:62px;margin-bottom:12px}\n.pp-chart rect{fill:#d9a441}\n.pp-chart rect:nth-child(4){fill:#b0632a}\n.pp-row{display:flex;gap:10px;align-items:center;margin:9px 0}\n.pp-row i{display:block;height:10px;border-radius:5px;background:#cfc7b8}\n.pp-row b{display:block;width:62px;height:10px;border-radius:5px;background:#1a1f2e;margin-left:auto}\n.pp-score{display:flex;gap:14px;align-items:center;margin:4px 0 14px}\n.pp-score svg{width:64px;height:64px;flex:0 0 64px}\n.pp-score circle{fill:none;stroke:#e5dfd2;stroke-width:7}\n.pp-score circle.arc{stroke:#2f7a4f;stroke-dasharray:130 164;transform:rotate(-90deg);transform-origin:center;stroke-linecap:round}\n.pp-score > div{flex:1}\n.pp-led{display:flex;gap:9px;align-items:center;margin:10px 0}\n.pp-led i{height:10px;border-radius:5px;background:#cfc7b8;flex:0 0 auto}\n.pp-led b{width:54px;height:10px;border-radius:5px;background:#1a1f2e;margin-left:auto}\n.pp-tag{font-size:9px;font-weight:700;border-radius:5px;padding:3px 6px;white-space:nowrap}\n.pp-tag.saf{background:rgba(176,99,42,.16);color:#b0632a}.pp-tag.fut{background:rgba(217,164,65,.2);color:#8a6310}.pp-tag.ele{background:rgba(47,122,79,.14);color:#2f7a4f}\n.pp-lock{position:absolute;left:50%;bottom:34px;transform:translateX(-50%);z-index:5;display:flex;align-items:center;gap:8px;white-space:nowrap;\n  background:#1a1f2e;color:#fff;font-size:13px;font-weight:600;border-radius:999px;padding:10px 16px;box-shadow:0 12px 30px rgba(0,0,0,.4)}\n.pp-lock svg{width:16px;height:16px;fill:none;stroke:#e85d2a;stroke-width:2;stroke-linecap:round}\n/* the ask */\n.lm-inside{list-style:none;margin:0 0 20px;padding:0;display:grid;gap:10px}\n.lm-inside li{position:relative;padding-left:26px;font-size:.98rem;line-height:1.5;color:rgba(236,231,219,.88)}\n.lm-inside li:before{content:\"\\2713\";position:absolute;left:0;top:0;color:#e85d2a;font-weight:700}\n.lm-gate{background:#faf7f1;color:#20242e;border-radius:18px;padding:22px 24px;box-shadow:0 24px 60px rgba(0,0,0,.3)}\n.lm-gate-copy{font-size:1rem;margin-bottom:12px}\n.lm-gate-copy b{font-family:'Playfair Display',serif;font-size:1.25rem;margin-right:6px}\n.lm-form .rpt-in{font-size:16px;padding:15px 16px;border-radius:12px}\n.lm-form .rpt-btn{font-size:16px;padding:15px 24px;border-radius:12px;transition:transform .2s ease,box-shadow .2s ease}\n.lm-form .rpt-btn:hover{transform:translateY(-1px);box-shadow:0 10px 24px rgba(193,84,40,.35)}\n.lm .rpt-note{color:#6b7180;margin-top:10px}\n.lm-agent{display:grid;grid-template-columns:56px 1fr;column-gap:14px;align-items:center;margin-top:16px;padding:14px 16px;border-radius:16px;\n  background:rgba(255,255,255,.05);border:1px solid rgba(236,231,219,.14)}\n.lm-agent img,.lm-mono{width:56px;height:56px;border-radius:50%;object-fit:cover;border:2px solid rgba(232,93,42,.6)}\n.lm-mono{display:flex;align-items:center;justify-content:center;background:#2a3040;font-family:'Playfair Display',serif;font-size:1.2rem;color:#e85d2a}\n.lm-by{font-family:'JetBrains Mono',monospace;font-size:9.5px;letter-spacing:.14em;text-transform:uppercase;color:rgba(236,231,219,.55)}\n.lm-name{font-family:'Playfair Display',serif;font-size:1.2rem;color:#fff}\n.lm-title{font-size:.8rem;color:#e85d2a}\n.lm-stats{grid-column:1/-1;display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:12px}\n.lm-stats div{background:rgba(255,255,255,.06);border-radius:10px;padding:8px 4px;text-align:center}\n.lm-stats b{display:block;font-family:'Playfair Display',serif;font-size:1.1rem;color:#fff}\n.lm-stats span{font-size:9.5px;color:rgba(236,231,219,.62);text-transform:uppercase;letter-spacing:.06em}\n@media(max-width:900px){.lm-stage{grid-template-columns:1fr;gap:28px}.lm-vis{min-height:400px}.pp{height:400px}}\n/* PHONE: the preview on top, the ask right under it, the agent last. */\n@media(max-width:600px){\n  .lm{padding:22px 0 26px}\n  .lm-eyebrow{font-size:9.5px;letter-spacing:.12em}\n  .lm h2{font-size:1.5rem;line-height:1.12;margin:6px 0 0;max-width:none}\n  .lm-sub,.lm-inside{display:none}\n  .lm-stage{margin-top:14px;gap:12px}\n  .lm-vis{min-height:0;height:232px;align-items:flex-start;overflow:visible}\n  .pp{height:232px;padding:14px 15px 0;border-radius:12px;width:calc(100% - 26px)}\n  .lm-vis .pp-cma{--rot:-1.5deg}\n  .lm-vis.two .pp-cma{--tx:-10px;--ty:6px}\n  .lm-vis.two .pp-disc{--tx:18px;--ty:-6px;--rot:2.5deg}\n  .pp-addr{font-size:1.15rem;margin:8px 0 2px}\n  .pp-by{font-size:10.5px}\n  .pp-photo{height:62px;margin-top:9px}\n  .pp-veil{padding-top:10px}\n  .pp-chart{height:40px}\n  .pp-lock{bottom:14px;font-size:11.5px;padding:8px 12px}\n  .lm-gate{padding:13px;border-radius:14px}\n  .lm-gate-copy{font-size:.82rem;margin-bottom:8px}\n  .lm-gate-copy b{font-size:1.02rem}\n  .lm-form{flex-direction:column;gap:7px}\n  .lm-form .rpt-in{width:100%;min-width:0;padding:12px 13px}\n  .lm-form .rpt-btn{width:100%;font-size:15px;padding:13px 16px}\n  .lm .rpt-note{margin-top:6px;font-size:11px}\n  .lm-agent{grid-template-columns:44px 1fr;padding:10px 12px;margin-top:10px}\n  .lm-agent img,.lm-mono{width:44px;height:44px;font-size:1rem}\n  .lm-stats{gap:6px;margin-top:9px}\n  .lm-stats b{font-size:.95rem}\n  .lm-stats span{font-size:8px}\n}\n@media (prefers-reduced-motion: reduce){.lm:after{display:none}.pp{transition:none}}\n.rpt-grid{display:grid;grid-template-columns:300px minmax(0,640px);gap:40px;align-items:start}\n.rpt-grid--solo{grid-template-columns:minmax(0,640px)}\n@media(max-width:840px){.rpt-grid{grid-template-columns:1fr}.rpt-agent{max-width:240px}}\n.rpt-agent img{width:100%;height:auto;border-radius:18px;border:1px solid rgba(32,36,46,.13);box-shadow:0 10px 30px rgba(18,21,29,.10);display:block}\n.rpt-agent-cap{font-size:13px;line-height:1.55;color:rgba(32,36,46,.62);margin-top:12px}\n.rpt-section .rpt-card{background:#fff;border:1px solid rgba(32,36,46,.13);border-radius:14px;padding:24px}\n.rpt-list li{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}\n.rpt-list{list-style:none;margin:0 0 16px;padding:0;display:flex;flex-direction:column;gap:8px;font-size:14.5px}\n.rpt-risk{font-family:'JetBrains Mono',monospace;font-size:10px;letter-spacing:.1em;text-transform:uppercase;\n  background:rgba(193,84,40,.08);color:#c15428;border-radius:999px;padding:2px 9px;margin-left:6px}\n.rpt-form{display:flex;gap:8px;flex-wrap:wrap}\n.rpt-in{flex:1;min-width:200px;border:1px solid rgba(32,36,46,.16);border-radius:10px;padding:11px 13px;font:inherit;font-size:14.5px}\n.rpt-in:focus{outline:none;border-color:#c15428}\n.rpt-btn{appearance:none;background:#c15428;color:#fff;border:0;border-radius:10px;padding:11px 20px;font:inherit;font-size:14.5px;font-weight:600;cursor:pointer}\n.rpt-btn[disabled]{opacity:.5}\n.rpt-note{font-size:12px;color:rgba(32,36,46,.45);margin-top:10px}\n.rpt-out{margin-top:14px;font-size:14.5px}\n.rpt-out a{display:block;color:#c15428;font-weight:600;text-decoration:none;margin-top:6px}\n.rpt-unlocked{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:6px}\n@media(max-width:700px){.rpt-unlocked{grid-template-columns:1fr}}\n.rpt-doc{display:block;background:#fff;border:1.5px solid #c15428;border-radius:14px;padding:18px 18px 16px;\n  text-decoration:none;color:inherit;box-shadow:0 12px 32px rgba(193,84,40,.16);\n  animation:rptPop .45s cubic-bezier(.2,.9,.3,1.2) both;transition:transform .15s,box-shadow .15s}\n.rpt-doc:hover{transform:translateY(-3px);box-shadow:0 18px 40px rgba(193,84,40,.24)}\n.rpt-doc-k{font-family:'JetBrains Mono',monospace;font-size:10.5px;letter-spacing:.12em;text-transform:uppercase;\n  color:#c15428;display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}\n.rpt-doc p{font-size:13.5px;line-height:1.55;color:rgba(32,36,46,.78);margin:0 0 10px;\n  display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}\n.rpt-score{font-size:12.5px;color:rgba(32,36,46,.6);margin-bottom:10px}\n.rpt-open{font-weight:700;font-size:14px;color:#c15428}\n@keyframes rptPop{from{opacity:0;transform:translateY(14px) scale(.96)}to{opacity:1;transform:none}}\n.rpt-modal-veil{position:fixed;inset:0;background:rgba(18,21,29,.55);backdrop-filter:blur(3px);z-index:220;\n  display:flex;align-items:center;justify-content:center;padding:20px;opacity:0;transition:opacity .25s}\n.rpt-modal-veil.on{opacity:1}\n.rpt-modal{position:relative;background:#faf7f2;border-radius:18px;max-width:640px;width:100%;max-height:88vh;overflow:auto;\n  padding:30px 30px 24px;box-shadow:0 30px 80px rgba(18,21,29,.4);transform:translateY(16px) scale(.97);transition:transform .3s cubic-bezier(.2,.9,.3,1.15)}\n.rpt-modal-veil.on .rpt-modal{transform:none}\n.rpt-m-x{position:absolute;top:12px;right:14px;appearance:none;background:none;border:0;font-size:26px;line-height:1;\n  color:rgba(32,36,46,.45);cursor:pointer;padding:6px}\n.rpt-m-k{font-family:'JetBrains Mono',monospace;font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:#c15428}\n.rpt-m-h{font-family:'Playfair Display',serif;font-size:1.7rem;margin:6px 0 18px;color:#20242e}\n.rpt-m-btns{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:22px}\n@media(max-width:600px){.rpt-m-btns{grid-template-columns:1fr}}\n.rpt-m-btn{display:block;background:#c15428;border-radius:12px;padding:15px 16px;text-decoration:none;\n  box-shadow:0 10px 24px rgba(193,84,40,.3);transition:transform .15s,box-shadow .15s}\n.rpt-m-btn:hover{transform:translateY(-2px);box-shadow:0 14px 30px rgba(193,84,40,.38)}\n.rpt-m-big{display:block;color:#fff;font-weight:700;font-size:15.5px}\n.rpt-m-small{display:block;color:rgba(255,255,255,.82);font-size:12px;margin-top:4px}\n.rpt-m-how{background:#fff;border:1px solid rgba(32,36,46,.12);border-radius:12px;padding:16px 18px}\n.rpt-m-how ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}\n.rpt-m-how li{font-size:13.5px;line-height:1.55;color:rgba(32,36,46,.8)}\n.rpt-m-note{font-size:12px;color:rgba(32,36,46,.5);margin:14px 0 0}/* condo: the preview's small labels, deepened for contrast (same hues) */\n.pp .pp-kind{color:#8a4a1f}.pp .pp-ok{color:#245f3d}.pp .pp-lbl{color:#5d6575}\n.pp .pp-tag.saf{color:#8a3f12}.pp .pp-tag.fut{color:#6b4d0b}.pp .pp-tag.ele{color:#245f3d}\n.lm-title{color:#f28c63}\n.lm-gate .lm-name{display:block;width:100%;box-sizing:border-box;margin:0 0 10px;flex:none;font-size:16px;padding:15px 16px;border-radius:12px}\n.lm-done{padding:2px 0}.lm-done-k{font-family:\"JetBrains Mono\",monospace;font-size:.7rem;letter-spacing:.14em;text-transform:uppercase;color:#9a360c;margin:0 0 10px}\n.lm-done p{margin:0 0 10px;color:#1a1f2e;line-height:1.55;font-size:.98rem}.lm-done-i{display:flex;gap:10px}.lm-done-i>span:first-child{color:#245f3d;font-weight:700}\n.lm-done-n{color:#5d6575!important;font-size:.9rem!important;margin-top:4px!important}\n/* condo phone spacing (Tim, 27 Sep 2026): the papers sit inside their frame, with room above and below */\n@media(max-width:600px){\n  .lm{padding:40px 0 44px}\n  .lm-head h2{margin-bottom:10px}\n  .lm-stage{margin-top:26px;gap:30px}\n  .lm-vis{height:auto;min-height:0;padding:18px 0 22px;align-items:center;overflow:visible}\n  .lm-vis .pp{height:236px}\n  .lm-vis.two .pp-cma{--tx:-6px;--ty:4px;--rot:-1.5deg}\n  .lm-vis.two .pp-disc{--tx:12px;--ty:-4px;--rot:2deg}\n  .lm-vis .pp-kind{white-space:nowrap;font-size:9.5px;letter-spacing:.12em}\n  .lm-stats{grid-template-columns:repeat(2,1fr);gap:8px}\n  .lm-stats b{font-size:1.05rem}.lm-stats span{font-size:9.5px}\n}\n";
/* 20 Oct 2026: the listing report sections were pinned to San Francisco (city-platform market 5), so every
   Silicon Valley listing filed its report leads and gate events under SF. The market now comes from the
   listing's own market (falling back to the host). market_agent_card fills the agent from the city platform;
   the literal is only the fallback when that call fails. */
function lmMarket(mk) {
  const m = mk || MARKETS.sf;
  return { id: m.tag === 'sv' ? 6 : 5, slug: m.slug, name: m.brand, city: m.region, domain: m.domain,
           agent: { name: 'Tim McMullen', first: 'Tim', dre: '02016832', reviewImg: null } };
}
async function listingReportsSection(l, mk) {
  const M = lmMarket(mk), KEY = RPT_KEY;
  if (!l.unit && String(l.address_raw || '').indexOf('#') === -1) return await listingRequestSection(l, mk);
  let reportsBlock = '';
  // Surfaced in the title, description and schema below: this is the one thing
  // a portal cannot copy. A buyer searching an address sees Zillow, Redfin and
  // us; the snippet has to say why we are different before they click.
  let hasD = false, hasC = false, reviewRisk = null;
  try {
    const rr = await fetch('https://qinuukntpyulqjzndnho.supabase.co/rest/v1/rpc/ai_reports_for_property',
      { method: 'POST', headers: { 'apikey': KEY, 'Authorization': 'Bearer ' + KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_market_id: M.id, p_address: l.address_norm || l.address_raw }) });
    const reports = rr.ok ? await rr.json() : [];
    const real = Array.isArray(reports) ? reports.filter(x => x && x.kind === 'disclosure_review') : [];
    if (real.length) {
      hasD = real.some(x => x.kind === 'disclosure_review');
      hasC = real.some(x => x.kind === 'cma');
      reviewRisk = (real.find(x => x.kind === 'disclosure_review') || {}).risk_level || null;
      const what = hasD && hasC ? 'the disclosure cheat sheet and the Comp Report'
                 : hasD ? 'the disclosure cheat sheet' : 'the comparative market analysis';
      const items = real.map(x =>
        '<li><b>' + (x.kind === 'cma' ? 'Comp Report' : 'Disclosure Cheat Sheet') + '</b>' +
        (x.headline ? ' — ' + esc(x.headline) : '') +
        (x.risk_level ? ' <span class="rpt-risk">' + esc(x.risk_level) + '</span>' : '') + '</li>').join('');
      /* THE LEAD MAGNET (Tim, 24 Sep 2026). Says exactly which reports are
         finished for this home — a visitor should know what they are about to
         receive — and who prepared them, from the agent's own signature on the
         desk (name, title with DRE, photo, the stats they chose). Nothing here
         is invented: an agent with no stats shows none. */
      const card = await rptRpc('market_agent_card', { p_market_id: M.id });
      const A = (card && card.ok) ? card : { name: M.agent.name, dre: M.agent.dre, stats: [] };
      const aName = A.name || M.agent.name;
      const aTitle = A.title || (A.dre ? 'DRE #' + A.dre : '');
      const aPhoto = A.photo || M.agent.reviewImg || null;
      const aStats = (Array.isArray(A.stats) ? A.stats : []).filter(s => s && s.value && s.label).slice(0, 4);
      const aFirst = String(aName).split(' ')[0];
      const cmaRow = real.find(x => x.kind === 'cma');
      const dRow = real.find(x => x.kind === 'disclosure_review');
      const both = !!(cmaRow && dRow);
      const initials = esc(String(aName).split(' ').map(w => w[0]).join('').slice(0, 2));
      const pvPhoto = (Array.isArray(l.photos) && l.photos[0]) || l.rehosted_url || '';
      const pvAddr = esc(String(l.address_raw || '').split(',')[0]);
      const pvBy = 'Prepared by ' + esc(aName) + (A.dre ? ' \u00b7 DRE #' + esc(A.dre) : '');
      /* THE PREVIEW. A miniature of the document the visitor is asking for —
         crisp where the facts are already public (the document, the address,
         the listing photo, the preparer), blurred below. The blurred half holds
         NO figures at all, only the document's shapes: blur is not a lock, and
         anything in this markup can be read in the page source. The numbers are
         released by get_report_access, after the email. */
      const bars = [34, 52, 41, 63, 47, 58, 38];
      const cmaPaper = cmaRow ? `
      <figure class="pp pp-cma" aria-hidden="true">
        <div class="pp-head"><span class="pp-kind">Comp Report</span><span class="pp-ok">\u2713 Completed</span></div>
        <div class="pp-addr">${pvAddr}</div>
        <div class="pp-by">${pvBy}</div>
        ${pvPhoto ? `<div class="pp-photo" style="background-image:url('${esc(pvPhoto)}')"></div>` : ''}
        <div class="pp-veil">
          <div class="pp-lbl">What the recorded sales imply</div>
          <div class="pp-range"><i></i><b></b><i></i></div>
          <svg class="pp-chart" viewBox="0 0 210 70" preserveAspectRatio="none">${bars.map((h, n) =>
            `<rect x="${n * 30 + 4}" y="${70 - h}" width="20" height="${h}" rx="3"></rect>`).join('')}</svg>
          ${[78, 64, 71, 58].map(w => `<div class="pp-row"><i style="width:${w}%"></i><b></b></div>`).join('')}
        </div>
      </figure>` : '';
      const dPaper = dRow ? `
      <figure class="pp pp-disc" aria-hidden="true">
        <div class="pp-head"><span class="pp-kind">Disclosure Review</span><span class="pp-ok">\u2713 Completed</span></div>
        <div class="pp-addr">${pvAddr}</div>
        <div class="pp-by">${pvBy}</div>
        <div class="pp-veil">
          <div class="pp-score"><svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="26"></circle><circle class="arc" cx="32" cy="32" r="26"></circle></svg>
            <div><div class="pp-lbl">Condition score</div><div class="pp-row"><i style="width:70%"></i></div></div></div>
          ${[['Safety', 'saf', 72], ['Known future', 'fut', 60], ['Known future', 'fut', 66], ['Elective', 'ele', 54], ['Elective', 'ele', 62]].map(r =>
            `<div class="pp-led"><span class="pp-tag ${r[1]}">${r[0]}</span><i style="width:${r[2]}%"></i><b></b></div>`).join('')}
        </div>
      </figure>` : '';
      const heading = both ? `A Comp Report and a disclosure review, <em>done for this home.</em>`
        : cmaRow ? `An agent\u2019s Comp Report, <em>done for this home.</em>`
        : `The disclosure package, <em>read for this home.</em>`;
      const btnLabel = both ? 'Send me both' : cmaRow ? 'Send me the Comp Report' : 'Send me the review';
      const inside = [
        ...(cmaRow ? ['Recorded sales near this home, chosen one by one by ' + esc(aFirst) + ' \u2014 not an automated estimate',
                      'The range those sales imply, beside the asking price, with every comparable on a map'] : []),
        ...(dRow ? ['A condition score and a repair budget: what to fix first, what can wait',
                    'Every finding tied to the report and page it came from'] : [])];
      reportsBlock = `
<section class="lm" id="reviewed"><div class="wrap">
  <div class="lm-head">
    <span class="lm-eyebrow">Prepared for ${esc(l.address_raw || 'this home')} \u00b7 free</span>
    <h2>${heading}</h2>
    <p class="lm-sub">${both ? 'Two documents' : 'A document'} most buyers never get to see before they write an offer \u2014 prepared by a licensed agent for this address, not generated for every listing on the internet.</p>
  </div>
  <div class="lm-stage">
    <div class="lm-vis${both ? ' two' : ''}">
      ${dPaper}${cmaPaper}
      <div class="pp-lock"><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></svg>
        The full ${both ? 'documents unlock' : (cmaRow ? 'Comp Report unlocks' : 'review unlocks')} with your email</div>
    </div>
    <div class="lm-side">
      <ul class="lm-inside">${inside.map(t => `<li>${t}</li>`).join('')}</ul>
      <div class="lm-gate">
        <div class="lm-gate-copy"><b>${both ? 'Get both, free.' : 'Get it free.'}</b> Opens on this screen the moment you enter your email \u2014 and a copy goes to your inbox.</div>
        <input type="text" class="rpt-in lm-name" data-rpt-name placeholder="Your name" autocomplete="name" aria-label="Your name" required>
        <div class="rpt-form lm-form" data-rpt>
          <input type="email" class="rpt-in" data-rpt-email data-cta="gate:email_focus" placeholder="you@email.com" autocomplete="email" aria-label="Your email">
          <button class="rpt-btn" data-rpt-go data-cta="gate:unlock_reports">${btnLabel} \u2192</button>
        </div>
        <p class="rpt-note">No call required.</p>
        <div class="rpt-out" data-rpt-out hidden></div>
      </div>
      <div class="lm-agent">
        ${aPhoto ? `<img src="${esc(aPhoto)}" alt="${esc(aName)}" width="56" height="56" loading="lazy">` : `<div class="lm-mono">${initials}</div>`}
        <div class="lm-who"><div class="lm-by">Prepared by</div><div class="lm-name">${esc(aName)}</div>${aTitle ? `<div class="lm-title">${esc(aTitle)}</div>` : ''}</div>
        ${aStats.length ? `<div class="lm-stats">${aStats.map(s => `<div><b>${esc(s.value)}</b><span>${esc(s.label)}</span></div>`).join('')}</div>` : ''}
      </div>
    </div>
  </div>
</div></section>
<style>
.lm{background:#161a24;color:#ece7db;padding:72px 0 80px;position:relative;overflow:hidden;scroll-margin-top:60px}
.lm:before{content:"";position:absolute;inset:0;background:radial-gradient(900px 480px at 20% 110%,rgba(232,93,42,.16),transparent 60%),radial-gradient(700px 380px at 90% -10%,rgba(232,93,42,.12),transparent 60%);pointer-events:none}
.lm:after{content:"";position:absolute;inset:0;pointer-events:none;opacity:var(--glow,0);transition:opacity .5s ease;
  background:radial-gradient(520px circle at var(--mx,80%) var(--my,10%),rgba(232,93,42,.16),rgba(232,93,42,.05) 40%,transparent 70%)}
.lm .wrap{position:relative;z-index:1}
.lm-eyebrow{font-family:'JetBrains Mono',monospace;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#e85d2a}
.lm h2{font-family:'Playfair Display',serif;font-size:clamp(2rem,4.2vw,3.1rem);line-height:1.08;color:#fff;margin:12px 0 12px;max-width:20ch}
.lm h2 em{color:#e85d2a}
.lm-sub{font-size:1.02rem;line-height:1.6;color:rgba(236,231,219,.78);max-width:62ch;margin:0}
.lm-stage{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);gap:56px;margin-top:40px;align-items:center}
/* the document, in miniature */
.lm-vis{position:relative;min-height:480px;display:flex;align-items:center;justify-content:center}
.pp{position:relative;width:min(420px,100%);background:#fbf8f2;color:#1a1f2e;border-radius:14px;padding:22px 22px 0;margin:0;
  box-shadow:0 30px 70px rgba(0,0,0,.45),0 2px 0 rgba(255,255,255,.6) inset;overflow:hidden;height:460px;
  transform:perspective(1000px) rotate(var(--rot,0deg)) translate(var(--tx,0px),var(--ty,0px)) rotateX(var(--rx,0deg)) rotateY(var(--ry,0deg)) translateY(var(--lift,0px));
  transition:transform .35s cubic-bezier(.2,.7,.2,1);will-change:transform}
.pp:before{content:"";position:absolute;inset:0;pointer-events:none;opacity:var(--shine,0);transition:opacity .35s ease;
  background:radial-gradient(360px circle at var(--cx,50%) var(--cy,50%),rgba(255,255,255,.6),transparent 55%);mix-blend-mode:soft-light;z-index:2}
.lm-vis .pp-cma{--rot:-2.5deg;z-index:2}
.lm-vis.two .pp-cma{--tx:-26px;--ty:14px}
.lm-vis .pp-disc{--rot:3deg;z-index:1}
.lm-vis.two .pp-disc{position:absolute;--tx:46px;--ty:-18px;opacity:.97}
.lm-vis:not(.two) .pp-disc{--rot:-2.5deg}
.pp-head{display:flex;justify-content:space-between;align-items:center;gap:10px}
.pp-kind{font-family:'JetBrains Mono',monospace;font-size:10px;letter-spacing:.13em;text-transform:uppercase;color:#b0632a}
.pp-ok{font-size:11px;font-weight:700;color:#2f7a4f;background:rgba(47,122,79,.12);border-radius:999px;padding:4px 9px;white-space:nowrap}
.pp-addr{font-family:'Playfair Display',serif;font-size:1.55rem;line-height:1.15;margin:12px 0 4px}
.pp-by{font-size:12px;color:#6b7180}
.pp-photo{height:132px;border-radius:10px;margin:14px 0 0;background:#e9e3d6 center/cover no-repeat}
.pp-veil{padding:16px 0 30px;filter:blur(3.6px);-webkit-mask-image:linear-gradient(#000 55%,transparent);mask-image:linear-gradient(#000 55%,transparent);user-select:none}
.pp-lbl{font-family:'JetBrains Mono',monospace;font-size:9.5px;letter-spacing:.12em;text-transform:uppercase;color:#8a8f9a;margin-bottom:8px}
.pp-range{display:flex;align-items:center;gap:8px;margin-bottom:14px}
.pp-range i{height:22px;flex:1;border-radius:6px;background:#1a1f2e}
.pp-range b{width:18px;height:3px;background:#b0632a}
.pp-chart{width:100%;height:62px;margin-bottom:12px}
.pp-chart rect{fill:#d9a441}
.pp-chart rect:nth-child(4){fill:#b0632a}
.pp-row{display:flex;gap:10px;align-items:center;margin:9px 0}
.pp-row i{display:block;height:10px;border-radius:5px;background:#cfc7b8}
.pp-row b{display:block;width:62px;height:10px;border-radius:5px;background:#1a1f2e;margin-left:auto}
.pp-score{display:flex;gap:14px;align-items:center;margin:4px 0 14px}
.pp-score svg{width:64px;height:64px;flex:0 0 64px}
.pp-score circle{fill:none;stroke:#e5dfd2;stroke-width:7}
.pp-score circle.arc{stroke:#2f7a4f;stroke-dasharray:130 164;transform:rotate(-90deg);transform-origin:center;stroke-linecap:round}
.pp-score > div{flex:1}
.pp-led{display:flex;gap:9px;align-items:center;margin:10px 0}
.pp-led i{height:10px;border-radius:5px;background:#cfc7b8;flex:0 0 auto}
.pp-led b{width:54px;height:10px;border-radius:5px;background:#1a1f2e;margin-left:auto}
.pp-tag{font-size:9px;font-weight:700;border-radius:5px;padding:3px 6px;white-space:nowrap}
.pp-tag.saf{background:rgba(176,99,42,.16);color:#b0632a}.pp-tag.fut{background:rgba(217,164,65,.2);color:#8a6310}.pp-tag.ele{background:rgba(47,122,79,.14);color:#2f7a4f}
.pp-lock{position:absolute;left:50%;bottom:34px;transform:translateX(-50%);z-index:5;display:flex;align-items:center;gap:8px;white-space:nowrap;
  background:#1a1f2e;color:#fff;font-size:13px;font-weight:600;border-radius:999px;padding:10px 16px;box-shadow:0 12px 30px rgba(0,0,0,.4)}
.pp-lock svg{width:16px;height:16px;fill:none;stroke:#e85d2a;stroke-width:2;stroke-linecap:round}
/* the ask */
.lm-inside{list-style:none;margin:0 0 20px;padding:0;display:grid;gap:10px}
.lm-inside li{position:relative;padding-left:26px;font-size:.98rem;line-height:1.5;color:rgba(236,231,219,.88)}
.lm-inside li:before{content:"\\2713";position:absolute;left:0;top:0;color:#e85d2a;font-weight:700}
.lm-gate{background:#faf7f1;color:#20242e;border-radius:18px;padding:22px 24px;box-shadow:0 24px 60px rgba(0,0,0,.3)}
.lm-gate-copy{font-size:1rem;margin-bottom:12px}
.lm-gate-copy b{font-family:'Playfair Display',serif;font-size:1.25rem;margin-right:6px}
.lm-form .rpt-in{font-size:16px;padding:15px 16px;border-radius:12px}
.lm-form .rpt-btn{font-size:16px;padding:15px 24px;border-radius:12px;transition:transform .2s ease,box-shadow .2s ease}
.lm-form .rpt-btn:hover{transform:translateY(-1px);box-shadow:0 10px 24px rgba(193,84,40,.35)}
.lm .rpt-note{color:#6b7180;margin-top:10px}
.lm-agent{display:grid;grid-template-columns:56px 1fr;column-gap:14px;align-items:center;margin-top:16px;padding:14px 16px;border-radius:16px;
  background:rgba(255,255,255,.05);border:1px solid rgba(236,231,219,.14)}
.lm-agent img,.lm-mono{width:56px;height:56px;border-radius:50%;object-fit:cover;border:2px solid rgba(232,93,42,.6)}
.lm-mono{display:flex;align-items:center;justify-content:center;background:#2a3040;font-family:'Playfair Display',serif;font-size:1.2rem;color:#e85d2a}
.lm-by{font-family:'JetBrains Mono',monospace;font-size:9.5px;letter-spacing:.14em;text-transform:uppercase;color:rgba(236,231,219,.55)}
.lm-name{font-family:'Playfair Display',serif;font-size:1.2rem;color:#fff}
.lm-title{font-size:.8rem;color:#e85d2a}
.lm-stats{grid-column:1/-1;display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:12px}
.lm-stats div{background:rgba(255,255,255,.06);border-radius:10px;padding:8px 4px;text-align:center}
.lm-stats b{display:block;font-family:'Playfair Display',serif;font-size:1.1rem;color:#fff}
.lm-stats span{font-size:9.5px;color:rgba(236,231,219,.62);text-transform:uppercase;letter-spacing:.06em}
@media(max-width:900px){.lm-stage{grid-template-columns:1fr;gap:28px}.lm-vis{min-height:400px}.pp{height:400px}}
/* PHONE: the preview on top, the ask right under it, the agent last. */
@media(max-width:600px){
  .lm{padding:22px 0 26px}
  .lm-eyebrow{font-size:9.5px;letter-spacing:.12em}
  .lm h2{font-size:1.5rem;line-height:1.12;margin:6px 0 0;max-width:none}
  .lm-sub,.lm-inside{display:none}
  .lm-stage{margin-top:14px;gap:12px}
  .lm-vis{min-height:0;height:232px;align-items:flex-start;overflow:visible}
  .pp{height:232px;padding:14px 15px 0;border-radius:12px;width:calc(100% - 26px)}
  .lm-vis .pp-cma{--rot:-1.5deg}
  .lm-vis.two .pp-cma{--tx:-10px;--ty:6px}
  .lm-vis.two .pp-disc{--tx:18px;--ty:-6px;--rot:2.5deg}
  .pp-addr{font-size:1.15rem;margin:8px 0 2px}
  .pp-by{font-size:10.5px}
  .pp-photo{height:62px;margin-top:9px}
  .pp-veil{padding-top:10px}
  .pp-chart{height:40px}
  .pp-lock{bottom:14px;font-size:11.5px;padding:8px 12px}
  .lm-gate{padding:13px;border-radius:14px}
  .lm-gate-copy{font-size:.82rem;margin-bottom:8px}
  .lm-gate-copy b{font-size:1.02rem}
  .lm-form{flex-direction:column;gap:7px}
  .lm-form .rpt-in{width:100%;min-width:0;padding:12px 13px}
  .lm-form .rpt-btn{width:100%;font-size:15px;padding:13px 16px}
  .lm .rpt-note{margin-top:6px;font-size:11px}
  .lm-agent{grid-template-columns:44px 1fr;padding:10px 12px;margin-top:10px}
  .lm-agent img,.lm-mono{width:44px;height:44px;font-size:1rem}
  .lm-stats{gap:6px;margin-top:9px}
  .lm-stats b{font-size:.95rem}
  .lm-stats span{font-size:8px}
}
@media (prefers-reduced-motion: reduce){.lm:after{display:none}.pp{transition:none}}
/* condo: small labels deepened for contrast (same hues) */
.pp .pp-kind{color:#8a4a1f}.pp .pp-ok{color:#245f3d}.pp .pp-lbl{color:#5d6575}.pp .pp-tag.saf{color:#8a3f12}.pp .pp-tag.fut{color:#6b4d0b}.pp .pp-tag.ele{color:#245f3d}.lm-title{color:#f28c63}.lm-gate .lm-name{display:block;width:100%;box-sizing:border-box;margin:0 0 10px;flex:none;font-size:16px;padding:15px 16px;border-radius:12px}@media(max-width:600px){.lm{padding:40px 0 44px}.lm-head h2{margin-bottom:10px}.lm-stage{margin-top:26px;gap:30px}.lm-vis{height:auto;min-height:0;padding:18px 0 22px;align-items:center;overflow:visible}.lm-vis .pp{height:236px}.lm-vis.two .pp-cma{--tx:-6px;--ty:4px;--rot:-1.5deg}.lm-vis.two .pp-disc{--tx:12px;--ty:-4px;--rot:2deg}.lm-vis .pp-kind{white-space:nowrap;font-size:9.5px;letter-spacing:.12em}.lm-stats{grid-template-columns:repeat(2,1fr);gap:8px}.lm-stats b{font-size:1.05rem}.lm-stats span{font-size:9.5px}}
</style>
<script>
/* Pointer tracking for the lead magnet. A fine pointer only (no touch, where
   a tilt would fight scrolling), and nothing for visitors who ask the system
   to reduce motion. One requestAnimationFrame per move; no library. */
(function(){
  var sec = document.querySelector('.lm');
  if (!sec || !window.matchMedia) return;
  if (!matchMedia('(pointer: fine)').matches || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var cards = [].slice.call(sec.querySelectorAll('.pp,.lm-agent'));
  var raf = 0, ev = null;
  function frame(){
    raf = 0; if (!ev) return;
    var r = sec.getBoundingClientRect();
    sec.style.setProperty('--mx', (ev.clientX - r.left) + 'px');
    sec.style.setProperty('--my', (ev.clientY - r.top) + 'px');
    cards.forEach(function(c){
      var b = c.getBoundingClientRect();
      var inside = ev.clientX >= b.left && ev.clientX <= b.right && ev.clientY >= b.top && ev.clientY <= b.bottom;
      if (!inside) { c.style.setProperty('--rx','0deg'); c.style.setProperty('--ry','0deg'); c.style.setProperty('--lift','0px');
        c.style.setProperty('--shine','0'); c.classList.remove('is-tilt'); return; }
      var px = (ev.clientX - b.left) / b.width, py = (ev.clientY - b.top) / b.height;
      c.style.setProperty('--ry', ((px - .5) * 7).toFixed(2) + 'deg');
      c.style.setProperty('--rx', ((.5 - py) * 6).toFixed(2) + 'deg');
      c.style.setProperty('--lift', '-4px');
      c.style.setProperty('--cx', (px * 100).toFixed(1) + '%');
      c.style.setProperty('--cy', (py * 100).toFixed(1) + '%');
      c.style.setProperty('--shine', '1');
      c.classList.add('is-tilt');
    });
  }
  sec.addEventListener('pointermove', function(e){ ev = e; sec.style.setProperty('--glow','1'); if (!raf) raf = requestAnimationFrame(frame); });
  sec.addEventListener('pointerleave', function(){
    ev = null; sec.style.setProperty('--glow','0');
    cards.forEach(function(c){ ['--rx','--ry'].forEach(function(k){ c.style.setProperty(k,'0deg'); });
      c.style.setProperty('--lift','0px'); c.style.setProperty('--shine','0'); c.classList.remove('is-tilt'); });
  });
})();
</script>
<style>
.rpt-grid{display:grid;grid-template-columns:300px minmax(0,640px);gap:40px;align-items:start}
.rpt-grid--solo{grid-template-columns:minmax(0,640px)}
@media(max-width:840px){.rpt-grid{grid-template-columns:1fr}.rpt-agent{max-width:240px}}
.rpt-agent img{width:100%;height:auto;border-radius:18px;border:1px solid rgba(32,36,46,.13);box-shadow:0 10px 30px rgba(18,21,29,.10);display:block}
.rpt-agent-cap{font-size:13px;line-height:1.55;color:rgba(32,36,46,.62);margin-top:12px}
.rpt-section .rpt-card{background:#fff;border:1px solid rgba(32,36,46,.13);border-radius:14px;padding:24px}
.rpt-list li{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.rpt-list{list-style:none;margin:0 0 16px;padding:0;display:flex;flex-direction:column;gap:8px;font-size:14.5px}
.rpt-risk{font-family:'JetBrains Mono',monospace;font-size:10px;letter-spacing:.1em;text-transform:uppercase;
  background:rgba(193,84,40,.08);color:#c15428;border-radius:999px;padding:2px 9px;margin-left:6px}
.rpt-form{display:flex;gap:8px;flex-wrap:wrap}
.rpt-in{flex:1;min-width:200px;border:1px solid rgba(32,36,46,.16);border-radius:10px;padding:11px 13px;font:inherit;font-size:14.5px}
.rpt-in:focus{outline:none;border-color:#c15428}
.rpt-btn{appearance:none;background:#c15428;color:#fff;border:0;border-radius:10px;padding:11px 20px;font:inherit;font-size:14.5px;font-weight:600;cursor:pointer}
.rpt-btn[disabled]{opacity:.5}
.rpt-note{font-size:12px;color:rgba(32,36,46,.45);margin-top:10px}
.rpt-out{margin-top:14px;font-size:14.5px}
.rpt-out a{display:block;color:#c15428;font-weight:600;text-decoration:none;margin-top:6px}
.rpt-unlocked{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:6px}
@media(max-width:700px){.rpt-unlocked{grid-template-columns:1fr}}
.rpt-doc{display:block;background:#fff;border:1.5px solid #c15428;border-radius:14px;padding:18px 18px 16px;
  text-decoration:none;color:inherit;box-shadow:0 12px 32px rgba(193,84,40,.16);
  animation:rptPop .45s cubic-bezier(.2,.9,.3,1.2) both;transition:transform .15s,box-shadow .15s}
.rpt-doc:hover{transform:translateY(-3px);box-shadow:0 18px 40px rgba(193,84,40,.24)}
.rpt-doc-k{font-family:'JetBrains Mono',monospace;font-size:10.5px;letter-spacing:.12em;text-transform:uppercase;
  color:#c15428;display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.rpt-doc p{font-size:13.5px;line-height:1.55;color:rgba(32,36,46,.78);margin:0 0 10px;
  display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.rpt-score{font-size:12.5px;color:rgba(32,36,46,.6);margin-bottom:10px}
.rpt-open{font-weight:700;font-size:14px;color:#c15428}
@keyframes rptPop{from{opacity:0;transform:translateY(14px) scale(.96)}to{opacity:1;transform:none}}
.rpt-modal-veil{position:fixed;inset:0;background:rgba(18,21,29,.55);backdrop-filter:blur(3px);z-index:220;
  display:flex;align-items:center;justify-content:center;padding:20px;opacity:0;transition:opacity .25s}
.rpt-modal-veil.on{opacity:1}
.rpt-modal{position:relative;background:#faf7f2;border-radius:18px;max-width:640px;width:100%;max-height:88vh;overflow:auto;
  padding:30px 30px 24px;box-shadow:0 30px 80px rgba(18,21,29,.4);transform:translateY(16px) scale(.97);transition:transform .3s cubic-bezier(.2,.9,.3,1.15)}
.rpt-modal-veil.on .rpt-modal{transform:none}
.rpt-m-x{position:absolute;top:12px;right:14px;appearance:none;background:none;border:0;font-size:26px;line-height:1;
  color:rgba(32,36,46,.45);cursor:pointer;padding:6px}
.rpt-m-k{font-family:'JetBrains Mono',monospace;font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:#c15428}
.rpt-m-h{font-family:'Playfair Display',serif;font-size:1.7rem;margin:6px 0 18px;color:#20242e}
.rpt-m-btns{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:22px}
@media(max-width:600px){.rpt-m-btns{grid-template-columns:1fr}}
.rpt-m-btn{display:block;background:#c15428;border-radius:12px;padding:15px 16px;text-decoration:none;
  box-shadow:0 10px 24px rgba(193,84,40,.3);transition:transform .15s,box-shadow .15s}
.rpt-m-btn:hover{transform:translateY(-2px);box-shadow:0 14px 30px rgba(193,84,40,.38)}
.rpt-m-big{display:block;color:#fff;font-weight:700;font-size:15.5px}
.rpt-m-small{display:block;color:rgba(255,255,255,.82);font-size:12px;margin-top:4px}
.rpt-m-how{background:#fff;border:1px solid rgba(32,36,46,.12);border-radius:12px;padding:16px 18px}
.rpt-m-how ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.rpt-m-how li{font-size:13.5px;line-height:1.55;color:rgba(32,36,46,.8)}
.rpt-m-note{font-size:12px;color:rgba(32,36,46,.5);margin:14px 0 0}
</style>
<script>
(function(){
  var box=document.querySelector('[data-rpt]'); if(!box) return;
  var input=document.querySelector('[data-rpt-email]'), btn=document.querySelector('[data-rpt-go]'),
      out=document.querySelector('[data-rpt-out]');
  function vid(){ try{return localStorage.getItem('cb_vid')||null;}catch(e){return null;} }
  btn.addEventListener('click', function(){
    var email=(input.value||'').trim(), nmEl=document.querySelector('[data-rpt-name]'), name=((nmEl&&nmEl.value)||'').trim();
    if(name.length<2){ if(nmEl){ nmEl.style.borderColor='#a8431f'; nmEl.focus(); } return; }
    if(!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email)){ input.style.borderColor='#a8431f'; return; }
    btn.disabled=true; btn.textContent='One moment\u2026';
    if(window.CBTrack) CBTrack.event('cta_click',{cta:'report_access',mls:'${l.mls_number}'});
    try{ localStorage.setItem('cm_email', email); }catch(e){}
    fetch('${SUPABASE_URL}/functions/v1/listing-report-request',{
      method:'POST',
      headers:{'apikey':'${SUPABASE_ANON_KEY}','Authorization':'Bearer ${SUPABASE_ANON_KEY}','Content-Type':'application/json'},
      body:JSON.stringify({mode:'deliver',market_slug:${JSON.stringify(M.slug)},name:name,email:email,address:document.querySelector('[data-rpt]').getAttribute('data-addr'),mls:'${l.mls_number}',
        building_slug:${JSON.stringify(l.building_slug || null)},building_name:${JSON.stringify(l.building_name || '')},unit_label:${JSON.stringify(l.unit || null)}})
    }).then(function(r){return r.json();}).then(function(j){
      if(j&&j.ok&&j.reports&&j.reports.length){
        // The conversion itself. Without this the funnel ended at "popup shown".
        try{ window.CBTrack && window.CBTrack.track
          ? window.CBTrack.track('gate_unlocked',{docs:j.reports.length})
          : fetch(SB+'/rest/v1/site_events',{method:'POST',headers:{'apikey':KEY,'Authorization':'Bearer '+KEY,'Content-Type':'application/json'},body:JSON.stringify({event_name:'gate_unlocked',page_path:location.pathname,host:location.hostname,market_id:${M.id},meta:{docs:j.reports.length}})}); }catch(e){}
        out.hidden=false;
        function eshtml(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
        out.innerHTML='<div class="rpt-unlocked">'+j.reports.map(function(x,i){
          var isCma=x.kind==='cma';
          var href=x.url;
          var eyebrow=isCma?'Comp Report':'Disclosure Cheat Sheet';
          var badge=!isCma&&x.risk_level?'<span class="rpt-risk">'+eshtml(x.risk_level)+' risk</span>':'';
          var lead=isCma
            ? (x.n_comps?('<p>'+x.n_comps+' recorded sales, selected and adjusted to this exact home \u2014 beds, baths, and square footage accounted for.</p>'):'<p>Recorded comparable sales, selected and adjusted to this exact home.</p>')
            : (x.headline?('<p>'+eshtml(x.headline)+'</p>'):'<p>Every finding sourced to the report it came from, with a repair budget.</p>');
          var scoreLine=(!isCma&&x.score!=null)?'<div class="rpt-score">Condition score <b>'+x.score+'</b> / 100</div>':'';
          return '<a class="rpt-doc" style="animation-delay:'+(i*120)+'ms" href="'+href+'">'+
            '<div class="rpt-doc-k">'+eyebrow+badge+'</div>'+lead+scoreLine+
            '<span class="rpt-open">Open it \u2192</span></a>';
        }).join('')+'</div>';
        box.hidden=true;
        // Unlock modal: the moment of delivery + why these documents are different.
        var mv=document.createElement('div');
        mv.className='rpt-modal-veil';
        var hasDisc=j.reports.some(function(x){return x.kind!=='cma';}), hasCma=j.reports.some(function(x){return x.kind==='cma';});
        var docBtns=j.reports.map(function(x){
          var isCma=x.kind==='cma';
          var href=x.url;
          var big=isCma?'Open the Comp Report':'Open the Disclosure Cheat Sheet';
          var small=isCma
            ? ((x.n_comps?x.n_comps+' recorded sales':'Recorded sales')+', adjusted to this exact home')
            : ((x.risk_level?x.risk_level.charAt(0).toUpperCase()+x.risk_level.slice(1)+' risk':'Sourced findings')+(x.score!=null?' \u00b7 condition score '+x.score+'/100':''));
          return '<a class="rpt-m-btn" href="'+href+'"><span class="rpt-m-big">'+big+' \u2192</span><span class="rpt-m-small">'+eshtml(small)+'</span></a>';
        }).join('');
        mv.innerHTML='<div class="rpt-modal" role="dialog" aria-label="Your documents">'+
          '<button class="rpt-m-x" aria-label="Close">&times;</button>'+
          '<div class="rpt-m-k">Unlocked</div>'+
          '<h3 class="rpt-m-h">'+(j.reports.length>1?'Both documents are yours.':'It\u2019s yours.')+'</h3>'+
          '<div class="rpt-m-btns">'+docBtns+'</div>'+
          '<div class="rpt-m-how"><div class="rpt-m-k" style="margin-bottom:8px">How these were made</div>'+
            '<ul>'+
            /* Only what was delivered. A Comp Report alone is never described as a
               disclosure review, and the Comp Report is described as what it is. */
            (hasDisc?'<li><b>The disclosure package, reviewed.</b> ${M.agent.first} reviewed the seller\u2019s disclosure package for this home \u2014 inspections, pest, permits and the seller\u2019s own statements.</li>'+
            '<li><b>Every finding names its source.</b> Each item on the cheat sheet cites the report and section it came from. Nothing unsourced gets published.</li>'+
            '<li><b>A condition score and a repair budget.</b> The 0\u2013100 score summarizes the package; the budget is grouped by what needs doing first and what can wait.</li>':'')+
            (hasCma?'<li><b>A Comp Report from recorded sales.</b> Each comparable is a closed sale chosen for this home, with the arithmetic shown \u2014 not an automated estimate, and not an appraisal.</li>':'')+
            '</ul></div>'+
          '<p class="rpt-m-note">These links stay on this page too \u2014 come back to them anytime.</p>'+
        '</div>';
        document.body.appendChild(mv);
        requestAnimationFrame(function(){ mv.classList.add('on'); });
        function closeModal(){ mv.classList.remove('on'); setTimeout(function(){ if(mv.parentNode) mv.parentNode.removeChild(mv); }, 250); }
        mv.addEventListener('click', function(e){ if(e.target===mv) closeModal(); });
        mv.querySelector('.rpt-m-x').addEventListener('click', closeModal);
        document.addEventListener('keydown', function esc(e){ if(e.key==='Escape'){ closeModal(); document.removeEventListener('keydown', esc); } });
        if(window.CBTrack) CBTrack.event('conversion',{kind:'report_access',mls:'${l.mls_number}'});
      } else {
        btn.disabled=false; btn.textContent='Try again';
        out.hidden=false; out.textContent='That did not go through ('+((j&&j.error)||'error')+'). Please try again.';
        // A gate that silently fails is worse than one that never existed.
        try{ fetch(SB+'/rest/v1/site_events',{method:'POST',headers:{'apikey':KEY,'Authorization':'Bearer '+KEY,'Content-Type':'application/json'},body:JSON.stringify({event_name:'gate_failed',page_path:location.pathname,host:location.hostname,market_id:${M.id},meta:{reason:(j&&j.error)||'unknown'}})}); }catch(e){}
      }
    }).catch(function(){ btn.disabled=false; btn.textContent='Try again';
      out.hidden=false; out.textContent='Network hiccup \u2014 please try again.'; });
  });
})();
</script>`;
      // the address the RPC will match on, attached as data so the inline JS
      // never needs server-side string interpolation of free text
      reportsBlock = reportsBlock.replace('data-rpt>', 'data-rpt data-addr="' + esc(l.address_norm || l.address_raw) + '">');
    } else {
      reportsBlock = await listingRequestSection(l, mk);
    }
  } catch (e) { reportsBlock = ''; }
  return reportsBlock;
}

async function listingRequestSection(l, mk) {
  const M = lmMarket(mk);
  const card = await rptRpc('market_agent_card', { p_market_id: M.id });
  const A = (card && card.ok) ? card : { name: M.agent.name, dre: M.agent.dre, stats: [] };
  const aName = A.name || M.agent.name, aFirst = String(aName).split(' ')[0];
  const aTitle = A.title || (A.dre ? 'DRE #' + A.dre : '');
  const aPhoto = A.photo || null;
  const aStats = (Array.isArray(A.stats) ? A.stats : []).filter(s => s && s.value && s.label).slice(0, 4);
  const initials = esc(String(aName).split(' ').map(w => w[0]).join('').slice(0, 2));
  const pvPhoto = (Array.isArray(l.photos) && l.photos[0]) || '';
  const pvAddr = esc(String(l.address_raw || '').split(',')[0]);
  const pvBy = 'Prepared by ' + esc(aName) + (A.dre ? ' \u00b7 DRE #' + esc(A.dre) : '');
  const bars = [34, 52, 41, 63, 47, 58, 38];
  const req = '<span class="pp-ok pp-req">On request</span>';
  const cmaPaper = `
      <figure class="pp pp-cma" aria-hidden="true">
        <div class="pp-head"><span class="pp-kind">Comp Report</span>${req}</div>
        <div class="pp-addr">${pvAddr}</div><div class="pp-by">${pvBy}</div>
        ${pvPhoto ? `<div class="pp-photo" style="background-image:url('${esc(pvPhoto)}')"></div>` : ''}
        <div class="pp-veil"><div class="pp-lbl">What the recorded sales imply</div><div class="pp-range"><i></i><b></b><i></i></div>
          <svg class="pp-chart" viewBox="0 0 210 70" preserveAspectRatio="none">${bars.map((h, n) => `<rect x="${n * 30 + 4}" y="${70 - h}" width="20" height="${h}" rx="3"></rect>`).join('')}</svg>
          ${[78, 64, 71, 58].map(w => `<div class="pp-row"><i style="width:${w}%"></i><b></b></div>`).join('')}</div>
      </figure>`;
  const dPaper = `
      <figure class="pp pp-disc" aria-hidden="true">
        <div class="pp-head"><span class="pp-kind">Disclosure Review</span>${req}</div>
        <div class="pp-addr">${pvAddr}</div><div class="pp-by">${pvBy}</div>
        <div class="pp-veil"><div class="pp-score"><svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="26"></circle><circle class="arc" cx="32" cy="32" r="26"></circle></svg>
            <div><div class="pp-lbl">Condition score</div><div class="pp-row"><i style="width:70%"></i></div></div></div>
          ${[['Safety', 'saf', 72], ['Known future', 'fut', 60], ['Elective', 'ele', 54], ['Elective', 'ele', 62]].map(r => `<div class="pp-led"><span class="pp-tag ${r[1]}">${r[0]}</span><i style="width:${r[2]}%"></i><b></b></div>`).join('')}</div>
      </figure>`;
  const inside = ['Recorded sales near this home, chosen one by one by ' + esc(aFirst) + ' \u2014 not an automated estimate',
    'The range those sales imply, beside the asking price',
    'The disclosure package read for you: a condition score and a repair budget \u2014 what to fix first, what can wait',
    'For a condo, the HOA side too: dues, reserves, special assessments and litigation'];
  const payload = { building_slug: l.building_slug || null, building_name: l.building_name || '', unit_label: l.unit || null, mls: l.mls_number || '', address: l.address_raw || '' };
  return `
<section class="lm lm--req" id="reviewed"><div class="wrap">
  <div class="lm-head">
    <span class="lm-eyebrow">For ${esc(l.address_raw || 'this home')} \u00b7 free</span>
    <h2>A Comp Report and a disclosure review, <em>before you write.</em></h2>
    <p class="lm-sub">Two documents most buyers never get to see before they make an offer \u2014 prepared by a licensed agent for this address, not generated for every listing on the internet. Ask, and ${esc(aFirst)} prepares them for this home.</p>
  </div>
  <div class="lm-stage">
    <div class="lm-vis two">${dPaper}${cmaPaper}
      <div class="pp-lock"><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></svg>Prepared for this home on request</div>
    </div>
    <div class="lm-side">
      <ul class="lm-inside">${inside.map(t => `<li>${t}</li>`).join('')}</ul>
      <div class="lm-gate" data-req>
        <div class="lm-gate-copy"><b>Request them, free.</b> Choose what you want and where to send it.</div>
        <div class="lm-pick"><label><input type="checkbox" data-req-cma checked> The Comp Report</label><label><input type="checkbox" data-req-disc checked> The disclosure review</label></div>
        <input type="text" class="rpt-in lm-name" data-req-name placeholder="Your name" autocomplete="name" aria-label="Your name" required>
        <div class="rpt-form lm-form">
          <input type="email" class="rpt-in" data-req-email placeholder="you@email.com" autocomplete="email" aria-label="Your email">
          <button class="rpt-btn" data-req-go data-cta="listing:request_reports">Request them \u2192</button>
        </div>
        <p class="rpt-note">No call required. The disclosure review needs the seller\u2019s package from the listing agent \u2014 if it isn\u2019t released, you\u2019ll be told.</p>
        <div class="rpt-out" data-req-out hidden></div>
      </div>
      <div class="lm-agent">
        ${aPhoto ? `<img src="${esc(aPhoto)}" alt="${esc(aName)}" width="56" height="56" loading="lazy">` : `<div class="lm-mono">${initials}</div>`}
        <div class="lm-who"><div class="lm-by">Prepared by</div><div class="lm-name">${esc(aName)}</div>${aTitle ? `<div class="lm-title">${esc(aTitle)}</div>` : ''}</div>
        ${aStats.length ? `<div class="lm-stats">${aStats.map(s => `<div><b>${esc(s.value)}</b><span>${esc(s.label)}</span></div>`).join('')}</div>` : ''}
      </div>
    </div>
  </div>
</div></section>
<style>${LM_CSS}
.pp-req{background:rgba(232,93,42,.14)!important;color:#9a360c!important}
.lm-pick{display:flex;gap:18px;flex-wrap:wrap;margin:4px 0 12px;font-size:.92rem;color:#1a1f2e}
.lm-pick label{display:flex;align-items:center;gap:7px;cursor:pointer}
.lm-pick input{width:16px;height:16px;accent-color:#C2410C}
</style>
<script>
(function(){
  var box=document.querySelector('[data-req]'); if(!box) return;
  var P=${JSON.stringify(payload).replace(/</g, '\\u003c')};
  var input=box.querySelector('[data-req-email]'), btn=box.querySelector('[data-req-go]'), out=box.querySelector('[data-req-out]');
  btn.addEventListener('click', function(){
    var email=(input.value||'').trim(), c=box.querySelector('[data-req-cma]').checked, d=box.querySelector('[data-req-disc]').checked;
    var nmEl=box.querySelector('[data-req-name]'), name=((nmEl&&nmEl.value)||'').trim();
    if(name.length<2){ nmEl.style.borderColor='#a8431f'; nmEl.focus(); out.hidden=false; out.textContent='Please add your name.'; return; }
    if(!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email)){ input.style.borderColor='#a8431f'; return; }
    if(!c && !d){ out.hidden=false; out.textContent='Choose at least one document.'; return; }
    btn.disabled=true; btn.textContent='One moment\\u2026';
    if(window.cmTrack) try{ cmTrack('cta_click',{cta:'listing:request_reports',mls:P.mls}); }catch(e){}
    fetch('${SUPABASE_URL}/functions/v1/listing-report-request',{method:'POST',
      headers:{'apikey':'${SUPABASE_ANON_KEY}','Authorization':'Bearer ${SUPABASE_ANON_KEY}','Content-Type':'application/json'},
      body:JSON.stringify(Object.assign({mode:'request',market_slug:${JSON.stringify(M.slug)},name:name,email:email,want_cma:c,want_disclosure:d},P))})
    .then(function(r){return r.json();}).then(function(j){
      if(j&&j.ok){
        /* What happens next (Tim, 26 Sep 2026): the Comp Report within 24 hours; the disclosures requested now. */
        var first=(name.split(' ')[0]||'').replace(/</g,'&lt;');
        box.innerHTML='<div class="lm-done"><div class="lm-done-k">Request received</div>'+
          '<p><b>Thanks'+(first?', '+first:'')+'.</b> Here is what happens next:</p>'+
          (c?'<p class="lm-done-i"><span>\u2713</span><span><b>Your Comp Report will be delivered within 24 hours</b> to '+email.replace(/</g,'&lt;')+'.</span></p>':'')+
          (d?'<p class="lm-done-i"><span>\u2713</span><span><b>The disclosure package has been requested</b> from the listing agent for review. The review follows as soon as it arrives.</span></p>':'')+
          '<p class="lm-done-n">A confirmation is in your inbox now.</p></div>';
      } else { btn.disabled=false; btn.textContent='Try again'; out.hidden=false; out.textContent='That did not go through ('+((j&&j.error)||'error')+'). Please try again.'; }
    }).catch(function(){ btn.disabled=false; btn.textContent='Try again'; out.hidden=false; out.textContent='Network hiccup \\u2014 please try again.'; });
  });
})();
</script>`;
}


/* ---------------------------------------------------------------------------
   /listing/{mls}  - the City Markets listing page, for condos (26 Sep 2026).
   Same structure as the city /for-sale/ page, with the one thing condos add:
   a condo lives IN a building, and buyers choose the condo, then the building.
   So the unit comes first, then its building - a card with the building's
   photo when it is one of ours, and the building intelligence, linking back.
   ------------------------------------------------------------------------- */
const CITY_FOOT_CACHE = {};
async function cityFooterData(domain) {
  const c = CITY_FOOT_CACHE[domain];
  if (c && Date.now() - c.t < 3600e3) return c.v;
  let v = { buildings: [], hoods: [] };
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/offmarket_page_payload', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_market_domain: domain }),
    });
    if (r.ok) { const p = await r.json(); v = { buildings: (p.buildings || []).slice(0, 12), hoods: (p.hoods || []).slice(0, 12), totals: p.totals }; }
  } catch (e) {}
  v.hubPages = !!(MARKETS[MARKET_BY_HOST[domain]] || {}).hubPages;
  CITY_FOOT_CACHE[domain] = { t: Date.now(), v };
  return v;
}

async function listingBuildingCard(slug) {
  if (!slug) return null;
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/buildings?slug=eq.' + encodeURIComponent(slug) +
      '&select=slug,display_name,canonical_address,hero_image_url,unit_count,year_built,neighborhood,map_hood,is_catalogued,published_at&limit=1', {
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY },
    });
    if (!r.ok) return null;
    const rows = await r.json();
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  } catch (e) { return null; }
}

function cityMortgageCalc(price) {
  var p = Math.round(price || 1000000);
  return '<div class="mz-card" style="max-width:none"><span class="eyebrow">Estimate the monthly payment</span>'
    + '<div class="mtg-grid">'
    + '<label>Home price<input id="mtgPrice" inputmode="numeric" value="$' + p.toLocaleString() + '"></label>'
    + '<label>Down payment<input id="mtgDown" value="20%"></label>'
    + '<label>Interest rate<input id="mtgRate" value="6.5%"></label>'
    + '<label>Term<select id="mtgTerm"><option value="30">30 years</option><option value="15">15 years</option></select></label>'
    + '</div>'
    + '<div class="mtg-out"><div class="mtg-big" id="mtgPay">&mdash;</div><div class="mtg-sub" id="mtgSub">Principal &amp; interest &middot; estimate only, not a loan offer.</div></div>'
    + '</div>'
    + '<script>(function(){'
    + 'function num(v){return parseFloat((""+v).replace(/[^0-9.]/g,""))||0;}'
    + 'function fmt(x){return "$"+Math.round(x).toLocaleString();}'
    + 'function calc(){'
    + 'var price=num(document.getElementById("mtgPrice").value);'
    + 'var dpRaw=num(document.getElementById("mtgDown").value);'
    + 'var down=dpRaw<=100?price*dpRaw/100:dpRaw;'
    + 'var P=Math.max(0,price-down);'
    + 'var r=num(document.getElementById("mtgRate").value)/100/12;'
    + 'var nM=(num(document.getElementById("mtgTerm").value)||30)*12;'
    + 'var M=r>0?P*r*Math.pow(1+r,nM)/(Math.pow(1+r,nM)-1):P/nM;'
    + 'document.getElementById("mtgPay").textContent=fmt(M)+"/mo";'
    + 'document.getElementById("mtgSub").textContent="Principal & interest on "+fmt(P)+" financed \\u00b7 estimate only";'
    + '}'
    + '["mtgPrice","mtgDown","mtgRate","mtgTerm"].forEach(function(id){var e=document.getElementById(id);if(e){e.addEventListener("input",calc);e.addEventListener("change",calc);}});'
    + 'calc();})();</script>';
}

/* Switched OFF 29 Sep 2026. Supabase bills every stored photo it resizes ($5 per 1,000 origin
   images after 100 a month): the listing strips sent 3,443 over the allowance in their first
   day. Photos are served as stored until thumbnails are made once, at rehost time, or by
   Cloudflare image resizing. Keep the call sites; only this function decides. */
function cmThumbUrl(u, w, h) {
  return u;
}

/* DOWNLOAD THE BROCHURE (Tim, 27 Oct 2026). Same generator as the city sites (assets/cm-brochure.js, kept identical in
   campbell-market and marketplace-app/public). The page's own facts go in as JSON; the PDF is drawn in the visitor's
   browser. "Condo Market SF" is swapped for the host's brand by applyMarketSwaps like the rest of the page. */
function condoBrochureButton(data) {
  const d = Object.assign({ market: { name: 'Condo Market SF' }, accent: '#d9772b',
    agent: { name: 'Tim McMullen', phone: '(415) 691-9272', email: 'tim@mcmullen.properties', brokerage: 'Tim McMullen, Broker, CA DRE #02016832' } }, data);
  const json = JSON.stringify(d).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, '');
  const id = 'bro' + Math.random().toString(36).slice(2, 8);
  return '<button type="button" class="btn btn-line" id="' + id + '" data-cta="brochure">Download the brochure (PDF)</button>' +
    /* account holders only (Tim, 27 Oct 2026): the site's own session (cm-auth-nav.js), else the account modal */
    '<script>(function(){var b=document.getElementById("' + id + '"),D=' + json + ';' +
    'var mem=function(){return new Promise(function(ok){var f=function(){try{window.CM.getSession().then(function(x){ok(!!x);},function(){ok(false);});}catch(e){ok(false);}};' +
    'if(window.CM)f();else window.addEventListener("cm-ready",f,{once:true});setTimeout(function(){ok(false);},5000);});};' +
    'var up=function(){window.dispatchEvent(new CustomEvent("openAuthModal",{detail:{mode:"signup"}}));};' +
    'function go(){CMBrochure.button(b,function(){return D;},{gate:mem,signup:up});}' +
    'if(window.CMBrochure)return go();var s=document.createElement("script");s.src="/assets/cm-brochure.js?v=3";s.onload=go;document.head.appendChild(s);})();</script>';
}
function renderListingCity(d, B, foot, reportsHtml) {
  const E = cityEsc;
  const money = (n) => (n == null ? '' : '$' + Math.round(n).toLocaleString('en-US'));
  const short = (n) => { if (n == null) return ''; if (n >= 1e6) return '$' + (n / 1e6).toFixed(2).replace(/0+$/, '').replace(/\.$/, '') + 'M'; return '$' + Math.round(n / 1000) + 'K'; };
  const num = (n) => Number(n).toLocaleString('en-US');
  const domain = 'sanfranciscocondomarket.com', region = 'San Francisco';
  const mls = String(d.mls || '');
  const price = d.price != null ? Number(d.price) : null;
  const beds = d.beds != null && d.beds !== '' ? Number(d.beds) : null;
  const baths = d.baths != null && d.baths !== '' ? Number(d.baths) : null;
  const sqft = d.sqft != null && d.sqft !== '' ? Number(d.sqft) : null;
  const ppsf = price != null && sqft ? Math.round(price / sqft) : null;
  const unit = d.unit ? String(d.unit) : '';
  const addr = String(d.address || '');
  const hood = d.neighborhood || (B && (B.map_hood || B.neighborhood)) || '';
  const bSlug = d.building_slug || '';
  const bName = d.building_name || (B && B.display_name) || '';
  const bOurs = !!(B && B.is_catalogued && B.published_at);
  const bUrl = (bSlug && bOurs) ? '/building/' + bSlug : '';   // an uncatalogued building has no page to link (S78)
  const year = d.year_built || (B && B.year_built) || null;
  const st = d.building_stats || {};
  const photos = Array.isArray(d.photos) ? d.photos.map((p) => p && p.url).filter(Boolean) : [];
  const cityName = d.city || region;   // the listing's own city, not the market's region (S26)
  const fullAddr = addr + (addr.indexOf(cityName) === -1 ? ', ' + cityName + ', CA' + (d.zip ? ' ' + d.zip : '') : '');
  const spec = [beds != null ? beds + ' bd' : '', baths != null ? baths + ' ba' : '', sqft ? num(sqft) + ' sf' : '', year ? 'built ' + year : ''].filter(Boolean).join(' &middot; ');
  const title = addr + (unit && addr.indexOf('#') === -1 ? ' #' + unit : '') + ' — Condo For Sale' + (bName ? ' in ' + bName : '') + ' | Condo Market SF';
  const desc = addr + ' is for sale' + (price != null ? ' at ' + money(price) : '') + (beds != null ? ' — ' + beds + ' bed' : '') + (baths != null ? ', ' + baths + ' bath' : '') +
    (sqft ? ', ' + num(sqft) + ' sq ft' : '') + (bName ? ' in ' + bName : '') + (hood ? ', ' + hood : '') + (hood && hood.indexOf(cityName) !== -1 ? '' : ', ' + cityName) + '. Every recorded sale in the building, free.';
  const canonical = 'https://www.' + domain + '/listing/' + encodeURIComponent(mls);
  const lat = d.lat != null ? Number(d.lat) : null, lng = d.lng != null ? Number(d.lng) : null;

  const gallery =
    '<div class="ld-gallery"><div class="ld-main" id="ldMain" title="' + (photos.length > 1 ? 'Click for next photo' : '') + '">' +
    (photos.length ? '<img id="ldImg" src="' + E(photos[0]) + '" alt="' + E(addr) + '" fetchpriority="high" onerror="this.remove()">'
      : (bOurs && B.hero_image_url ? '<img id="ldImg" src="' + E(B.hero_image_url) + '" alt="' + E(bName) + '" onerror="this.remove()"><span class="ld-bphoto">The building &middot; ' + E(bName) + '</span>'
        : '<div class="ld-nophoto">Photos coming soon</div>')) +
    (price != null ? '<span class="price-chip"><span class="dot"></span>' + short(price) + '</span>' : '') +
    (photos.length > 1 ? '<span class="ld-count" id="ldCount">1 / ' + photos.length + '</span>' +
      '<button type="button" class="ld-nav ld-prev" id="ldPrev" aria-label="Previous photo">&#8249;</button>' +
      '<button type="button" class="ld-nav ld-next" id="ldNext" aria-label="Next photo">&#8250;</button>' : '') +
    '</div></div>' +
    /* Thumbnails are the storage service's resized copy (~7 KB, not ~200 KB): twenty full-size photos
       requested at once is what left some thumbnails as bare labels. A failed thumb retries twice,
       then falls back to the full photo, then to a plain tile - never a broken image or its label. */
    (photos.length > 1 ? '<div class="ld-thumbs">' + photos.map((u, i) =>
      '<button type="button" class="' + (i === 0 ? 'on' : '') + '" aria-label="Photo ' + (i + 1) + '"><img loading="lazy" src="' + E(cmThumbUrl(u, 240, 160)) + '" data-full="' + E(u) + '" alt="" onerror="cmThumbRetry(this)"></button>').join('') + '</div>' +
      '<script>function cmThumbRetry(im){var n=+(im.getAttribute("data-try")||0)+1;im.setAttribute("data-try",n);' +
      'if(n<=2){setTimeout(function(){var u=im.src.replace(/([?&])r=\\d+/,"");im.src=u+(u.indexOf("?")<0?"?":"&")+"r="+n;},700*n);return;}' +
      'if(n===3&&im.getAttribute("data-full")){im.src=im.getAttribute("data-full");return;}' +
      'im.onerror=null;im.style.visibility="hidden";if(im.parentNode)im.parentNode.style.background="#e0e5ed";}</script>' : '');

  const head =
    '<div class="ld-head"><div>' +
    '<div class="ld-price">' + (price != null ? short(price) : 'Price on request') + '</div>' +
    '<h1 class="ld-addr" style="font-weight:500;line-height:1.2">' + E(fullAddr) + '</h1>' +
    '<div class="ld-sub">' + spec + (bName ? ' &middot; in ' + (bUrl ? '<a href="' + bUrl + '">' + E(bName) + '</a>' : E(bName)) : '') + '</div>' +
    '</div><div class="ld-head-cta">' +
    '<button type="button" class="btn btn-gold" data-cm-offer-trigger data-building-slug="' + E(bSlug) + '" data-unit-label="' + E(unit) + '" data-suggested-price="' + (price != null ? price : '') + '" data-cta="listing:offer">Make an offer &rarr;</button>' +
    '<a class="btn btn-line" href="#tour">Tour this home</a>' +
    condoBrochureButton({ kind: 'For sale', title: addr + (unit && addr.indexOf('#') === -1 ? ' #' + unit : ''),
      sub: [bName, cityName + ', CA' + (d.zip ? ' ' + d.zip : '')].filter(Boolean).join(' \u00b7 '),
      price: price, priceLabel: price != null ? 'Asking price' : undefined,
      facts: [['Beds', beds], ['Baths', baths], ['Square feet', sqft ? num(sqft) : null], ['Built', d.year_built || null], ['Neighborhood', d.neighborhood || null]],
      photos: photos.slice(0, 4), body: d.listing_description || null,
      url: 'https://' + domain + '/listing/' + mls, filename: addr + ' brochure',
      courtesy: 'MLS #' + mls + '. Listing information from the MLS; the asking price is the seller\u2019s, set through the listing agent.' }) +
    '</div></div>';

  const specs = [];
  if (beds != null) specs.push([String(beds), 'Beds']);
  if (baths != null) specs.push([String(baths), 'Baths']);
  if (sqft) specs.push([num(sqft), 'Sq Ft']);
  if (unit) specs.push([E(unit), 'Unit']);
  if (year) specs.push([String(year), 'Built']);
  if (ppsf) specs.push([money(ppsf), 'Per Sq Ft']);
  const specband = specs.length ? '<div class="ld-specband">' + specs.map((s) => '<div><div class="sv">' + s[0] + '</div><div class="sl">' + s[1] + '</div></div>').join('') + '</div>' : '';

  /* THE BUILDING: the second thing a condo buyer weighs. The photo shows only for a
     building of ours; the intelligence shows whenever the listing sits in a building. */
  let building = '';
  if (bSlug) {
    const tiles = [];
    if (st.sold_12mo != null) tiles.push([num(st.sold_12mo), 'Sales, last 12 mo']);
    if (st.median_psf_12mo) tiles.push([money(st.median_psf_12mo), 'Median $/sq ft']);
    if (st.median_price_12mo) tiles.push([money(st.median_price_12mo), 'Median sale price']);
    const vs = (ppsf && st.median_psf_12mo) ? Math.round((ppsf / st.median_psf_12mo - 1) * 100) : null;
    building =
      '<section class="pg ld-bsec" id="building"><div class="wrap">' +
      '<div class="section-head"><span class="eyebrow">The building</span>' +
      '<h2>' + E(bName) + ' <em>by the numbers.</em></h2>' +
      '<p class="sub">A condo is bought twice: the unit, then the building it sits in. Here is the building behind this listing &mdash; its recorded sales, and what units in it trade for.</p></div>' +
      (bUrl ? '<a' : '<div') + ' class="bcard' + (bOurs && B.hero_image_url ? '' : ' bcard--noimg') + '"' + (bUrl ? ' href="' + bUrl + '" data-cta="listing:building_card"' : '') + '>' +
      (bOurs && B.hero_image_url ? '<div class="bcard-img"><img src="' + E(B.hero_image_url) + '" alt="' + E(bName) + ', ' + E(cityName) + '" loading="lazy" onerror="this.parentNode.remove()"></div>' : '') +
      '<div class="bcard-bd">' +
      '<span class="bcard-k">' + (hood ? E(hood) + (hood.indexOf(cityName) !== -1 ? '' : ' &middot; ' + E(cityName)) : E(cityName)) + '</span>' +
      '<div class="bcard-name">' + E(bName) + '</div>' +
      '<div class="bcard-meta">' + [B && B.unit_count ? num(B.unit_count) + ' homes' : '', (B && B.year_built) || year ? 'built ' + ((B && B.year_built) || year) : '', B && B.canonical_address && B.canonical_address !== bName ? E(B.canonical_address) : ''].filter(Boolean).join(' &middot; ') + '</div>' +
      (tiles.length ? '<div class="bcard-stats">' + tiles.map((t) => '<div><div class="sv">' + t[0] + '</div><div class="sl">' + t[1] + '</div></div>').join('') + '</div>' : '') +
      (vs != null ? '<p class="bcard-vs">This unit is asking <b>' + money(ppsf) + '/sq ft</b> &mdash; ' + (vs === 0 ? 'in line with' : Math.abs(vs) + '% ' + (vs > 0 ? 'above' : 'below')) + ' the building&rsquo;s median over the last twelve months (' + num(st.sold_12mo || 0) + ' sale' + (st.sold_12mo === 1 ? '' : 's') + ').</p>' : '') +
      (bUrl ? '<span class="bcard-go">See all sales &amp; trends at ' + E(bName) + ' &rarr;</span>' : '') +
      '</div>' + (bUrl ? '</a>' : '</div>') +
      '</div></section>';
  }

  const map = (lat != null && lng != null)
    ? '<section class="pg" style="padding-top:0"><div class="wrap"><div id="ldMap" style="height:340px;border-radius:14px;overflow:hidden;border:1px solid var(--line);background:#eef1f6"></div>' +
      '<p class="map-note">' + (bName ? 'The pin is ' + E(bName) + '. ' : '') + 'Location from public records. Not a survey, and not a representation of boundaries.</p></div></section>'
    : '';

  const remarkText = d.listing_description || '';
  const remark = remarkText ? '<div class="ld-remarks">&ldquo;' + E(remarkText.slice(0, 320)) + (remarkText.length > 320 ? '&hellip;' : '') + '&rdquo;<span class="src">Listing remarks (excerpt) &middot; via the MLS</span></div>' : '';
  const ctx = [];
  if (bUrl) ctx.push('<div class="tile"><div class="eyebrow" style="margin-bottom:6px">The building</div><h3 style="font-size:1.05rem;margin-bottom:6px"><a href="' + bUrl + '" style="color:var(--ivory)">' + E(bName) + ' &rarr;</a></h3><p style="font-size:.85rem;color:var(--slate)">Every recorded sale, price per foot against the neighborhood, and the HOA figures.</p></div>');
  if (hood) ctx.push('<div class="tile"><div class="eyebrow" style="margin-bottom:6px">The neighborhood</div><h3 style="font-size:1.05rem;margin-bottom:6px"><a href="/neighborhood/' + citySlug(hood) + '" style="color:var(--ivory)">' + E(hood) + ' &rarr;</a></h3><p style="font-size:.85rem;color:var(--slate)">Every condo building in ' + E(hood) + ', with recorded sales and prices per foot.</p></div>');
  const context = '<section class="pg" style="padding-top:0"><div class="wrap">' + remark +
    (ctx.length ? '<div class="ld-context">' + ctx.join('') + '</div>' : '') +
    '<p class="map-note">Listing data deemed reliable but not guaranteed. Buyers should verify all information independently. The listing agent and brokerage of record represent the seller; Condo Market SF is not the listing brokerage unless stated. MLS# ' + E(mls) + '.</p>' +
    '</div></section>';

  const ICO_DOC = "<svg width='22' height='22' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z'/><polyline points='14 2 14 8 20 8'/><line x1='9' y1='13' x2='15' y2='13'/><line x1='9' y1='17' x2='15' y2='17'/></svg>";
  const ICO_CHART = "<svg width='22' height='22' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><line x1='18' y1='20' x2='18' y2='10'/><line x1='12' y1='20' x2='12' y2='4'/><line x1='6' y1='20' x2='6' y2='14'/></svg>";
  const card = (ico, t, lead, list, label, href, cta) => '<div class="feat-card"><div class="feat-ico">' + ico + '</div><h3>' + t + '</h3><p>' + lead + '</p><ul class="feat-list">' +
    list.map((li) => '<li>' + li + '</li>').join('') + '</ul><a class="btn btn-gold" href="' + href + '" data-cta="' + cta + '">' + label + ' &rarr;</a></div>';
  const app = 'https://app.' + domain;
  const edge = '<section class="pg"><div class="wrap"><div class="section-head"><span class="eyebrow">Before you make an offer</span>' +
    '<h2>Get the edge <em>before you write.</em></h2><p class="sub">See how this asking price compares with recorded sales in the building, and what the disclosures say.</p></div>' +
    '<div class="feat-grid">' +
    card(ICO_DOC, 'Disclosure review from Tim', 'Send Tim this listing and get a personal read within 24 hours &mdash; the fine print that matters, before you write.',
      ['A plain-English cheat sheet: HOA dues, reserves, special assessments, litigation', 'A Comp Report: the asking price next to recorded sales in the building', 'What a compelling, winning offer looks like here'],
      'Request a disclosure review', app + '/for-sale', 'listing:request_review') +
    card(ICO_CHART, 'AI property review', 'Pick the recorded sales you would compare this unit with, add the inspection and the HOA documents, and Claude reviews the facts and the arithmetic. It never states what the unit is worth.',
      ['Every recent sale in the building and nearby to choose from, with the arithmetic shown', 'The findings by system, the open questions, the costs with their caveats', 'Free &mdash; saved to your account, and Tim is one tap away for the number'],
      'Review this unit', app + '/review/new', 'listing:build_cma') +
    '</div><p style="font-size:.8rem;color:#5d6575;margin-top:14px">An automated valuation and a broker&rsquo;s opinion of value are different things &mdash; <a href="/how-it-works/valuations/" style="color:inherit">the difference, explained</a>.</p></div></section>';

  const mortgage = price != null ? '<section class="pg"><div class="wrap"><div class="section-head"><span class="eyebrow">Run the numbers</span>' +
    '<h2>What would this cost <em>per month?</em></h2><p class="sub">A quick estimate on this home&rsquo;s asking price. Adjust the down payment, rate, and term to see your payment move. HOA dues are extra.</p></div>' +
    cityMortgageCalc(price) + '</div></section>' : '';

  /* Touring: the same two routes as the building page's "Talk it through with Tim" card - the
     booking calendar, or an email that records a tour_request lead with this listing's context. */
  const CAL_URL = 'https://calendar.google.com/calendar/appointments/schedules/AcZssZ3Ro-mJuYsbPWaLPZXUTo6gEa9qxdTVMpdX1E88E529PAUTuDC2CXdwNgjQrDsOJGo8IZRD8og5?gv=true';
  const tour = '<section class="pg" id="tour"><div class="wrap"><div class="section-head"><span class="eyebrow">Book time with Tim</span>' +
    '<h2>Tour it, or talk it <em>through.</em></h2><p class="sub">A private showing, a second opinion on the price, or a walk through the building&rsquo;s HOA documents.</p></div>' +
    '<div class="mz-card" style="max-width:none;padding:26px 24px;text-align:center">' +
    '<button type="button" class="btn btn-gold" id="ldCalOpen" style="display:inline-block;padding:15px 34px;font-size:1.02rem" data-cta="listing:book_showing">Book a time &rarr;</button>' +
    '<form id="ldTourForm" style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin:16px auto 0;max-width:460px">' +
    '<input type="email" required placeholder="&hellip;or leave your email" aria-label="Your email" style="flex:1 1 220px;padding:12px 14px;border:1px solid var(--line);border-radius:10px;font:inherit;background:#fff;color:var(--ink)">' +
    '<button type="submit" class="btn btn-line" style="padding:12px 20px">Request a showing</button></form>' +
    '<p id="ldTourDone" hidden style="margin:12px 0 0;color:#2f6b40;font-weight:600">&#10003; Thanks &mdash; Tim will be in touch about a showing.</p>' +
    '<p style="font-size:.86rem;color:var(--slate);margin:14px auto 0;max-width:46ch;line-height:1.5">Every offer is personally reviewed by Tim before drafting. A valid offer needs lender pre-approval and proof of funds, uploaded securely during the offer flow.</p>' +
    '<div id="ldCalWrap" hidden style="margin-top:18px"><iframe data-src="' + CAL_URL + '" style="border:0;width:100%;height:620px;border-radius:12px;background:#fff" title="Schedule with Tim"></iframe></div>' +
    '</div></div></section>' +
    '<script>(function(){var co=document.getElementById("ldCalOpen"),w=document.getElementById("ldCalWrap");' +
    'if(co&&w)co.addEventListener("click",function(){var f=w.querySelector("iframe");if(f&&!f.src)f.src=f.getAttribute("data-src");w.hidden=false;w.scrollIntoView({behavior:"smooth",block:"center"});});' +
    'var fm=document.getElementById("ldTourForm");if(!fm)return;fm.addEventListener("submit",function(e){e.preventDefault();' +
    'var em=fm.querySelector("input").value.trim(),bt=fm.querySelector("button");if(!em)return;bt.disabled=true;bt.textContent="Sending\u2026";' +
    'var AK="' + SUPABASE_ANON_KEY + '";' +
    'fetch("' + SUPABASE_URL + '/rest/v1/rpc/capture_lead",{method:"POST",headers:{"Content-Type":"application/json","apikey":AK,"Authorization":"Bearer "+AK},' +
    'body:JSON.stringify({p_email:em,p_building_slug:' + JSON.stringify(bSlug || null) + ',p_market_slug:' + JSON.stringify(d.market_slug || null) + ',p_intent:"tour_request",p_source:"listing_tour_form",' +
    'p_unit_label:' + JSON.stringify(unit || null) + ',p_message:' + JSON.stringify('Showing request for ' + addr + ' (MLS# ' + mls + ')').replace(/</g, '\\u003c') + '})})' +
    '.then(function(r){if(r.ok){fm.hidden=true;document.getElementById("ldTourDone").hidden=false;}else{bt.disabled=false;bt.textContent="Try again";}})' +
    '.catch(function(){bt.disabled=false;bt.textContent="Try again";});});})();</script>';

  const exit = '<section class="pg" style="padding-top:0"><div class="wrap"><div class="tile" style="padding:20px 22px"><div class="eyebrow" style="margin-bottom:6px">The market</div>' +
    '<h3 style="font-size:1.1rem;margin-bottom:6px"><a href="/active-listings/" style="color:var(--ivory)">All San Francisco condos for sale &rarr;</a></h3>' +
    '<p style="font-size:.86rem;color:var(--slate)">Every condo on the market in San Francisco, and <a href="/off-market/">the off-market prices</a> owners have named.</p></div></div></section>';

  const jsonLd = { '@context': 'https://schema.org', '@type': 'RealEstateListing', name: addr, url: canonical,
    description: d.descriptor || undefined,
    address: { '@type': 'PostalAddress', streetAddress: addr, addressLocality: d.city || region, postalCode: d.zip || undefined, addressRegion: 'CA', addressCountry: 'US' },
    geo: lat != null && lng != null ? { '@type': 'GeoCoordinates', latitude: lat, longitude: lng } : undefined,
    offers: price != null ? { '@type': 'Offer', price: price, priceCurrency: 'USD', availability: 'https://schema.org/InStock' } : undefined };

  const css = '<style>' +
    '.ld-main{position:relative}.ld-main img{width:100%;height:100%;object-fit:cover;display:block}' +
    '.ld-count{position:absolute;right:14px;bottom:14px;background:rgba(18,21,29,.72);color:#ece7db;font:500 .72rem "JetBrains Mono",monospace;padding:5px 10px;border-radius:999px}' +
    '.ld-bphoto{position:absolute;left:14px;top:14px;background:rgba(18,21,29,.72);color:#ece7db;font:500 .68rem "JetBrains Mono",monospace;letter-spacing:.08em;text-transform:uppercase;padding:6px 11px;border-radius:999px}' +
    '.ld-sub a{color:var(--apricot);text-decoration:none;border-bottom:1px solid rgba(194,65,12,.35)}' +
    '.bcard{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);background:var(--card);border:1px solid var(--line);border-radius:18px;overflow:hidden;text-decoration:none;color:inherit;box-shadow:0 1px 2px rgba(26,31,46,.04),0 14px 36px rgba(26,31,46,.07);transition:transform .2s,box-shadow .2s}' +
    '.bcard:hover{transform:translateY(-2px);box-shadow:0 2px 4px rgba(26,31,46,.05),0 20px 44px rgba(26,31,46,.10)}' +
    '.bcard--noimg{grid-template-columns:1fr}' +
    '.bcard-img{position:relative;min-height:300px;background:#eef1f6}.bcard-img img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}' +
    '.bcard-bd{padding:30px 32px;display:flex;flex-direction:column;gap:10px}' +
    '.bcard-k{font-family:"JetBrains Mono",monospace;font-size:.66rem;letter-spacing:.14em;text-transform:uppercase;color:var(--apricot)}' +
    '.bcard-name{font-family:"Playfair Display",Georgia,serif;font-size:clamp(1.7rem,3vw,2.3rem);line-height:1.1;color:var(--ink)}' +
    '.bcard-meta{color:var(--slate);font-size:.92rem}' +
    '.bcard-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:10px 0 4px}' +
    '.bcard-stats>div{background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:14px 12px;text-align:center}' +
    '.bcard-stats .sv{font-family:"Playfair Display",Georgia,serif;font-size:1.45rem;color:var(--ink)}' +
    '.bcard-stats .sl{font-size:.74rem;color:var(--slate);margin-top:2px}' +
    '.bcard-vs{font-size:.9rem;color:var(--ink-dim,#4c5261);line-height:1.55;margin:4px 0 0}' +
    '.bcard-go{margin-top:auto;color:var(--apricot);font-weight:600;font-size:.95rem}' +
    '@media(max-width:760px){.bcard{grid-template-columns:1fr}.bcard-img{min-height:220px}.bcard-bd{padding:24px 22px}.bcard-stats .sv{font-size:1.2rem}}' +
    '</style>';

  const script = (lat != null && lng != null ? '<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>' +
    '<script>(function(){var el=document.getElementById("ldMap");if(!el||!window.L)return;' +
    'var m=L.map(el,{scrollWheelZoom:false}).setView([' + lat + ',' + lng + '],16);' +
    'var k=(document.querySelector(\'meta[name="carto-key"]\')||{}).content||"";' +
    'L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png"+(k&&k.indexOf("__")!==0?"?key="+encodeURIComponent(k):""),{attribution:"&copy; OpenStreetMap &copy; CARTO",subdomains:"abcd",maxZoom:19}).addTo(m);' +
    'L.circleMarker([' + lat + ',' + lng + '],{radius:10,color:"#9a3412",weight:2,fillColor:"#C2410C",fillOpacity:.9}).addTo(m)' + (bName ? '.bindTooltip(' + JSON.stringify(bName).replace(/</g, '\\u003c') + ',{permanent:false})' : '') + ';})();</script>' : '') +
    (photos.length > 1 ? '<script>(function(){var photos=' + JSON.stringify(photos).replace(/</g, '\\u003c') + ';' +
      'var main=document.getElementById("ldImg"),thumbs=document.querySelectorAll(".ld-thumbs button"),idx=0;' +
      'function show(i){if(!photos.length||!main)return;idx=(i+photos.length)%photos.length;main.src=photos[idx];' +
      'var c=document.getElementById("ldCount");if(c)c.textContent=(idx+1)+" / "+photos.length;' +
      'thumbs.forEach(function(b,bi){b.classList.toggle("on",bi===idx);});' +
      'var strip=document.querySelector(".ld-thumbs"),t=thumbs[idx];if(strip&&t)strip.scrollTo({left:t.offsetLeft-strip.clientWidth/2+t.clientWidth/2,behavior:"smooth"});}' +
      'thumbs.forEach(function(b,bi){b.addEventListener("click",function(){show(bi);});});' +
      'var mw=document.getElementById("ldMain");if(mw){mw.style.cursor="pointer";mw.addEventListener("click",function(){show(idx+1);});}' +
      'var pv=document.getElementById("ldPrev"),nx=document.getElementById("ldNext");' +
      'if(pv)pv.addEventListener("click",function(e){e.stopPropagation();show(idx-1);});' +
      'if(nx)nx.addEventListener("click",function(e){e.stopPropagation();show(idx+1);});' +
      'var sx=null;if(mw){mw.addEventListener("touchstart",function(e){sx=e.touches[0].clientX;},{passive:true});' +
      'mw.addEventListener("touchend",function(e){if(sx==null)return;var dx=e.changedTouches[0].clientX-sx;sx=null;if(Math.abs(dx)>40){e.preventDefault();show(idx+(dx<0?1:-1));}});}' +
      'document.addEventListener("keydown",function(e){if(e.target&&/input|select|textarea/i.test(e.target.tagName))return;if(e.key==="ArrowLeft")show(idx-1);if(e.key==="ArrowRight")show(idx+1);});' +
      '})();</script>' : '') +
    '<script type="module" src="/assets/cm-offer-modal.js?v=4"></script>\n' +
    '<script type="application/ld+json">' + JSON.stringify(jsonLd).replace(/</g, '\\u003c') + '</script>\n';

  const body =
    '<header class="page-hero" style="padding-bottom:26px"><div class="wrap">' +
    '<div class="crumbs"><a href="/">Condo Market SF</a> / <a href="/active-listings/">For sale</a>' + (bName && bUrl ? ' / <a href="' + bUrl + '">' + E(bName) + '</a>' : '') + '</div>' +
    '<span class="eyebrow"><span class="live-dot"></span>Active listing &middot; MLS# ' + E(mls) + ' &middot; Condo' + (unit ? ' &middot; Unit ' + E(unit) : '') + '</span>' +
    '</div></header>' +
    '<section class="pg" style="padding-top:6px"><div class="wrap">' + gallery + head + specband + '</div></section>' +
    building + (reportsHtml || '') + map + context + edge + mortgage + tour + exit;

  const leaflet = (lat != null && lng != null) ? '<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">\n' : '';
  const ogImg = photos[0] || (bOurs && B.hero_image_url) || '';
  return cityHead(title, desc, canonical, leaflet + css + (ogImg ? '<meta property="og:image" content="' + E(ogImg) + '">\n' : '')) +
    cityNav('forsale') + body + cityFooter(foot || {}) + cityTail(script);
}

/* ACTIVE LISTINGS - the City Markets page (campbell-market renderActiveListings), ported
   26 Sep 2026. Fed the condo platform's own active listings inline (every card has a live
   /listing/ page); each card names the building the unit is in. Recently sold reads the
   condo recorded sales (sold_listings_map_condo) and links to the building. */
function renderActiveListingsCity(M, AL, foot) {
  const mktDerived = () => ({ homes: M.homes });
  const title = `${M.city} Condos for Sale — Live Listings | ${M.name}`;
  const desc = `Every condo for sale in ${M.city} right now — available and pending, live from the MLS, refreshed twice daily, filterable by status, type, price, and bedrooms, each linked to its full home record.`;
  const clientJs = `
(function(){
  var SB='https://qinuukntpyulqjzndnho.supabase.co';
  var KEY='sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2';
  function num(n){return n==null?'':Number(n).toLocaleString('en-US');}
  function money(n){if(n==null)return '';if(n>=1e6){var s=(n/1e6).toFixed(2).replace(/0+$/,'').replace(/[.]$/,'');return '$'+s+'M';}return '$'+Math.round(n/1000)+'K';}
  function photoOf(l,size){
    return l.rehosted_url||null;
  }
  var ALL=[], RV={}, MAP=null, LAYER=null, SOLDLAYER=null, PINS={}, ACTIVE=null;
  var SOLD=[], SOLDON=false, SOLDMO=3;
  /* Bounds filtering. FITTING guards the programmatic fitBounds so it cannot
     trigger a moveend, re-filter, re-fit loop. */
  var BOUNDS=null, FITTING=false, FITTED=false;
  var F={type:'all',price:'all',beds:'all',stage:'all',minP:null,maxP:null,
         minSf:null,maxSf:null,minYr:null,maxYr:null,maxHoa:null,
         reviewedOnly:false,withPhotos:false,noPending:false};
  var SORT='reviewed_price';
  function isPend(l){ return l.status==='Pending'; }
  // Days in contract is a fact about the listing, not an opinion about it.
  function pendDays(l){
    if(!l.pending_since) return null;
    var d=Math.round((Date.now()-Date.parse(l.pending_since+'T00:00:00Z'))/86400000);
    return (d>=0&&d<400)?d:null;
  }
  function specsOf(l){
    var s=[];
    if(l.beds)s.push(l.beds+' bd');
    if(l.baths)s.push(l.baths+' ba');
    if(l.sqft)s.push(num(l.sqft)+' sf');
    if(l.year_built)s.push('built '+l.year_built);
    if(l.price&&l.sqft)s.push('$'+num(Math.round(l.price/l.sqft))+'/sf');
    return s.join(' \u00b7 ');
  }
  /* Two bubbles, one per report actually published: a Comp Report is never labelled
     a disclosure review. Either one lifts the home to the top of the list. */
  function rvBadges(rv){
    if(!rv) return '';
    return '<span class="rv-stack">'+(rv.cma?'<span class="rv-badge rv-cma">\u2713 Comp Report</span>':'')+
      (rv.sheet?'<span class="rv-badge">\u2713 Disclosures reviewed</span>':'')+'</span>';
  }
  function rvCta(rv){
    return rv.cma&&rv.sheet ? 'Get the free Comp Report + disclosure review' : (rv.cma ? 'Get the free Comp Report' : 'Get the free disclosure review');
  }
  function cardHtml(l,i){
    var img=photoOf(l,'640x400');
    var rv=RV[l.mls_number];
    var pend=isPend(l), pd=pend?pendDays(l):null;
    var domTxt = (l.dom==null) ? '' :
      (l.dom<=1 ? 'New today' : (l.dom<=7 ? l.dom+' days on market' : l.dom+' days on market'));
    var domBadge = l.featured ? '<span class="al-dom al-feat">Featured</span>'
      : (pend || !domTxt) ? ''
      : ('<span class="al-dom'+(l.dom<=7?' fresh':'')+'">'+domTxt+'</span>');
    var inner='<div class="ph al-cardphoto">'+domBadge+(img?('<img loading="lazy" onerror="this.parentNode.querySelector(\\'.price-chip\\')&&0;this.remove()" src="'+img+'" alt="'+l.address_raw+', ${M.city} CA">'):'')+
      '<span class="price-chip'+(pend?' pending':'')+'"><span class="dot"></span>'+money(l.price)+'</span>'+
      (pend?('<span class="pend-badge">Pending'+(pd!=null?(' \u00b7 '+pd+'d'):'')+'</span>'):'')+
      rvBadges(rv)+'</div>'+
      '<div class="bd"><div class="ad">'+l.address_raw+'</div>'+(l.building?'<div class="al-bldg">in '+l.building+'</div>':'')+
      '<div class="sp">'+specsOf(l)+(pend?(' \u00b7 in contract'+(pd!=null?(' '+pd+'d'):'')):'')+'</div>'+
      (rv?'<div class="tr rv-cta" data-cta="grid:reviewed_card">'+rvCta(rv)+' \u2192</div>':'<div class="tr">View listing \u2192</div>')+'</div>';
    var href=l.fturl ? l.fturl : '/listing/'+l.mls_number+''+(rv?'#reviewed':'');
    return '<a data-mls="'+l.mls_number+'" class="listing-card'+(rv?' listing-card--rv':'')+(pend?' listing-card--pend':'')+'" style="animation-delay:'+Math.min(i*60,420)+'ms" href="'+href+'">'+inner+'</a>';
  }
  function spotlightHtml(l){
    var img=photoOf(l,'900x600');
    var rv=RV[l.mls_number];
    return '<a class="al-spot'+(rv?' listing-card--rv':'')+'" href="'+(l.fturl?l.fturl:'/listing/'+l.mls_number+''+(rv?'#reviewed':''))+'">'+
      '<div class="ph">'+(img?('<img src="'+img+'" alt="'+l.address_raw+', ${M.city} CA">'):'')+
      rvBadges(rv)+'</div>'+
      '<div class="bd"><div class="fk">\u25cf '+(l.featured?'Featured listing':'Featured \u00b7 highest ask in ${M.city}')+'</div>'+
      '<div class="pr">'+money(l.price)+'</div>'+
      '<div class="ad">'+l.address_raw+', ${M.city}</div>'+
      '<div class="sp">'+specsOf(l)+'</div>'+
      '<div class="ctas"><span class="btn btn-gold">View listing \u2192</span>'+
      (rv?'<span class="btn rv-btn">'+rvCta(rv).replace('Get the free','Free')+' \u2192</span>':'')+'</div>'+
      '</div></a>';
  }
  function current(){
    var rows=ALL.filter(function(l){
      if(F.type!=='all'){
        var t=(l.prop_type||'').toLowerCase();
        if(F.type==='house'   && t.indexOf('single')<0) return false;
        if(F.type==='condo'   && t.indexOf('condo')<0) return false;
        if(F.type==='town'    && t.indexOf('town')<0) return false;
        if(F.type==='multi'   && t.indexOf('multi')<0) return false;
      }
      if(F.stage==='available' && isPend(l)) return false;
      if(F.stage==='pending'  && !isPend(l)) return false;
      if(F.noPending && isPend(l)) return false;
      if(F.beds!=='all' && (l.beds||0) < Number(F.beds)) return false;
      if(F.minP!=null && (l.price||0) < F.minP) return false;
      if(F.maxP!=null && (l.price||0) > F.maxP) return false;
      if(F.minSf!=null && (l.sqft||0) < F.minSf) return false;
      if(F.maxSf!=null && (l.sqft||0) > F.maxSf) return false;
      if(F.minYr!=null && (l.year_built||0) < F.minYr) return false;
      if(F.maxYr!=null && (l.year_built||0) > F.maxYr) return false;
      if(F.reviewedOnly && !(l.reviewed||l.has_cma)) return false;
      if(F.withPhotos && !(l.photos>0||l.rehosted_url)) return false;
      return true;
    });
    /* Only what is on the map, the way every search map behaves. Listings with
       no coordinates cannot be in view and are excluded while a viewport is
       set — the count line says how many those are. */
    if(BOUNDS){
      rows = rows.filter(function(l){
        return l.featured || (l.lat!=null && l.lng!=null && BOUNDS.contains([l.lat,l.lng]));
      });
    }
    rows.sort(function(a,b){
      if(!!a.featured!==!!b.featured) return a.featured?-1:1;
      /* Default: disclosures reviewed first, then price high to low. The
         reviewed ones are the whole point of the platform, so they lead. */
      if(SORT==='reviewed_price'){
        /* both reports lead, then either one, then price */
        var ar=(a.reviewed?1:0)+(a.has_cma?1:0), br=(b.reviewed?1:0)+(b.has_cma?1:0);
        if(ar!==br) return br-ar;
        return (b.price||0)-(a.price||0);
      }
      if(SORT==='price_asc')  return (a.price||0)-(b.price||0);
      if(SORT==='price_desc') return (b.price||0)-(a.price||0);
      if(SORT==='dom_asc')    return (a.dom||0)-(b.dom||0);
      if(SORT==='dom_desc')   return (b.dom||0)-(a.dom||0);
      if(SORT==='sqft_desc')  return (b.sqft||0)-(a.sqft||0);
      if(SORT==='ppsf_desc')  return ((b.price&&b.sqft)?b.price/b.sqft:0)-((a.price&&a.sqft)?a.price/a.sqft:0);
      if(SORT==='ppsf_asc')   return ((a.price&&a.sqft)?a.price/a.sqft:1e9)-((b.price&&b.sqft)?b.price/b.sqft:1e9);
      return (b.price||0)-(a.price||0);
    });
    return rows;
  }

  /* ---------- map ---------- */
  function pinLabel(l){
    if(l.price==null) return '\u2014';
    if(l.price>=1e6){var v=(l.price/1e6).toFixed(2).replace(/0+$/,'').replace(/[.]$/,'');return '$'+v+'M';}
    return '$'+Math.round(l.price/1000)+'K';
  }
  function ensureMap(cb){
    if(window.L&&window.L.map){cb();return;}
    if(!document.querySelector('link[href*="leaflet.min.css"]')){
      var lk=document.createElement('link');lk.rel='stylesheet';
      lk.href='https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css';
      document.head.appendChild(lk);
    }
    var sc=document.createElement('script');
    sc.src='https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js';
    sc.onload=cb;document.head.appendChild(sc);
  }
  function drawMap(rows){
    var el=document.getElementById('alMap'); if(!el) return;
    ensureMap(function(){
      if(!MAP){
        MAP=window.L.map(el,{zoomControl:true,scrollWheelZoom:true,preferCanvas:false})
              .setView([${M.center[0]},${M.center[1]}],13.2);
        window.L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png?key=__CARTO_KEY__',
          {maxZoom:19,attribution:'\u00a9 OpenStreetMap \u00a9 CARTO'}).addTo(MAP);
        /* Pan or zoom re-filters the feed. Guarded so our own fitBounds does
           not bounce it. */
        MAP.on('moveend zoomend', function(){
          if(FITTING) return;
          BOUNDS = MAP.getBounds();
          render();
        });
      }
      if(LAYER) MAP.removeLayer(LAYER);
      LAYER=window.L.layerGroup().addTo(MAP); PINS={};
      var pts=[];
      rows.forEach(function(l){
        if(l.lat==null||l.lng==null) return;
        var cls='al-pin'+(l.reviewed||l.has_cma?' rv':'')+(isPend(l)?' pend':'');
        var mk=window.L.marker([l.lat,l.lng],{icon:window.L.divIcon({
          className:'al-pinwrap', html:'<span class="'+cls+'">'+pinLabel(l)+'</span>',
          iconSize:null, iconAnchor:[26,13]})});
        mk.on('click',function(){ focusCard(l.mls_number); });
        mk.addTo(LAYER); PINS[l.mls_number]=mk; pts.push([l.lat,l.lng]);
      });
      /* Fit to what is actually shown, so filtering re-frames the map. */
      if(pts.length && !FITTED){
        FITTING=true; FITTED=true;
        MAP.fitBounds(pts,{padding:[38,38],maxZoom:16});
        setTimeout(function(){ FITTING=false; BOUNDS=MAP.getBounds(); render(); }, 260);
      }
      if(SOLDON) drawSold();
      var miss=rows.length-pts.length;
      var nm=document.getElementById('alNoMap');
      if(nm) nm.textContent = miss ? (miss+' of '+rows.length+' not on the map \u00b7 no coordinates on record') : '';
    });
  }
  function focusCard(mls){
    var card=document.querySelector('[data-mls="'+mls+'"]');
    if(card){ card.scrollIntoView({behavior:'smooth',block:'center'});
      card.style.outline='2px solid var(--apricot)';
      setTimeout(function(){card.style.outline='';},1600); }
    highlight(mls);
  }
  function highlight(mls){
    if(ACTIVE&&PINS[ACTIVE]){var p=PINS[ACTIVE].getElement();if(p){var q=p.querySelector('.al-pin');if(q)q.classList.remove('on');}}
    ACTIVE=mls;
    if(PINS[mls]){var e=PINS[mls].getElement();if(e){var t=e.querySelector('.al-pin');if(t)t.classList.add('on');}}
  }


  /* If a listing is live on the Exchange, show it blurred rather than a bare
     CTA — a real property beats a promise. If none is, the CTA stands alone
     and claims nothing that is not there. */
  (function(){
    var slot=document.getElementById('alIxSlot'); if(!slot) return;
    fetch(SB+'/rest/v1/rpc/exchange_public_teaser',{method:'POST',
      headers:{'apikey':KEY,'Authorization':'Bearer '+KEY,'Content-Type':'application/json'},
      body:JSON.stringify({p_market_id:${M.id}})})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(d){
        var rows=(d&&d.listings)||[];
        if(!rows.length) return;
        var l=rows[0];
        var spec=[l.beds?l.beds+' bd':null,l.baths?l.baths+' ba':null,
                  l.sqft?Number(l.sqft).toLocaleString('en-US')+' sf':null].filter(Boolean).join(' \u00b7 ');
        var el=document.createElement('a');
        el.className='al-ixcard'; el.style.display='block'; el.style.textDecoration='none';
        el.href='/investor-exchange/';
        el.setAttribute('data-cta','forsale:exchange_card');
        el.innerHTML='<div class="al-ixshot ph"></div><div class="al-ixbody">'
          +'<span class="al-ixtag">'+esc2(l.area||'')+' \u00b7 '+esc2(l.property_type||'')+'</span>'
          +'<div class="al-ixaddr">'+esc2(l.address||'')+'</div>'
          +'<div class="al-ixspec">'+spec+'</div>'
          +'<div class="al-ixlock"><span class="al-ixblur">$\u2588\u2588\u2588,\u2588\u2588\u2588</span>'
          +'<span class="al-ixtag">\uD83D\uDD12 Members</span></div></div>';
        slot.appendChild(el);
        if(rows.length>1){
          var more=document.createElement('div');
          more.className='al-ixtag'; more.style.marginTop='10px';
          more.textContent='and '+(rows.length-1)+' more available to investor accounts';
          slot.appendChild(more);
        }
        /* Cover photos live in a private bucket; sign the one we show. */
        if(l.cover){
          fetch(SB+'/storage/v1/object/sign/exchange-photos/'+encodeURI(l.cover),{
            method:'POST',headers:{'apikey':KEY,'Authorization':'Bearer '+KEY,'Content-Type':'application/json'},
            body:JSON.stringify({expiresIn:3600})})
            .then(function(r){return r.ok?r.json():null;}).then(function(x){
              if(!x||!x.signedURL) return;
              var sh=el.querySelector('.al-ixshot');
              sh.style.backgroundImage='url('+SB+'/storage/v1'+x.signedURL+')';
              sh.className='al-ixshot';
            }).catch(function(){});
        }
      }).catch(function(){});
  })();
  function esc2(t){ return String(t==null?'':t).replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }


  /* Recent sales on the same map. A distinct pin — slate, dashed — because a
     closed price and an asking price are different claims and must not read
     alike. */
  function drawSold(){
    if(!MAP||!window.L) return;
    if(SOLDLAYER){ MAP.removeLayer(SOLDLAYER); SOLDLAYER=null; }
    var note=document.getElementById('alSoldNote');
    if(!SOLDON){ if(note) note.textContent=''; return; }
    SOLDLAYER=window.L.layerGroup().addTo(MAP);
    var shown=0;
    SOLD.forEach(function(x){
      if(x.lat==null||x.lng==null) return;
      var mk=window.L.marker([x.lat,x.lng],{icon:window.L.divIcon({
        className:'al-pinwrap',
        html:'<span class="al-pin sold">'+pinLabel(x)+'</span>',
        iconSize:null, iconAnchor:[26,13]})});
      mk.bindPopup('<b>'+String(x.addr||'').replace(/</g,'&lt;')+'</b><br>'
        +'Sold '+pinLabel(x)+(x.psf?' \u00b7 $'+x.psf+'/sf':'')+'<br>'
        +new Date(x.sold_on+'T12:00:00').toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric'}));
      mk.addTo(SOLDLAYER); shown++;
    });
    if(note) note.textContent = shown+' sold in the last '+SOLDMO+(SOLDMO===1?' month':' months')
      + (SOLD.length>shown ? ' \u00b7 '+(SOLD.length-shown)+' without coordinates' : '');
  }
  function loadSold(){
    var note=document.getElementById('alSoldNote');
    if(note) note.textContent='Loading sales\u2026';
    fetch('${SUPABASE_URL}/rest/v1/rpc/sold_listings_map_condo',{method:'POST',
      headers:{'apikey':'${SUPABASE_ANON_KEY}','Authorization':'Bearer ${SUPABASE_ANON_KEY}','Content-Type':'application/json'},
      body:JSON.stringify({p_market_domain:'${M.domain}',p_months:SOLDMO})})
      .then(function(r){return r.ok?r.json():[];})
      .then(function(rows){ SOLD=rows||[]; drawSold(); render(); })
      .catch(function(){ SOLD=[]; if(note) note.textContent='Could not load recent sales.'; });
  }


  /* A sold card is a different object from a listing: the price is a closed
     price, there is no days-on-market, and there is nothing to enquire about.
     Rendering it through cardHtml would dress a sale up as an opportunity. */
  function soldCardHtml(x){
    var img = x.photo ? '<img src="'+x.photo+'" alt="" loading="lazy">' : '';
    var when = new Date(x.sold_on+'T12:00:00')
      .toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
    var facts = [x.beds?x.beds+' bd':null, x.baths?x.baths+' ba':null,
                 x.sqft?Number(x.sqft).toLocaleString('en-US')+' sf':null,
                 x.year?'built '+x.year:null,
                 x.psf?'$'+Number(x.psf).toLocaleString('en-US')+'/sf':null]
                .filter(Boolean).join(' \u00b7 ');
    var href = x.slug ? '/building/'+x.slug : '#';
    return '<a class="listing-card listing-card--sold" href="'+href+'" data-mls="'+(x.mls||'')+'">'
      +'<div class="ph al-cardphoto">'
        +'<span class="al-dom sold">Sold '+when+'</span>'+img
        +'<span class="al-soldprice">'+money(x.price)+'</span>'
      +'</div>'
      +'<div class="bd"><h3>'+esc2(String(x.addr||'').split(',')[0])+'</h3>'
      +'<p class="meta">'+facts+'</p>'
      +'<span class="go">See the record \u2192</span></div></a>';
  }


  /* Price: commas as you type, and a two-handle slider bound to the same
     values. 300000 and 3000000 are indistinguishable at a glance without them. */
  function commafy(el){
    var digits=(el.value||'').replace(/\D/g,'');
    el.value = digits ? Number(digits).toLocaleString('en-US') : '';
  }
  function priceOf(id){
    var el=document.getElementById(id); if(!el) return null;
    var d=(el.value||'').replace(/\D/g,'');
    return d ? Number(d) : null;
  }
  function wirePrice(){
    var lo=document.getElementById('pLo'), hi=document.getElementById('pHi'),
        fill=document.getElementById('pFill'),
        minI=document.getElementById('fMinP'), maxI=document.getElementById('fMaxP');
    if(!lo||!hi) return;
    var LOW=Number(lo.min), HIGH=Number(lo.max), SPAN=HIGH-LOW;
    function paint(){
      var a=Number(lo.value), b=Number(hi.value);
      fill.style.left=((a-LOW)/SPAN*100)+'%';
      fill.style.width=((b-a)/SPAN*100)+'%';
    }
    function fromSlider(){
      /* handles may not cross */
      if(Number(lo.value) > Number(hi.value)-Number(lo.step)) lo.value=Number(hi.value)-Number(lo.step);
      if(Number(hi.value) < Number(lo.value)+Number(lo.step)) hi.value=Number(lo.value)+Number(lo.step);
      minI.value = Number(lo.value)===LOW ? '' : Number(lo.value).toLocaleString('en-US');
      maxI.value = Number(hi.value)===HIGH ? '' : Number(hi.value).toLocaleString('en-US');
      paint();
    }
    function fromInputs(){
      var a=priceOf('fMinP'), b=priceOf('fMaxP');
      lo.value = a==null ? LOW : Math.min(Math.max(a,LOW),HIGH);
      hi.value = b==null ? HIGH : Math.max(Math.min(b,HIGH),LOW);
      paint();
    }
    lo.addEventListener('input',fromSlider);
    hi.addEventListener('input',fromSlider);
    [minI,maxI].forEach(function(el){
      el.addEventListener('input',function(){ commafy(el); fromInputs(); });
    });
    /* dragging is a filter change; applying on release keeps it responsive
       without re-rendering on every pixel */
    [lo,hi].forEach(function(el){
      el.addEventListener('change',function(){ readPanels(); markActive(); render(); });
    });
    paint();
  }

  function render(){
    var rows=current();
    Array.prototype.forEach.call(document.querySelectorAll('.al-count'),function(n){n.textContent = SOLDON ? SOLD.length : rows.length;});
    var np=0; for(var pi=0;pi<rows.length;pi++){ if(isPend(rows[pi])) np++; }
    Array.prototype.forEach.call(document.querySelectorAll('.al-what'),function(w){
      w.textContent = SOLDON ? 'recently sold in ' : 'condos for sale in ';
    });
    var offMap = BOUNDS ? ALL.filter(function(l){return l.lat==null||l.lng==null;}).length : 0;
    var rc=document.getElementById('alResult');
    if(rc)rc.innerHTML = SOLDON
      ? ('<b>'+SOLD.length+'</b> recorded sales')
      : ('<b>'+rows.length+'</b> of '+ALL.length+(BOUNDS?' in this view':' listings')
         +(np?(' \u00b7 '+np+' pending'):'')
         +(offMap?(' \u00b7 '+offMap+' unmapped'):''));
    var spot=document.getElementById('alSpot');
    var grid=document.getElementById('alGrid');
    var noFilters=(F.type==='all'&&F.price==='all'&&F.beds==='all'&&SORT==='price_desc');
    if(!rows.length){
      spot.innerHTML='';
      if(BOUNDS && ALL.length){
        grid.innerHTML='<div class="filter-empty">Nothing in this part of the map. '
          +'<button class="al-zoomout" id="alZoomOut">Zoom out to see more &rarr;</button></div>';
        var zo=document.getElementById('alZoomOut');
        if(zo) zo.addEventListener('click',function(){ if(MAP) MAP.zoomOut(2); });
        drawMap(rows); return;
      }
      grid.innerHTML='<div class="filter-empty">No listings match those filters right now \u2014 which is exactly why Make Me Move exists. <a href="/make-me-move/" style="color:var(--apricot)" data-cta="owner:make_me_move">Name your number \u2192</a></div>';
      return;
    }
    if(noFilters && rows.length>3){
      var hero=null;
      for(var si=0;si<rows.length;si++){ if(!isPend(rows[si])){ hero=rows[si]; break; } }
      if(hero){
        spot.innerHTML=spotlightHtml(hero);
        grid.innerHTML=rows.filter(function(r){return r!==hero;}).map(cardHtml).join('');
      } else {
        spot.innerHTML='';
        grid.innerHTML=rows.map(cardHtml).join('');
      }
    } else {
      spot.innerHTML='';
      grid.innerHTML=rows.map(cardHtml).join('');
    }
    /* Recently sold replaces the feed rather than appending to it — mixing
       closed prices into a for-sale list is how a buyer misreads one for the
       other. The map keeps both layers. */
    if(SOLDON){
      grid.innerHTML = SOLD.length
        ? SOLD.map(soldCardHtml).join('')
        : '<p class="al-empty">No recorded sales in that window.</p>';
    }
    drawMap(rows);
    /* Hovering a card lights its pin, the way every search map behaves. */
    Array.prototype.forEach.call(grid.querySelectorAll('[data-mls]'),function(c){
      c.addEventListener('mouseenter',function(){highlight(c.getAttribute('data-mls'));});
    });
  }
  function wireSeg(id,key){
    var el=document.getElementById(id); if(!el) return;
    el.addEventListener('click',function(e){
      if(e.target.tagName!=='BUTTON') return;
      Array.prototype.forEach.call(el.querySelectorAll('button'),function(b){b.classList.remove('on');});
      e.target.classList.add('on');
      F[key]=e.target.getAttribute('data-v');
      markActive(); render();
    });
  }
  function numOrNull(id){
    /* The price fields carry thousands separators now, so Number('3,000,000')
       would be NaN and the filter would silently do nothing. Strip first. */
    var v=(document.getElementById(id)||{}).value;
    if(v===''||v==null) return null;
    var d=String(v).replace(/[^0-9.]/g,'');
    if(d==='') return null;
    var n=Number(d); return isFinite(n)?n:null;
  }
  function readPanels(){
    F.minP=numOrNull('fMinP'); F.maxP=numOrNull('fMaxP');
    F.minSf=numOrNull('fMinSf'); F.maxSf=numOrNull('fMaxSf');
    F.minYr=numOrNull('fMinYr'); F.maxYr=numOrNull('fMaxYr');
    F.reviewedOnly=!!(document.getElementById('fReviewed')||{}).checked;
    F.withPhotos=!!(document.getElementById('fPhotos')||{}).checked;
    F.noPending=!!(document.getElementById('fNoPending')||{}).checked;
  }
  /* A filter button that looks untouched while filtering is the silent-state
     problem in miniature — mark the ones actually doing something. */
  function markActive(){
    function set(btn,on){var b=document.querySelector('[data-panel="'+btn+'"]'); if(b) b.classList.toggle('on',!!on);}
    set('pType', F.type!=='all');
    set('pPrice', F.minP!=null||F.maxP!=null);
    set('pBeds', F.beds!=='all');
    set('pStatus', F.stage!=='all');
    set('pMore', F.minSf!=null||F.maxSf!=null||F.minYr!=null||F.maxYr!=null||
                 F.reviewedOnly||F.withPhotos||F.noPending);
  }
  function closePanels(){
    Array.prototype.forEach.call(document.querySelectorAll('.al-panel'),function(p){p.classList.remove('open');});
  }
  function wireDropdowns(){
    Array.prototype.forEach.call(document.querySelectorAll('[data-panel]'),function(b){
      b.addEventListener('click',function(e){
        e.stopPropagation();
        var id=b.getAttribute('data-panel');
        var p=document.getElementById(id);
        var wasOpen=p.classList.contains('open');
        closePanels();
        if(!wasOpen) p.classList.add('open');
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.al-panel'),function(p){
      p.addEventListener('click',function(e){ e.stopPropagation(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-apply]'),function(b){
      b.addEventListener('click',function(){ readPanels(); markActive(); closePanels(); render(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-close]'),function(b){
      b.addEventListener('click',closePanels);
    });
    document.addEventListener('click',closePanels);
    var rs=document.getElementById('alReset');
    if(rs) rs.addEventListener('click',function(){
      F={type:'all',price:'all',beds:'all',stage:'all',minP:null,maxP:null,minSf:null,maxSf:null,
         minYr:null,maxYr:null,maxHoa:null,reviewedOnly:false,withPhotos:false,noPending:false};
      SORT='reviewed_price';
      ['fMinP','fMaxP','fMinSf','fMaxSf','fMinYr','fMaxYr'].forEach(function(id){
        var el=document.getElementById(id); if(el) el.value='';
      });
      ['fReviewed','fPhotos','fNoPending'].forEach(function(id){
        var el=document.getElementById(id); if(el) el.checked=false;
      });
      ['fType','fBeds','fStage'].forEach(function(id){
        var el=document.getElementById(id); if(!el) return;
        Array.prototype.forEach.call(el.querySelectorAll('button'),function(b,ix){
          b.classList.toggle('on', ix===0);
        });
      });
      var lo=document.getElementById('pLo'), hi=document.getElementById('pHi');
      if(lo) lo.value=lo.min; if(hi) hi.value=hi.max;
      var fill=document.getElementById('pFill');
      if(fill){ fill.style.left='0%'; fill.style.width='100%'; }
      var so=document.getElementById('alSort'); if(so) so.value='reviewed_price';
      markActive(); render();
    });
  }
  wireSeg('fType','type'); wireSeg('fBeds','beds'); wireSeg('fStage','stage'); wireDropdowns(); wirePrice();
  var sc=document.getElementById('alSold'), sm=document.getElementById('alSoldMo');
  if(sc) sc.addEventListener('change',function(){
    SOLDON=sc.checked;
    if(sm) sm.disabled=!SOLDON;
    if(SOLDON) loadSold(); else { drawSold(); render(); }
  });
  if(sm) sm.addEventListener('change',function(){ SOLDMO=Number(sm.value)||3; if(SOLDON) loadSold(); });
  document.getElementById('alSort').addEventListener('change',function(e){ SORT=e.target.value; render(); });
  Promise.resolve(window.__AL__||[])
    .then(function(rows){
      ALL=(rows||[]).map(function(x){
        return {mls_number:x.mls, address_raw:x.addr, property_slug:x.slug,
                price:x.price, beds:x.beds, baths:x.baths, sqft:x.sqft, lot_sqft:x.lot,
                year_built:x.year, prop_type:x.type, status:x.status,
                rehosted_url:x.photo, photos:x.photos,
                lat:x.lat, lng:x.lng, dom:x.dom, pending_days:x.pending_days,
                reviewed:!!x.reviewed, has_cma:!!x.has_cma, risk_level:x.risk,
                building:x.bldg, building_slug:x.bslug, featured:!!x.feat, fturl:x.furl||null};
      });
      ALL.forEach(function(l){ if(l.reviewed||l.has_cma) RV[l.mls_number]={risk_level:l.risk_level,sheet:l.reviewed,cma:l.has_cma}; });
      render();
    })
})();
`;
  const body = `

<style>
.listing-card--sold{border-color:rgba(90,107,140,.4)}
.listing-card--sold .go{color:#5a6b8c}
.al-dom.sold{background:#5a6b8c;color:#fff}
.al-soldprice{position:absolute;left:12px;bottom:12px;z-index:2;background:rgba(18,21,29,.9);
  color:#fff;border-radius:999px;padding:7px 15px;font-family:'Playfair Display',serif;font-size:1.16rem}
.al-empty{padding:34px 6px;color:var(--slate);font-size:.95rem}
.al-soldwrap{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.al-soldtoggle{display:flex;align-items:center;gap:7px;font-size:14px;font-weight:600;cursor:pointer;
  background:#fff;border:1px solid rgba(32,36,46,.2);border-radius:8px;padding:7px 13px}
.al-soldtoggle:hover{border-color:var(--apricot)}
.al-soldtoggle input{width:15px;height:15px;accent-color:#5a6b8c}
.al-soldmo{border:1px solid rgba(32,36,46,.2);border-radius:8px;padding:7px 11px;font:inherit;
  font-size:14px;background:#fff}
.al-soldmo:disabled{opacity:.42}
.al-pin.sold{background:#5a6b8c;color:#fff;border-style:dashed;border-color:rgba(255,255,255,.7)}
.al-soldnote{font-family:'JetBrains Mono',monospace;font-size:.6rem;letter-spacing:.1em;
  text-transform:uppercase;color:#5a6b8c;margin-top:6px}
.al-sec{border-top:1px solid var(--line);position:relative;z-index:2;background:var(--bg)}
.al-zoomout{background:none;border:0;color:var(--apricot);font:inherit;font-weight:600;
  text-decoration:underline;cursor:pointer;padding:0}
/* ---- mobile: map on top, card sheet below, as Zillow does ---- */
@media(max-width:1000px){
  .al-mapwrap{height:56vh}
  .al-listpane{border-radius:18px 18px 0 0;margin-top:-18px;position:relative;z-index:4;
    background:var(--bg);box-shadow:0 -8px 24px rgba(18,21,29,.12);padding-top:0}
  .al-listpane:before{content:'';display:block;width:44px;height:5px;border-radius:3px;
    background:rgba(32,36,46,.26);margin:10px auto 4px}
  .al-listhead{padding-top:10px}
  .al-listhead h1,.al-listhead h2{font-size:1.18rem}
  .al-sortrow{gap:8px}
  .al-soldwrap{width:100%}
  .al-sort{flex:1;min-width:0}
}
/* ---------- below the listings ---------- */
.al-below{border-top:1px solid var(--line);margin-top:34px;padding-top:30px}
.al-blk{border:1px solid var(--line);border-radius:16px;padding:26px;margin-bottom:16px;background:#fff}
.al-blk.dark{background:var(--chrome);color:var(--chrome-ink);border-color:rgba(236,231,219,.16)}
.al-blk .eyebrow{font-family:'JetBrains Mono',monospace;font-size:.56rem;letter-spacing:.16em;
  text-transform:uppercase;color:var(--apricot)}
.al-blk.dark .eyebrow{color:var(--apricot-soft)}
.al-blk h3{font-family:'Playfair Display',serif;font-size:1.5rem;margin:8px 0 8px;line-height:1.2}
.al-blk p{font-size:.94rem;line-height:1.7;margin:0;max-width:60ch;color:var(--slate)}
.al-blk.dark p{color:#b9c4d6}
.al-btn{display:inline-block;margin-top:18px;background:var(--apricot);color:#12151d;
  border-radius:999px;padding:11px 22px;font-weight:700;text-decoration:none;font-size:.92rem}
.al-btn.ghost{background:transparent;border:1px solid rgba(236,231,219,.4);color:var(--chrome-ink)}
.al-ixwhy{margin:16px 0 0;padding:0}
.al-ixwhy li{list-style:none;position:relative;padding-left:19px;margin-bottom:9px;
  font-size:.92rem;line-height:1.65;color:#b9c4d6;max-width:60ch}
.al-ixwhy li:before{content:'\\2192';position:absolute;left:0;color:var(--apricot-soft)}
.al-ixwhy b{color:var(--chrome-ink);font-weight:600}
.al-ixcard{border:1px solid rgba(236,231,219,.2);border-radius:14px;overflow:hidden;margin-top:18px;
  max-width:340px;cursor:pointer;background:rgba(236,231,219,.05)}
.al-ixshot{height:150px;background-size:cover;background-position:center;background:linear-gradient(135deg,rgba(217,154,78,.22),rgba(236,231,219,.05))}
.al-ixshot.ph{filter:blur(9px);transform:scale(1.06)}
.al-ixbody{padding:16px 18px}
.al-ixaddr{font-family:'Playfair Display',serif;font-size:1.12rem;color:var(--chrome-ink);margin-top:4px}
.al-ixspec{font-size:.84rem;color:rgba(236,231,219,.6);margin-top:4px}
.al-ixlock{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:14px;
  padding-top:12px;border-top:1px solid rgba(236,231,219,.14)}
.al-ixblur{font-family:'Playfair Display',serif;font-size:1.3rem;color:var(--apricot-soft);
  filter:blur(5px);user-select:none}
.al-ixtag{font-family:'JetBrains Mono',monospace;font-size:.54rem;letter-spacing:.14em;
  text-transform:uppercase;color:rgba(236,231,219,.6)}
.al-tools{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:14px;margin-top:20px}
.al-tool{border:1px solid var(--line);border-radius:12px;padding:16px 18px;text-decoration:none;display:block}
.al-tool:hover{border-color:var(--apricot)}
.al-tool b{display:block;font-family:'Playfair Display',serif;font-size:1.06rem;color:var(--ink)}
.al-tool span{display:block;font-size:.82rem;color:var(--slate);margin-top:3px}
/* ---------- for-sale: map + list, Zillow-shaped ---------- */
.al-shell{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);
  gap:0;height:calc(100vh - var(--nav-h));position:relative}
@media(max-width:1000px){.al-shell{grid-template-columns:1fr;height:auto}}
.al-mapwrap{position:sticky;top:var(--nav-h);height:calc(100vh - var(--nav-h));
  border-right:1px solid var(--chrome-line);background:#e4e8ef}
@media(max-width:1000px){.al-mapwrap{position:relative;top:0;height:56vh;border-right:0;
  border-bottom:1px solid var(--chrome-line)}}
#alMap{position:absolute;inset:0}
.al-listpane{overflow-y:auto;height:calc(100vh - var(--nav-h));padding:0 22px 40px}
@media(max-width:1000px){.al-listpane{height:auto;overflow:visible;padding:0 20px 40px}}
.al-listhead{position:sticky;top:0;background:var(--bg);padding:20px 0 14px;z-index:6;
  border-bottom:1px solid var(--line);box-shadow:0 6px 12px -10px rgba(0,0,0,.35)}
.al-listpane .listing-grid{margin-top:16px}
.al-listhead h1,.al-listhead h2{font-family:'Playfair Display',serif;font-size:1.35rem;line-height:1.2;margin:0;font-weight:500}
.al-listhead .n{font-family:'JetBrains Mono',monospace;font-size:.72rem;color:var(--slate);
  letter-spacing:.08em;margin-top:4px}
.al-sortrow{display:flex;align-items:center;justify-content:space-between;gap:12px;
  flex-wrap:wrap;margin-top:10px}

/* map pins */
.al-pin{background:#12151d;color:#fff;border-radius:999px;padding:5px 11px;font-weight:700;
  font-size:12.5px;white-space:nowrap;border:1.5px solid rgba(255,255,255,.85);
  box-shadow:0 2px 7px rgba(0,0,0,.32);cursor:pointer;font-family:'DM Sans',sans-serif}
.al-pin.rv{background:var(--apricot);color:#12151d;border-color:#fff}
.al-pin.pend{background:#6f7684}
.al-pin.on{background:#fff;color:#12151d;border-color:var(--apricot);transform:scale(1.09)}
.leaflet-marker-icon.al-pinwrap{background:none;border:0}

/* the card grid becomes one column inside the pane */
/* Sized against the PANE, not the viewport. The pane is about half the window,
   so a viewport breakpoint left one column on screens with plenty of room.
   auto-fill gives two whenever the pane itself can hold them. */
.al-listpane .listing-grid{grid-template-columns:repeat(auto-fill,minmax(244px,1fr));gap:14px}
@media(max-width:560px){.al-listpane .listing-grid{grid-template-columns:1fr}}

/* days on market, top-left of the photo — Zillow's position */
.al-dom{position:absolute;top:10px;left:10px;z-index:2;background:rgba(255,255,255,.94);
  color:#20242e;border-radius:6px;padding:4px 9px;font-size:11.5px;font-weight:600;
  box-shadow:0 1px 4px rgba(0,0,0,.18)}
.al-dom.fresh{background:#12151d;color:#fff}
.al-dom.al-feat{background:#12151d;color:#fff;letter-spacing:.08em;text-transform:uppercase;font-size:10.5px}
.al-cardphoto{position:relative}

/* filter bar */
.al-bar{position:sticky;top:var(--nav-h);margin-top:var(--nav-h);z-index:20;background:var(--bg);
  border-bottom:1px solid var(--line);padding:10px 22px}
/* No hero above it, so the shell fills the window from the nav down.
   The shell is sticky as well as tall: without it the document scrolls the whole
   shell upward, and the list head — which is sticky to the PANE — pins to an
   edge already above the viewport, so its heading and count get clipped. */
.al-shell{height:calc(100vh - var(--nav-h) - 57px);position:sticky;
  top:calc(var(--nav-h) + 57px);align-items:start;
  /* Opaque, and beneath what follows. A sticky element with no background lets
     everything that scrolls past show straight through it. */
  background:var(--bg);z-index:1}
.al-mapwrap,.al-listpane{height:calc(100vh - var(--nav-h) - 57px)}
.al-mapwrap{top:0}
@media(max-width:1000px){
  .al-shell{height:auto;position:static}
  .al-listpane{height:auto}
  .al-mapwrap{height:56vh;top:0}
}
.al-bar-inner{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
@media(max-width:1000px){
  .al-bar{padding:8px 0}
  .al-bar-inner{flex-wrap:nowrap;overflow-x:auto;overflow-y:visible;
    scrollbar-width:none;-webkit-overflow-scrolling:touch;
    padding:2px 14px;scroll-padding-left:14px}
  .al-bar-inner::-webkit-scrollbar{display:none}
  .al-drop{flex:0 0 auto}
  .al-dbtn{white-space:nowrap;padding:7px 12px;font-size:13.5px}
  .al-reset{flex:0 0 auto;white-space:nowrap;padding-right:14px}
  /* a dropdown inside a scrolling row would be clipped; pin it to the bar */
  .al-panel{position:fixed;left:12px;right:12px;top:calc(var(--nav-h) + 52px);
    min-width:0;max-height:66vh;overflow-y:auto}
}
.al-drop{position:relative}
.al-dbtn{background:#fff;border:1px solid rgba(32,36,46,.2);border-radius:8px;padding:8px 14px;
  font:inherit;font-size:14px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:7px}
.al-dbtn:hover{border-color:var(--apricot)}
.al-dbtn.on{border-color:var(--apricot);box-shadow:0 0 0 1px var(--apricot)}
.al-dbtn i{font-style:normal;font-size:9px;opacity:.5}
.al-panel{display:none;position:absolute;top:calc(100% + 6px);left:0;z-index:40;background:#fff;
  border:1px solid rgba(32,36,46,.16);border-radius:12px;box-shadow:0 10px 34px rgba(0,0,0,.16);
  padding:16px;min-width:268px}
.al-panel.open{display:block}
.al-panel h4{font-family:'JetBrains Mono',monospace;font-size:.62rem;letter-spacing:.14em;
  text-transform:uppercase;color:var(--slate);margin-bottom:8px}
.al-seg{display:flex;flex-wrap:wrap;gap:6px}
.al-seg button{background:#fff;border:1px solid rgba(32,36,46,.18);border-radius:999px;
  padding:6px 13px;font:inherit;font-size:13.5px;cursor:pointer}
.al-seg button.on{background:var(--ink);color:#fff;border-color:var(--ink)}
/* Dual-handle range. Two stacked inputs with transparent tracks: the browser
   has no native two-thumb control, and this keeps keyboard access. */
.al-slider{position:relative;height:30px;margin:6px 2px 2px}
.al-track{position:absolute;top:13px;left:0;right:0;height:4px;border-radius:2px;
  background:rgba(32,36,46,.16)}
.al-fill{position:absolute;top:0;height:4px;border-radius:2px;background:var(--apricot)}
.al-slider input[type=range]{position:absolute;top:0;left:0;width:100%;height:30px;margin:0;
  background:none;pointer-events:none;-webkit-appearance:none;appearance:none}
.al-slider input[type=range]:focus{outline:none}
.al-slider input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;pointer-events:auto;
  width:19px;height:19px;border-radius:50%;background:#fff;border:2px solid var(--apricot);
  box-shadow:0 1px 4px rgba(0,0,0,.24);cursor:grab}
.al-slider input[type=range]::-webkit-slider-thumb:active{cursor:grabbing}
.al-slider input[type=range]::-moz-range-thumb{pointer-events:auto;width:19px;height:19px;
  border-radius:50%;background:#fff;border:2px solid var(--apricot);
  box-shadow:0 1px 4px rgba(0,0,0,.24);cursor:grab}
.al-slider input[type=range]::-moz-range-track{background:none}
.al-sliderends{display:flex;justify-content:space-between;font-family:'JetBrains Mono',monospace;
  font-size:.6rem;letter-spacing:.08em;color:var(--slate);margin-bottom:12px}
.al-panel .row{display:flex;gap:10px;align-items:center;margin-top:10px}
.al-panel input[type=number]{width:100%;border:1px solid rgba(32,36,46,.2);border-radius:8px;
  padding:8px 10px;font:inherit;font-size:14px}
.al-check{display:flex;align-items:center;gap:9px;margin-top:9px;font-size:14px;cursor:pointer}
.al-check input{width:16px;height:16px;accent-color:var(--apricot)}
.al-apply{width:100%;margin-top:14px;background:var(--apricot);color:#12151d;border:0;
  border-radius:999px;padding:10px;font:inherit;font-weight:700;cursor:pointer}
.al-reset{background:none;border:0;color:var(--slate);font:inherit;font-size:13px;
  text-decoration:underline;cursor:pointer;padding:0}
.al-nomap{font-family:'JetBrains Mono',monospace;font-size:.62rem;letter-spacing:.1em;
  text-transform:uppercase;color:var(--slate);margin-top:8px}
.listing-card--rv{border-color:var(--apricot);box-shadow:0 0 0 1.5px var(--apricot),0 10px 28px rgba(193,84,40,.14)}
.listing-card--rv:hover{box-shadow:0 0 0 1.5px var(--apricot),0 14px 34px rgba(193,84,40,.2)}
.rv-stack{position:absolute;top:12px;right:12px;display:flex;flex-direction:column;align-items:flex-end;gap:6px;z-index:2}
.rv-stack .rv-badge{position:static}
.rv-badge.rv-cma{background:#e2b04a;color:#1a1f2e;font-weight:700;box-shadow:0 4px 14px rgba(18,21,29,.35),0 0 0 1px rgba(255,255,255,.35) inset}
.rv-badge{position:absolute;top:12px;right:12px;background:var(--apricot);color:#fff;font-family:'JetBrains Mono',monospace;font-size:.56rem;letter-spacing:.1em;text-transform:uppercase;border-radius:999px;padding:5px 11px;box-shadow:0 4px 12px rgba(18,21,29,.25)}
.listing-card .ph,.al-spot .ph{position:relative}
.rv-cta{color:var(--apricot);font-weight:600}
.rv-btn{border:1.5px solid var(--apricot);color:var(--apricot);background:transparent}
</style>
<div class="al-bar">
  <div class="al-bar-inner">
    <div class="al-drop"><button class="al-dbtn" data-panel="pType">Property type <i>&#9660;</i></button>
      <div class="al-panel" id="pType">
        <h4>Home type</h4>
        <div class="al-seg" id="fType">
          <button class="on" data-v="all">All</button><button data-v="house">House</button>
          <button data-v="condo">Condo</button><button data-v="town">Townhome</button>
          <button data-v="multi">Multi-family</button>
        </div>
        <button class="al-apply" data-close>Done</button>
      </div></div>

    <div class="al-drop"><button class="al-dbtn" data-panel="pPrice">Price <i>&#9660;</i></button>
      <div class="al-panel" id="pPrice">
        <h4>Price range</h4>
        <div class="al-slider">
          <div class="al-track"><div class="al-fill" id="pFill"></div></div>
          <input type="range" id="pLo" min="${M.priceBand.min}" max="${M.priceBand.max}"
                 step="${M.priceBand.step}" value="${M.priceBand.min}" aria-label="Minimum price">
          <input type="range" id="pHi" min="${M.priceBand.min}" max="${M.priceBand.max}"
                 step="${M.priceBand.step}" value="${M.priceBand.max}" aria-label="Maximum price">
        </div>
        <div class="al-sliderends"><span>$${(M.priceBand.min/1000000).toFixed(1)}M</span>
          <span>$${(M.priceBand.max/1000000).toFixed(1)}M+</span></div>
        <div class="row"><input type="text" id="fMinP" placeholder="No min" inputmode="numeric"
            autocomplete="off">
          <span>&ndash;</span><input type="text" id="fMaxP" placeholder="No max" inputmode="numeric"
            autocomplete="off"></div>
        <button class="al-apply" data-apply>Apply</button>
      </div></div>

    <div class="al-drop"><button class="al-dbtn" data-panel="pBeds">Beds &amp; baths <i>&#9660;</i></button>
      <div class="al-panel" id="pBeds">
        <h4>Bedrooms</h4>
        <div class="al-seg" id="fBeds">
          <button class="on" data-v="all">Any</button><button data-v="1">1+</button>
          <button data-v="2">2+</button><button data-v="3">3+</button>
          <button data-v="4">4+</button><button data-v="5">5+</button>
        </div>
        <button class="al-apply" data-close>Done</button>
      </div></div>

    <div class="al-drop"><button class="al-dbtn" data-panel="pStatus">Status <i>&#9660;</i></button>
      <div class="al-panel" id="pStatus">
        <h4>Listing status</h4>
        <div class="al-seg" id="fStage">
          <button class="on" data-v="all">All</button><button data-v="available">Available</button>
          <button data-v="pending">Pending</button>
        </div>
        <button class="al-apply" data-close>Done</button>
      </div></div>

    <div class="al-drop"><button class="al-dbtn" data-panel="pMore">More <i>&#9660;</i></button>
      <div class="al-panel" id="pMore">
        <h4>Square feet</h4>
        <div class="row"><input type="number" id="fMinSf" placeholder="No min" inputmode="numeric">
          <span>&ndash;</span><input type="number" id="fMaxSf" placeholder="No max" inputmode="numeric"></div>
        <h4 style="margin-top:14px">Year built</h4>
        <div class="row"><input type="number" id="fMinYr" placeholder="Any" inputmode="numeric">
          <span>&ndash;</span><input type="number" id="fMaxYr" placeholder="Any" inputmode="numeric"></div>
        <label class="al-check"><input type="checkbox" id="fReviewed"> With a Comp Report or disclosure review</label>
        <label class="al-check"><input type="checkbox" id="fPhotos"> Has photographs</label>
        <label class="al-check"><input type="checkbox" id="fNoPending"> Hide pending</label>
        <button class="al-apply" data-apply>Apply</button>
      </div></div>

    <button class="al-reset" id="alReset">Reset all filters</button>
  </div>
</div>

<div class="al-shell">
  <div class="al-mapwrap"><div id="alMap"></div></div>
  <div class="al-listpane">
    <div class="al-listhead">
      <h1><span class="al-count">${(AL && AL.length) ? AL.length : '&mdash;'}</span> <span class="al-what">condos for sale in </span>${M.city}</h1>
      <div class="n" id="alResult"></div>
      <div class="al-sortrow">
        <select class="al-sort" id="alSort" aria-label="Sort listings">
          <option value="reviewed_price">Comp Report &amp; disclosures first</option>
          <option value="price_desc">Price &middot; high to low</option>
          <option value="price_asc">Price &middot; low to high</option>
          <option value="dom_asc">Newest on market</option>
          <option value="dom_desc">Longest on market</option>
          <option value="ppsf_asc">$/sf &middot; low to high</option>
          <option value="ppsf_desc">$/sf &middot; high to low</option>
          <option value="sqft_desc">Largest first</option>
        </select>
        <div class="al-soldwrap">
          <label class="al-soldtoggle"><input type="checkbox" id="alSold"> Recently sold</label>
          <select id="alSoldMo" class="al-soldmo" aria-label="Sold within" disabled>
            <option value="1">Last month</option>
            <option value="3" selected>Last 3 months</option>
            <option value="6">Last 6 months</option>
            <option value="12">Last 12 months</option>
          </select>
        </div>
        <span class="al-nomap" id="alNoMap"></span>
        <span class="al-soldnote" id="alSoldNote"></span>
      </div>
    </div>
    <div id="alSpot"></div>
    <div class="listing-grid" id="alGrid"></div>
    <p class="map-note" style="margin-top:22px">Listing data from MLSListings, deemed reliable but not
      guaranteed. Days on market is measured from when this feed first saw the listing. Buyers should
      verify all information independently.</p>
  </div>
</div>

<section class="pg al-sec"><div class="wrap">
    
      <div class="al-blk dark" id="alIx">
        <span class="eyebrow">The Exchange</span>
        <h3>Buy a revenue-generating rental.</h3>
        <p>${M.city} rentals with a tenant already in place &mdash; you take title subject to the
           lease, so the rent starts the day you close. Not on the MLS or any portal.</p>
        <div id="alIxSlot"></div>
        <a class="al-btn" href="/investor-exchange/" data-cta="forsale:exchange">
          See what&rsquo;s on The Exchange &rarr;</a>
      </div>

      <div class="al-blk">
        <span class="eyebrow">Free account</span>
        <h3>Save the ones you like. Watch what happens to them.</h3>
        <p>Track any listing in ${M.zipsLabel}, get told when the price moves or it goes pending, and
           read the disclosure cheat sheet on every home ${M.agent.first} has reviewed &mdash; what the
           inspection found, what the HOA minutes say, what it would cost to fix. Free, and there is
           nothing to cancel.</p>
        <a class="al-btn" href="https://app.${M.domain}/signin?mode=signup"
           data-cta="forsale:create_account">Create a free account &rarr;</a>
      </div>

      <div class="al-blk">
        <span class="eyebrow">Be your own agent</span>
        <h3>The tools an agent would run for you.</h3>
        <p>Every number here comes with the sample behind it. Run them yourself before you talk to anyone.</p>
        <div class="al-tools">
          <a class="al-tool" href="https://app.${M.domain}/review/new" data-cta="forsale:tool_cma">
            <b>AI property review</b><span>The comparables you pick, the reports, Claude\u2019s read</span></a>
          <a class="al-tool" href="https://app.${M.domain}/tools/net-sheet" data-cta="forsale:tool_net">
            <b>Seller net sheet</b><span>What you keep after costs</span></a>
          <a class="al-tool" href="https://app.${M.domain}/tools/compare" data-cta="forsale:tool_compare">
            <b>Compare homes</b><span>Side by side, same measures</span></a>
          <a class="al-tool" href="https://app.${M.domain}/for-sale" data-cta="forsale:tool_review">
            <b>Disclosure review</b><span>${M.agent.first} reads the package</span></a>
        
</div></section>
  </div>
</div>
<section class="pg" style="background:var(--bg-2)"><div class="wrap">
  <div class="split">
    <div>
      <span class="eyebrow">Not seeing it?</span>
      <h2>The home you want probably <em>isn't listed.</em></h2>
      <p class="sub" style="margin-top:14px">A few dozen listings${mktDerived().homes ? ' — out of ' + mktDerived().homes.toLocaleString('en-US') + ' homes' : ''}. The one you actually want is in the index, and its owner has a number. <a href="/how-it-works/" style="color:var(--apricot)">Here's how to pursue it \u2192</a></p>
    </div>
    ${toolCta({
      eyebrow: "Before you make an offer",
      lead: `Weighing one of these? Get a complete disclosure review from ${M.agent.first} within 24 hours, and run the comps before you write.`,
      actions: [
        { label: "Request a disclosure review", href: `https://app.${M.domain}/for-sale` },
        { label: "Review the unit", href: `https://app.${M.domain}/review/new` }
      ],
      note: `Reviewed personally by ${M.agent.first}, usually within 24 hours · free · no obligation.`
    })}
  </div>
</div></section>
<script>${clientJs}</script>`;
  return cityHead(title, desc, 'https://www.' + M.domain + '/active-listings/', '<style>.al-bldg{font-size:.8rem;color:var(--apricot);font-weight:600;margin:2px 0 4px}</style>\n') +
    cityNav('forsale') + '<script>window.__AL__=' + JSON.stringify(AL).replace(/</g, '\\u003c') + ';</script>\n' +
    body + cityFooter(foot || {}) + cityTail('');
}


function toolCta(o) {   // the City Markets helper, verbatim but for the note colour (contrast)
  var acts = (o.actions || []).map(function(a, i) {
    return i === 0
      ? '<a href="' + a.href + '" class="btn btn-gold">' + cityEsc(a.label) + ' &rarr;</a>'
      : '<a href="' + a.href + '" class="btn" style="background:transparent;border:1px solid rgba(0,0,0,.16);color:inherit">' + cityEsc(a.label) + ' &rarr;</a>';
  }).join('');
  return '<div class="method-card" style="max-width:640px">'
    + '<span class="eyebrow">' + cityEsc(o.eyebrow) + '</span>'
    + '<p style="margin-bottom:2px">' + o.lead + '</p>'
    + '<div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:18px">' + acts + '</div>'
    + '<p style="font-size:.72rem;color:#5d6575;margin-top:14px;margin-bottom:0">' + (o.note || 'Free and instant \u00b7 save your work with a free account \u00b7 no obligation.') + '</p>'
    + '</div>';
}
function condoActiveListingsMarket(mk, rows, foot) {
  const prices = rows.map((r) => r.price).filter((p) => p > 0).sort((a, b) => a - b);
  const q = (f) => prices.length ? prices[Math.min(prices.length - 1, Math.floor(f * prices.length))] : 0;
  const lo = Math.max(100000, Math.floor(q(0.03) / 50000) * 50000), hi = Math.max(lo + 500000, Math.ceil(q(0.97) / 250000) * 250000);
  return { id: 5, city: mk.region || 'San Francisco', domain: mk.domain, name: mk.brand || 'Condo Market SF', zipsLabel: mk.region || 'San Francisco',
           agent: { first: 'Tim' }, center: [37.782, -122.415], priceBand: { min: lo, max: hi, step: hi - lo > 3e6 ? 50000 : 25000 },
           homes: (foot && foot.totals && foot.totals.homes) || null };   // never another market's count (S26)
}
function condoActiveListingsRows(listings) {
  const now = Date.now();
  return (listings || []).map((l) => ({
    mls: l.mls, addr: l.unit_address || l.building_name || '', slug: null, price: l.price, beds: l.beds, baths: l.baths, sqft: l.sqft, lot: null,
    year: l.year_built, type: 'Condominium', status: 'Active', photo: l.photo ? cmThumbUrl(l.photo, 720, 0) : null, photos: null, lat: l.lat, lng: l.lng,   // a 720px copy, not the full photo
    dom: l.listed_at ? Math.max(0, Math.round((now - Date.parse(l.listed_at)) / 86400000)) : null, pending_days: null,
    reviewed: false, has_cma: false, risk: null, bldg: l.building_name || null, bslug: l.building_slug || null,
  }));
}

/* A Featured listing the feed carries is that row, marked; one it does not carry (off-MLS) is added from the
   agent's listing and links to its listing page. Featured rows sit first on the page whatever the sort. */
function condoMergeFeatured(rows, feat) {
  (Array.isArray(feat) ? feat : []).forEach((f) => {
    const m = String(f.mls || '').toUpperCase();
    const hit = m ? rows.find((r) => String(r.mls || '').toUpperCase() === m) : null;
    if (hit) { hit.feat = true; return; }
    rows.push({ mls: 'lm-' + esc(f.slug), addr: esc(f.address || ''), slug: null, price: f.price, beds: f.beds, baths: f.baths, sqft: f.sqft, lot: null,
      year: null, type: f.type || 'Condominium', status: 'Active', photo: f.cover || null, photos: null, lat: f.lat, lng: f.lng, dom: null, pending_days: null,
      reviewed: false, has_cma: false, risk: null, bldg: null, bslug: null, feat: true, furl: esc(f.url || '') });
  });
  return rows;
}

/* AN AGENT'S VIDEO, ON THE MARKET'S OWN SITE (Tim, 11 Dec 2026: "agent needs to be able to send videos to non-users so they
   wont have a login or user account"). The same shell as campbell-market's worker: /v/<token> answers with the share
   preview (the card made when the video was recorded, or its poster) and the video's details from the City Markets'
   database (Platform A, where the desk videos live); campbellrealestatemarket.com/assets/cm-watch.js draws the page, plays
   it and reports opens, watching, clicks and replies. Never cached. Keep __CM_WATCH_VER in step with campbell-market's. */
const __CM_WATCH_VER = '2026-12-11.1';
async function __videoWatch(url, domain) {
  const tok = url.pathname.split('/')[2].toLowerCase();
  const K = 'sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2';
  const call = (b) => fetch('https://qinuukntpyulqjzndnho.supabase.co/rest/v1/rpc/video_page', { method: 'POST',
    headers: { apikey: K, Authorization: 'Bearer ' + K, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  let d = null;
  try {
    let r = await call({ p_token: tok, p_domain: domain });
    if (r.status === 404) r = await call({ p_token: tok });   // before video_page took the site's domain
    d = await r.json();
  } catch (e) { d = null; }
  const e = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ok = !!(d && d.ok);
  const A = ok ? (d.agent || {}) : {}, MK = ok ? (d.market || {}) : {};
  const brand = MK.name || 'The City Market';
  const title = ok ? (d.for_first ? d.for_first + ', a' : 'A') + ' video from ' + (A.name || 'your agent') : 'Video';
  const desc = ok ? [d.title, brand].filter(Boolean).join(' · ') : 'This video link isn’t valid.';
  /* the share card made at recording; else Stream's frame, cropped to the 1200x630 a share preview wants */
  const img = ok ? (d.card || String(d.poster || '').replace('height=720', 'width=1200&height=630&fit=crop')) : '';
  const data = JSON.stringify({ ok, token: tok, error: d && d.error, brand, v: ok ? d : null }).replace(/</g, '\\u003c');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow"><title>${e(title)}</title><meta name="description" content="${e(desc)}">
<meta property="og:type" content="video.other"><meta property="og:site_name" content="${e(brand)}"><meta property="og:title" content="${e(title)}">
<meta property="og:description" content="${e(desc)}"><meta property="og:url" content="https://${e(domain)}/v/${e(tok)}">
${img ? `<meta property="og:image" content="${e(img)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:image" content="${e(img)}">` : ''}
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${e(title)}"><meta name="twitter:description" content="${e(desc)}">
<style>body{margin:0;background:#f4f1ea}@media (prefers-color-scheme:dark){body{background:#0b0d12}}</style></head>
<body><div id="cmv-root"></div><script id="cmv" type="application/json">${data}</script>
<script src="https://campbellrealestatemarket.com/assets/cm-watch.js?v=${__CM_WATCH_VER}" defer></script></body></html>`;
  return new Response(html, { status: ok ? 200 : 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
}

export default {
  async fetch(request, env, ctx) {
    CARTO_KEY = (env && env.CARTO_KEY) ? String(env.CARTO_KEY) : '';
    const reqUrl = new URL(request.url);
    /* <sanfrancisco|svcondo>.localmarketbrokerage.com: the market's MLS pages on the brokerage domain (14 Dec 2026) */
    const mlsDomain = __CONDO_MLS_SUBS[reqUrl.hostname.toLowerCase()];
    if (mlsDomain) return __condoMlsSubdomain(request, env, reqUrl, mlsDomain);
    let reqPath = reqUrl.pathname;
    try { reqPath = decodeURIComponent(reqPath); } catch (e) {}
    /* A client's Comp Report was committed as a static page (SEO audit S03,
       15 Oct 2026). It stays unreachable until the file itself is removed. */
    /* an agent's video sent to someone: its page and share preview, no account needed (11 Dec 2026; __videoWatch) */
    if (/^\/v\/[a-f0-9]{24}\/?$/i.test(reqUrl.pathname)) return __videoWatch(reqUrl, reqUrl.hostname.toLowerCase().replace(/^www\./, ''));
    if (/^\/cma\/cma-229-239-brannan/i.test(reqPath)) {
      return new Response('Not found', { status: 404, headers: {
        'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow, noarchive' } });
    }
    /* STATIC UNTIL CHANGED (Tim, 23 Oct 2026). Public pages built from the databases are kept whole, stamped with the
       data versions of both databases (this site's B and the City Markets' A, whose teasers and news it shows), with
       no expiry. While the versions are unchanged a stored page is served without touching either database; when they
       move the stored copy still goes out at once and one background render replaces it. */
    if (__pageCacheable(request, reqUrl)) {
      const key = new Request('https://' + reqUrl.hostname.toLowerCase() + reqUrl.pathname + '?__cv=' + __PAGE_VER);
      const sv = await __condoVersions(reqUrl.hostname);
      let hit = null;
      try { hit = await caches.default.match(key); } catch (e) { hit = null; }
      if (hit) {
        const current = !sv || (hit.headers.get('X-CM-SV') || '') === sv;
        if (!current && ctx && ctx.waitUntil && __claimPageRender(key.url)) {
          /* another data centre may already have rebuilt it: take KV's copy when it is current, else build */
          ctx.waitUntil(__kvGet(env, key)
            .then((k) => (k && sv && k.metadata.sv === sv)
              ? __pageColoPut(key, k.value, new Headers(k.metadata.h), k.metadata.sv)
              : __renderPage(request, env, reqUrl, reqPath).then((r) => (r.status === 200 ? __pagePut(key, r, sv, env) : null)))
            .catch(() => null)
            .finally(() => __PAGE_RENDERING.delete(key.url)));
        }
        const h = new Headers(hit.headers);
        /* the stored copy is kept a year; a browser gets the page's own Cache-Control (24 Oct 2026: it was getting the year) */
        h.set('Cache-Control', hit.headers.get('X-CM-Orig-CC') || 'no-cache');
        h.delete('X-CM-Orig-CC');
        h.set('X-CM-Cache', current ? 'HIT' : 'STALE');
        return new Response(hit.body, { status: hit.status, headers: h });
      }
      /* No copy in this data centre: the shared copy (KV), if there is one. Current: kept here too. Older than the
         data: it still goes out at once and one background render replaces it here and in KV. */
      const kv = await __kvGet(env, key);
      if (kv) {
        const current = !sv || kv.metadata.sv === sv;
        const h = new Headers(kv.metadata.h);
        if (ctx && ctx.waitUntil) {
          if (current) ctx.waitUntil(__pageColoPut(key, kv.value.slice(0), h, kv.metadata.sv).catch(() => null));
          else if (__claimPageRender(key.url)) {
            ctx.waitUntil(__renderPage(request, env, reqUrl, reqPath)
              .then((r) => (r.status === 200 ? __pagePut(key, r, sv, env) : null)).catch(() => null)
              .finally(() => __PAGE_RENDERING.delete(key.url)));
          }
        }
        h.set('X-CM-Cache', current ? 'KV' : 'KV-STALE');
        return new Response(kv.value, { status: 200, headers: h });
      }
      const res = await __renderPage(request, env, reqUrl, reqPath);
      if (res.status === 200) {
        const put = __pagePut(key, res, sv, env);
        if (ctx && ctx.waitUntil) ctx.waitUntil(put); else await put;
      }
      return res;
    }
    return __renderPage(request, env, reqUrl, reqPath);
  },
};

/* BROKERAGE SUBDOMAINS (Noel Francisco, MLSListings, 14 Dec 2026: licensed MLS data may support an agent's site only on a
   subdomain of the brokerage domain; Tim: "subdomains for all local market sites, including sf"). The subdomain is the
   same condo site: / is the homes for sale, /active-listings/ and /listing/<MLS#> are served from it, and every other
   path goes back to the market's own domain. Never cached; noindex and robots Disallow until the licence is live.
   Each subdomain is added as a custom domain on this Pages project (Cloudflare dashboard). */
const __CONDO_MLS_SUBS = {
  'sanfrancisco.localmarketbrokerage.com': 'sanfranciscocondomarket.com',
  'sfcondo.localmarketbrokerage.com': 'sanfranciscocondomarket.com', /* old name, kept so either works */
  'svcondo.localmarketbrokerage.com': 'siliconvalleycondomarket.com',
};
async function __condoMlsSubdomain(request, env, url, domain) {
  const p = url.pathname === '/' ? '/active-listings/' : url.pathname;
  if (p === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  const mls = /^\/(active-listings|listing)(\/|$)/.test(p);
  const file = /^\/(assets|api)(\/|$)/.test(p) || /\.(js|css|png|jpe?g|webp|gif|svg|ico|json|webmanifest|woff2?|map)$/i.test(p);
  if (!mls && !file) return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + domain + url.pathname + url.search, 'Cache-Control': 'public, max-age=3600' } });
  const inner = new Request('https://' + domain + p + url.search, request);
  const innerUrl = new URL(inner.url);
  let innerPath = innerUrl.pathname;
  try { innerPath = decodeURIComponent(innerPath); } catch (e) {}
  const res = await __renderPage(inner, env, innerUrl, innerPath);
  const h = new Headers(res.headers);
  h.set('X-Robots-Tag', 'noindex'); h.set('Cache-Control', 'no-store');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function __renderPage(request, env, reqUrl, reqPath) {
    /* withFavicon is async. Passing its promise straight to withRobots gave the
       noindexed paths an empty 200 body (every /cma/ Comp Report link, 15 Oct
       2026), because the promise has no .body or .status. Await it first. */
    let res = await withFavicon(await handleRequest(request, env), resolveMarket(reqUrl.hostname), reqPath);
    /* Versioned assets (?v=) never change in place: cache them for a year (S81). */
    if (/^\/assets\//.test(reqPath) && reqUrl.searchParams.has('v') && res.status === 200) {
      const h = new Headers(res.headers); h.set('Cache-Control', 'public, max-age=31536000, immutable');
      res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    }
    return __withVideo(await withRobots(reqPath, reqUrl.hostname, res), reqPath);
}
/* AN AGENT'S VIDEO ON THEIR PAGE (Tim, 11 Dec 2026: "Allow screen recordings to be plugged into any Page, Report, CMA,
   Disclosure Reviews"). The agent desk lives on the City Markets platform; its cm-video.js asks page_video() whether
   this page carries one of the agent's screen recordings and, if so, plays it under the heading. Loaded from
   campbellrealestatemarket.com (one copy of the script), and only on the kinds of page an agent makes. */
const __VIDEO_PAGES = /^\/(cma|disclosure|pending|review|showing|value|strategy|investor|expired|valuation|view)(\/|$)/;
async function __withVideo(res, reqPath) {
  if (!res || res.status !== 200 || !__VIDEO_PAGES.test(reqPath)) return res;
  if (!(res.headers.get('content-type') || '').toLowerCase().includes('text/html')) return res;
  const html = await res.text();
  const h = new Headers(res.headers); h.delete('content-length');
  if (html.indexOf('cm-video.js') !== -1) return new Response(html, { status: res.status, statusText: res.statusText, headers: h });
  const tag = '<script src="https://campbellrealestatemarket.com/assets/cm-video.js?v=2026-12-11.2" defer></script>';
  const i = html.lastIndexOf('</body>');
  return new Response(i === -1 ? html + tag : html.slice(0, i) + tag + html.slice(i), { status: res.status, statusText: res.statusText, headers: h });
}

/* Which pages are kept: public GETs built from the databases, no query string but tracking parameters, never a
   preview host. Token, account, booking, unsubscribe and Build A Page (private) routes are never kept. */
/* A deploy that changes the router starts every page fresh; so does a new version of an asset the kept pages load
   (27 Oct 2026: the brochure button shipped in cm-offmarket.js?v=15, and building pages kept in the cache still
   pointed at v=14, so the button never appeared on them). */
/* ...and so does a change to a page's own template (20 Nov 2026: the building pages' off-market FAQ lives in renderBuilding,
   outside the router, so the kept building pages never picked it up). */
/* ...and so does a new chat script (24 Dec 2026: cm-intent.js, on every page). */
/* A hash of the source, not its length (24 Dec 2026): a same-length edit used to leave the stored pages as they were. */
const __PAGE_VER = 'p2-om' + OM_VER + '-i' + INTENT_VER + '-' + (function (fs) {
  let h = 5381;
  fs.forEach(function (f) { const s = f.toString(); for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) | 0; });
  return (h >>> 0).toString(36);
})([handleRequest, newestPerHome, renderNeighborhoodDetail, renderBuilding, buildingOffMarketSection, renderOffMarket, buildingFacts, floorPlansSection, renderUnitPage]);
const __PAGE_TRACK = /^(utm_[a-z_]+|via|e|fbclid|gclid|msclkid|mc_cid|mc_eid|ref)$/i;
const __PAGE_RULES = [
  /^\/$/, /^\/buildings\/$/, /^\/intelligence\/$/,
  /^\/building\/[a-z0-9-]+\/?$/, /^\/building\/[a-z0-9-]+\/unit\/[a-z0-9-]+\/?$/,
  /^\/listing\/[A-Za-z0-9]+\/?$/,
  /^\/(active-listings|off-market|investor-exchange)\/$/,
  /^\/neighborhoods\/?$/, /^\/neighborhood\/[a-z0-9-]+\/?$/,
  /^\/(condos-in|buy-a-condo-in|sell-a-condo-in)-[a-z0-9-]+\/?$/, /^\/(buy|sell)\/?$/,
  /^\/san-francisco-(condo-rankings|condo-market-stats|condos)\/?$/,
  /^\/(news|market-reports)\/([a-z0-9-]+\/?)?$/,
  /^\/(sitemap-pages|sitemap-news|sitemap-units)\.xml$/, /^\/llms\.txt$/,
];
function __pageCacheable(request, url) {
  if (request.method !== 'GET' || typeof caches === 'undefined' || !caches.default) return false;
  if (/\.pages\.dev$/i.test(url.hostname)) return false;
  for (const k of url.searchParams.keys()) if (!__PAGE_TRACK.test(k)) return false;
  return __PAGE_RULES.some((re) => re.test(url.pathname));
}
/* A page built while a database read was failing may be a fallback (a building shown as not live, an empty list): it
   is stored as 'degraded', which never matches a version, so the next request rebuilds it. Every database call goes
   through fetch, so failures are noticed here without touching each call site. */
let __DB_FAIL_AT = 0;
const __fetch0 = globalThis.fetch.bind(globalThis);
globalThis.fetch = async function (input, init) {
  const u = typeof input === 'string' ? input : ((input && input.url) || '');
  if (u.indexOf('.supabase.co/') === -1) return __fetch0(input, init);
  try {
    const r = await __fetch0(input, init);
    if (r.status >= 500 || r.status === 429) __DB_FAIL_AT = Date.now();
    return r;
  } catch (e) { __DB_FAIL_AT = Date.now(); throw e; }
};
async function __pagePut(key, res, sv, env) {
  try {
    const stamp = (Date.now() - __DB_FAIL_AT < 20000) ? 'degraded' : (sv || '');
    const buf = await res.clone().arrayBuffer();
    await __pageColoPut(key, buf, res.headers, stamp);
    /* the shared copy only for a page built from known, healthy data */
    if (stamp && stamp !== 'degraded') await __kvPut(env, key, buf, res.headers, stamp);
  } catch (e) { /* the page still goes out; only the stored copy is lost */ }
}
async function __pageColoPut(key, buf, headers, stamp) {
  const h = new Headers(headers);
  h.set('X-CM-SV', stamp);
  h.set('X-CM-Cached-At', String(Date.now()));
  h.delete('Set-Cookie');
  /* the stored copy never expires; the copy sent to browsers keeps the page's own Cache-Control */
  h.set('X-CM-Orig-CC', headers.get('Cache-Control') || '');
  h.set('Cache-Control', 'public, max-age=31536000');
  await caches.default.put(key, new Response(buf, { status: 200, headers: h }));
}
/* ONE COPY FOR EVERY DATA CENTRE (Tim, 24 Oct 2026). The Cache API is per Cloudflare data centre, so a crawler that
   arrived from many of them at once had every page built in each. Every page stored above is also written to Workers
   KV (binding PAGES_KV, namespace site-pages, shared with the city sites under its own host keys) with the versions it
   was built from; a data centre with no copy reads KV first and builds only when KV has none or KV's copy is older
   than the data. Without the binding this is a no-op. */
const __KV_KEEP = ['content-type', 'cache-control', 'x-robots-tag', 'content-language', 'vary', 'link'];
function __kvKey(key) { return 'page:' + key.url.replace(/^https:\/\//, ''); }
async function __kvGet(env, key) {
  if (!env || !env.PAGES_KV) return null;
  const k = __kvKey(key);
  if (k.length > 480) return null;
  try {
    const r = await env.PAGES_KV.getWithMetadata(k, { type: 'arrayBuffer', cacheTtl: 60 });
    return (r && r.value && r.metadata && r.metadata.sv && r.metadata.h) ? r : null;
  } catch (e) { return null; }
}
async function __kvPut(env, key, buf, headers, stamp) {
  if (!env || !env.PAGES_KV) return;
  const k = __kvKey(key);
  if (k.length > 480) return;
  const h = {};
  for (const n of __KV_KEEP) { const v = headers.get(n); if (v) h[n] = v; }
  let meta = { sv: stamp, h, at: Date.now() };
  if (JSON.stringify(meta).length > 1000) { delete h.link; meta = { sv: stamp, h, at: meta.at }; }
  if (JSON.stringify(meta).length > 1000) return;
  try { await env.PAGES_KV.put(k, buf, { metadata: meta }); } catch (e) { /* a write limit or a race: the next render writes it */ }
}
const __PAGE_RENDERING = new Map();
function __claimPageRender(k) {
  const at = __PAGE_RENDERING.get(k);
  if (at && Date.now() - at < 30000) return false;
  __PAGE_RENDERING.set(k, Date.now());
  return true;
}
/* Both databases' change-log versions as one stamp: isolate memory 15 s, data-centre cache 60 s, one tiny call to
   each database per data centre per site per minute. Unreadable: the last known stamp stands; none known: ''.
   Platform A per market (sv2, 23 Oct 2026): only this site's A market and the changes that count for every market,
   so a change in a city market no longer re-reads the condo pages. */
const __CSV = {};
async function __condoVersions(host) {
  const h = String(host).toLowerCase();
  const c = __CSV[h] || (__CSV[h] = { v: '', at: 0 });
  if (c.v && Date.now() - c.at < 15000) return c.v;
  const key = 'https://' + h + '/__sv/v2';
  try {
    const hit = await caches.default.match(key);
    if (hit) { const t = await hit.text(); if (t) { c.v = t; c.at = Date.now(); return t; } }
  } catch (e) {}
  const read = (url, k, fn, body) => fetchT(url + '/rest/v1/rpc/' + fn, { method: 'POST',
      headers: { apikey: k, Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' }, body }, 1500)
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const aMk = A_MARKET_ID_BY_TAG[resolveMarket(h).tag] || 5;
  const [a, b] = await Promise.all([read(SB_A_URL, SB_A_KEY, 'site_versions_m', JSON.stringify({ p_market_id: aMk })),
                                    read(SUPABASE_URL, SUPABASE_ANON_KEY, 'site_versions', '{}')]);
  const tag = (v) => (v && v.listings ? 'l' + v.listings + 's' + v.sales + 'h' + v.homes + 'c' + v.content : '');
  if (a && a.listings && b && b.listings) {
    const t = 'A' + tag(a) + 'B' + tag(b);
    c.v = t; c.at = Date.now();
    try { await caches.default.put(key, new Response(t, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=60' } })); } catch (e) {}
    return t;
  }
  if (c.v) c.at = Date.now() - 5000;   // could not ask: keep the last known stamp, ask again in 10 s
  return c.v;
}

/* fetch with a deadline (SEO audit S11d). A building page used to wait on four
   RPCs with no timeout; one hung for 30 s. */
function fetchT(url, init, ms) {
  const ac = new AbortController();
  const t = setTimeout(function () { ac.abort(); }, ms);
  return fetch(url, Object.assign({}, init || {}, { signal: ac.signal })).finally(function () { clearTimeout(t); });
}

/* Pages that must never be indexed, whatever serves them (static file or
   route). A header rather than robots.txt: Disallow would stop Google seeing
   the noindex. */
/* SEO audit S52 (15 Oct 2026): internal, account, test and token pages, served
   as static files or routes. A header rather than robots.txt Disallow, so Google
   can see the noindex. *.pages.dev previews are never indexed (S74). */
const NOINDEX_PATH_RE = /^\/(?:cma|admin|tools|progress|campaigns|upload-csv|building-dashboard|account|dashboard|partners?|welcome|claim|save-10k|auth-callback|petition|hoa-pitch)(?:\/|\.html|$)|\/(?:petition|hoa-pitch|shared|unit-map)(?:\/|\.html)?$/;
function withRobots(path, host, res) {
  const preview = /\.pages\.dev$/i.test(String(host || ''));
  if (!preview && !NOINDEX_PATH_RE.test(path)) return res;
  const h = new Headers(res.headers);
  h.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function handleRequest(request, env) {
    const url = new URL(request.url);
    const hostMk = resolveMarket(url.hostname);

    // The homepage lives at the domain root. The page is buildings/index.html,
    // and "/" used to bounce there (a 302, then a meta refresh in a stub), so
    // the root was never the homepage. The root is answered as /buildings/ is —
    // same page, same market swaps for every domain this worker serves — with
    // the root URL kept. The page itself forwards magic-link tokens to
    // /auth-callback.html, the job the old stub did. /buildings/ keeps working
    // for every existing link; the page declares "/" as its canonical.
    // (_redirects rules do not apply to a site routed through _worker.js,
    // which is why a 200 rewrite there had no effect.)
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const inner = new URL(request.url);
      inner.pathname = '/buildings/';
      return handleRequest(new Request(inner.toString(), request), env);
    }

    /* The member account lives in the app on this market's own app.<domain> (20 Oct 2026). /account/ was
       linked from the payout calculator page and 404'd (the only /account/ pages are /account/off-market/
       and /account/calculator/); /dashboard was redirected by _redirects to the San Francisco app on every
       market, so a Silicon Valley member landed on the wrong market's account. Host-aware here; the target
       is another Pages project, so no loop is possible. */
    if (/^\/(account|dashboard)\/?$/.test(url.pathname) || url.pathname.indexOf('/dashboard/') === 0) {
      const to = 'https://app.' + hostMk.domain + (url.pathname.indexOf('/account') === 0 ? '/account' : '/') + url.search;
      return new Response(null, { status: 301, headers: { 'Location': to, 'Cache-Control': 'public, max-age=600' } });
    }

    // Expired-listing QR codes already in the post.
    //
    // Four expired letters were mailed carrying
    // sanfranciscocondomarket.com/proposal/{page_token}/. This worker has never
    // had a /proposal/ route, so all four scanned to a 404 — the only host of
    // the fifty-six sent that was outright dead.
    //
    // Every expired page is now served from mcmullenresidential.com whatever
    // market the property sits in, so this forwards rather than renders: there
    // is one renderer for these pages and it is not here.
    //
    // A printed QR cannot be recalled. THIS ROUTE IS PERMANENT — it must
    // outlive the campaign, the templates and anyone's memory of why it exists.
    // 301 because /expired/{token} is where the page genuinely lives now.
    {
      const prop = url.pathname.match(/^\/proposal\/([^\/]+)\/?$/);
      if (prop) {
        const code = String(prop[1] || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
        if (code) {
          return Response.redirect(
            'https://mcmullenresidential.com/expired/' + code, 301);
        }
      }
    }

    // /r/<CODE> — printed letter QR codes.
    //
    // Letters for this market print https://sanfranciscocondomarket.com/r/<CODE>,
    // and this worker never had the route, so every one of them was a 404. The
    // codes live in the city database, which also decides where each goes and on
    // which site (qr_resolve). This records the scan there and redirects. A
    // printed code cannot be recalled: an unknown code still lands on the home
    // page, never on a 404. THIS ROUTE IS PERMANENT.
    {
      const qrM = url.pathname.match(/^\/r\/([A-Za-z0-9]{4,12})\/?$/);
      if (qrM) {
        const code = qrM[1].toUpperCase();
        const hint = url.searchParams.get('h') || null;
        let host = url.host;
        let target = '/';
        try {
          const K = 'sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2';
          const r = await fetch('https://qinuukntpyulqjzndnho.supabase.co/rest/v1/rpc/record_qr_scan', {
            method: 'POST',
            headers: { 'apikey': K, 'Authorization': 'Bearer ' + K, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              p_code: code, p_recipient: hint,
              p_visitor: url.searchParams.get('v') || null,
              p_ua: request.headers.get('user-agent') || null,
              p_ref: request.headers.get('referer') || null,
            }),
          });
          if (r.ok) {
            const j = await r.json();
            if (j && j.ok && j.target) {
              target = String(j.target);
              if (j.domain && /^[a-z0-9.-]+$/i.test(j.domain)
                  && j.domain.replace(/^www\./, '') !== url.host.replace(/^www\./, '')) host = j.domain;
            }
          }
        } catch (e) { /* tracking must never break the redirect */ }
        if (!target.startsWith('/')) target = '/';
        const dest = 'https://' + host + target + (target.includes('?') ? '&' : '?')
          + 'qr=' + code + (hint ? '&qh=' + encodeURIComponent(hint) : '');
        return new Response(null, { status: 302, headers: { 'Location': dest, 'Cache-Control': 'no-store' } });
      }
    }

    /* Unsubscribe (16 Oct 2026). Email sent for this market from the agent desk (Platform A's
       send-email: the onboarding and watch series, emails to every lead) carries
       https://<this domain>/unsubscribe/?t=<token> in its footer and in its List-Unsubscribe
       header. Until today the path did not exist here: the footer link opened a 404 and Gmail's
       one-click unsubscribe silently failed. POST answers the one-click; GET serves a page whose
       script unsubscribes, so a mail scanner prefetching the link cannot unsubscribe anyone.
       Both call Platform A's public_unsubscribe; the cross-platform suppression sync carries the
       address to this platform's own lists. */
    if (url.pathname === '/unsubscribe' || url.pathname === '/unsubscribe/') {
      const UNSUB_SB = 'https://qinuukntpyulqjzndnho.supabase.co';
      const UNSUB_KEY = 'sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2';
      if (request.method === 'POST') {
        let ok = false;
        try {
          const tok = url.searchParams.get('t') || url.searchParams.get('token') || '';
          const r = await fetch(UNSUB_SB + '/rest/v1/rpc/public_unsubscribe', {
            method: 'POST',
            headers: { apikey: UNSUB_KEY, Authorization: 'Bearer ' + UNSUB_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_token: tok }),
          });
          const j = await r.json();
          ok = !!(j && j.ok);
        } catch (e) { ok = false; }
        return new Response(ok ? 'Unsubscribed.' : 'Unknown or expired link.',
          { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      if (url.pathname === '/unsubscribe') return Response.redirect(url.origin + '/unsubscribe/' + url.search, 301);
      const unsubHtml = '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">' +
        '<title>Unsubscribe</title><style>' +
        'body{margin:0;background:#f7f5f0;color:#1a1f2e;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;line-height:1.6}' +
        '.box{max-width:520px;margin:12vh auto 0;padding:0 22px;text-align:center}' +
        '.wm{font:700 12px/1 Arial,sans-serif;letter-spacing:.18em;text-transform:uppercase;color:#1a1f2e;margin-bottom:26px}' +
        '.wm b{color:#C2410C}h1{font-family:Georgia,"Times New Roman",serif;font-size:30px;font-weight:600;line-height:1.2;margin:0}' +
        'p{margin:12px 0 0;color:rgba(26,31,46,.66);font-size:16px}a{color:#C2410C}</style></head><body>' +
        '<div class="box"><div class="wm">' + (url.host.indexOf('siliconvalley') !== -1 ? 'Silicon Valley' : 'San Francisco') +
        ' Condo Market <b>&middot;</b></div><h1 id="h">Unsubscribing&hellip;</h1><p id="p"></p>' +
        '<p><a href="/">Back to the site</a></p></div><script>(function(){' +
        'var SB=' + JSON.stringify(UNSUB_SB) + ',KEY=' + JSON.stringify(UNSUB_KEY) + ';' +
        'var q=new URLSearchParams(location.search),token=q.get("t")||q.get("token")||"";' +
        'var h=document.getElementById("h"),p=document.getElementById("p");' +
        'function done(t,b){h.textContent=t;p.textContent=b;}' +
        'if(!token){done("This link is incomplete.","Reply to the email with the word “unsubscribe” and you will be removed.");return;}' +
        'fetch(SB+"/rest/v1/rpc/public_unsubscribe",{method:"POST",headers:{apikey:KEY,Authorization:"Bearer "+KEY,"Content-Type":"application/json"},body:JSON.stringify({p_token:token})})' +
        '.then(function(r){return r.json();}).then(function(d){' +
        'if(d&&d.ok)done("You are unsubscribed.",(d.email?d.email+" will":"You will")+" not receive any more emails from us.");' +
        'else done("This link has expired.","Reply to the email with the word “unsubscribe” and you will be removed.");' +
        '}).catch(function(){done("Something went wrong.","Please try the link again, or reply to the email with the word “unsubscribe”.");});' +
        '})();</script></body></html>';
      return new Response(unsubHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
    }

    /* IndexNow (20 Nov 2026): the key file Bing and the other IndexNow engines verify. The same public key as the City
       Markets; Platform A's indexnow-ping submits this host's sitemap with it. */
    if (url.pathname === '/c6f1a93e4b7d2850e9a4d1f7b3c58e20.txt') {
      return new Response('c6f1a93e4b7d2850e9a4d1f7b3c58e20', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
    }
    // robots.txt — per-host, points at this host's sitemap.
    if (url.pathname === '/robots.txt') {
      // Open to AI training and answer engines by design — this is a public
      // record of a city's condo market, and being quotable is the point.
      // The Disallow lines are crawl-budget hygiene, not secrecy: parameterised
      // URLs all canonicalise to the same three pages, and Google was spending
      // 243 fetches a cycle on them while 42 real building pages sat
      // discovered-but-never-crawled.
      const aiAgents = [
        'GPTBot', 'OAI-SearchBot', 'ChatGPT-User',
        'ClaudeBot', 'Claude-User', 'Claude-SearchBot',
        'Google-Extended', 'PerplexityBot', 'Perplexity-User',
        'meta-externalagent', 'FacebookBot', 'Applebot', 'Applebot-Extended',
        'Amazonbot', 'Bytespider', 'CCBot', 'Diffbot',
        'cohere-ai', 'omgili', 'Timpibot', 'YouBot', 'AI2Bot'
      ];
      /* A crawler obeys only the most specific group that names it, so each AI
         group repeats the shared Disallow lines (SEO audit S73). /rest/ paths
         are API strings in inline scripts, never pages. */
      const disallow = 'Disallow: /*?auth=\nDisallow: /*?address=\nDisallow: /*?offer=\nDisallow: /*?ref=\nDisallow: /*?return=\nDisallow: /rest/\n';
      const body =
        'User-agent: *\nAllow: /\n' + disallow + '\n'
        + aiAgents.map(a => 'User-agent: ' + a + '\nAllow: /\n' + disallow).join('\n')
        + '\nSitemap: https://www.' + hostMk.domain + '/sitemap.xml\n';
      return new Response(body, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
    }

    // llms.txt — a plain-text map of the site for AI assistants, generated from
    // the same catalogue the building pages read (24 Sep 2026). Public facts only.
    if (url.pathname === '/llms.txt') {
      return renderLlmsTxt(hostMk);
    }

    // sitemap.xml — lists THIS market's live building pages + key static pages,
    // all on this host's domain, so each domain's Search Console owns its own URLs.
    // /sitemap.xml is an index of per-type children (SEO audit S23, S42).
    if (url.pathname === '/sitemap.xml') return renderSitemapIndex(hostMk);
    if (url.pathname === '/sitemap-pages.xml') return renderSitemap(hostMk);
    if (url.pathname === '/sitemap-news.xml') return renderSitemapNews(hostMk);
    if (url.pathname === '/sitemap-units.xml') return renderSitemapUnits(hostMk);

    // The hubs' canonical URLs have no trailing slash; the slash form 301s (S19).
    if (request.method === 'GET' && /^\/(?:neighborhoods|neighborhood\/[^\/]+|san-francisco-condos|san-francisco-condo-market-stats|san-francisco-condo-rankings|buy|sell)\/$/.test(url.pathname)) {
      return new Response(null, { status: 301, headers: { 'Location': url.pathname.replace(/\/+$/, '') + url.search, 'Cache-Control': 'public, max-age=86400' } });
    }

    if (hostMk && hostMk.tag !== 'sf' && isPetitionPath(url.pathname)) {
      return Response.redirect('https://www.' + hostMk.domain + '/buildings/', 302);
    }

    // Evergreen data hub: condo rankings (root-level slug, Miami-flat pattern).
    // Server-rendered from report RPCs at the edge, cached; stays current as
    // sales data grows with no regeneration. Indexable, JSON-LD, internal-links
    // into every building page it names.
    if (request.method === 'GET' &&
        (url.pathname === '/san-francisco-condo-rankings' ||
         url.pathname === '/san-francisco-condo-rankings/')) {
      return renderRankingsHub(hostMk);
    }

    // Local news and monthly market reports. The articles live on the city
    // platform (news_articles, market 5 = SF, 6 = SV); this site renders them.
    if (request.method === 'GET' && (url.pathname === '/news' || url.pathname === '/news/')) {
      return renderCondoNewsIndex(hostMk, 'local_news');
    }
    if (request.method === 'GET' && (url.pathname === '/market-reports' || url.pathname === '/market-reports/')) {
      return renderCondoNewsIndex(hostMk, 'market_review');
    }
    {
      const nm = url.pathname.match(/^\/news\/([a-z0-9-]+)\/?$/) || url.pathname.match(/^\/market-reports\/([a-z0-9-]+)\/?$/);
      if (request.method === 'GET' && nm) return renderCondoNewsArticle(hostMk, nm[1], url.pathname.startsWith('/market-reports/') ? 'reports' : 'news');
    }

    // Evergreen data hub: citywide market stats (trailing-12mo pulse + YoY).
    if (request.method === 'GET' &&
        (url.pathname === '/san-francisco-condo-market-stats' ||
         url.pathname === '/san-francisco-condo-market-stats/')) {
      return renderStatsHub(hostMk);
    }

    // Evergreen master hub: full buildings directory, grouped by neighborhood.
    // The top-level internal-link hub pointing into every building page.
    if (request.method === 'GET' &&
        (url.pathname === '/san-francisco-condos' ||
         url.pathname === '/san-francisco-condos/')) {
      return renderBuildingsDirectory(hostMk);
    }

    // Neighborhoods hub.
    if (request.method === 'GET' &&
        (url.pathname === '/neighborhoods' || url.pathname === '/neighborhoods/')) {
      return renderNeighborhoodsHub(hostMk);
    }
    // Neighborhood detail: /neighborhood/<slug>
    const nbM = url.pathname.match(/^\/neighborhood\/([^\/]+)\/?$/);
    if (nbM && request.method === 'GET') {
      return renderNeighborhoodDetail(hostMk, decodeURIComponent(nbM[1]));
    }

    /* Build A Page pages (17 Oct 2026). An agent builds them on the Agent Desk (/admin/pages/); they are kept
       in the City Markets database (market_pages, market 5 for this site) and drawn by the city worker. This
       site had no route for them, so the wizard's preview of an SF page opened this site's 404. The city
       worker now draws them at /_ooa/m<id>/<kind>/<slug>/ with this market's name and agent, as it does for
       mcmullenresidential.com: one renderer. Here: this site's header on top, the accent in this site's
       orange, the City Markets link lists hidden, and the page's booking calls answered for this market.
       Unlisted pages: noindex, no-store, never in a sitemap. */
    const BAP_MARKET = ({ sf: 5 })[hostMk.tag] || 0;
    const BAP_ORIGIN = 'https://campbellrealestatemarket.com';
    /* Comp Reports by slug (1 Nov 2026). San Francisco's Comp Reports are kept in the City Markets database (market 5) and
       the desk links them as /cma/<slug>/, which this site had no route for: every one opened the 404. The city worker
       draws them at /_ooa/m5/cma/<slug>/ with this market's name and agent; this site serves that, with its assets made
       absolute. The ?token= form (/cma/?token=) is this site's own report page and is untouched. */
    const cmaM = BAP_MARKET ? url.pathname.match(/^\/cma\/([a-z0-9][a-z0-9-]{4,120})\/?$/) : null;
    if (cmaM && request.method === 'GET') {
      if (!url.pathname.endsWith('/')) return new Response(null, { status: 301, headers: { 'Location': url.pathname + '/' + url.search } });
      let html = '', upStatus = 0;
      const ac = new AbortController(), acT = setTimeout(() => ac.abort(), 15000);
      try {
        const up = await fetch(BAP_ORIGIN + '/_ooa/m' + BAP_MARKET + '/cma/' + cmaM[1] + '/', { headers: { 'User-Agent': 'condo-market-page-proxy' }, cf: { cacheTtl: 0 }, signal: ac.signal });
        upStatus = up.status;
        if (up.ok) html = await up.text();
      } catch (e) { html = ''; } finally { clearTimeout(acT); }
      if (!html || html.length < 500) return upStatus === 404 ? wrapStaticWithSwaps(request, env, hostMk) : pageOutageResponse(hostMk);
      html = html.replace(/(=["'])\/(assets\/|sv\?|og\/)/g, '$1' + BAP_ORIGIN + '/$2');
      return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow, noarchive' } });
    }
    const bapM = BAP_MARKET ? url.pathname.match(/^\/(showing|value|strategy|offering|disclosures)\/([a-z0-9][a-z0-9-]{3,120})\/?$/) : null;
    if (bapM && request.method === 'GET') {
      if (!url.pathname.endsWith('/')) return new Response(null, { status: 301, headers: { 'Location': url.pathname + '/' + url.search } });
      const pv = (url.searchParams.get('preview') || '').slice(0, 64);
      let html = '', upStatus = 0;
      /* (23 Oct 2026) Only a page the city worker says does not exist (404) gets the 404. Anything else - the
         database down, a 5xx, no answer in 15 s - is an outage, and an outage said "this address isn't in our
         index" to a buyer holding a live link. It now gets the back-in-a-few-minutes page, which retries. */
      const ac = new AbortController(), acT = setTimeout(() => ac.abort(), 15000);
      try {
        const up = await fetch(BAP_ORIGIN + '/_ooa/m' + BAP_MARKET + '/' + bapM[1] + '/' + bapM[2] + '/' + (pv ? '?preview=' + encodeURIComponent(pv) : ''),
          { headers: { 'User-Agent': 'condo-market-page-proxy' }, cf: { cacheTtl: 0 }, signal: ac.signal });
        upStatus = up.status;
        if (up.ok) html = await up.text();
      } catch (e) { html = ''; } finally { clearTimeout(acT); }
      if (!html || html.length < 500) return upStatus === 404 ? wrapStaticWithSwaps(request, env, hostMk) : pageOutageResponse(hostMk);
      /* scripts, styles and Street View images are root-relative for the city domains */
      html = html.replace(/(=["'])\/(assets\/|sv\?)/g, '$1' + BAP_ORIGIN + '/$2');
      const base = 'https://' + url.host;
      const css = '<style id="cmpx-css">'
        + ':root{--apricot:' + hostMk.accent + ';--apricot-soft:#e85d2a}'
        + '.btn-gold,.sh .btn-gold{background:' + hostMk.accent + '!important;color:#fff!important}.btn-gold:hover{background:' + hostMk.accentDeep + '!important}'
        + '.seo-foot{display:none!important}'
        + '.cmpx{position:sticky;top:0;z-index:950;background:#12151d;border-bottom:1px solid rgba(' + hostMk.accentRgb + ',.35);font-family:"DM Sans",system-ui,-apple-system,sans-serif}'
        + '.cmpx,.cmpx *{box-sizing:border-box}.cmpx-in{max-width:1180px;margin:0 auto;padding:0 24px;height:58px;display:flex;align-items:center;justify-content:space-between;gap:16px}'
        + '.cmpx-wm{font-family:"Playfair Display",Georgia,serif;font-style:italic;font-size:20px;color:#e8e3d8;text-decoration:none;white-space:nowrap}.cmpx-wm b{color:#e85d2a;font-style:normal;font-weight:700}'
        + '.cmpx-nav{display:flex;align-items:center;gap:20px}.cmpx-nav a{color:#8893a6;text-decoration:none;font-size:12.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase}.cmpx-nav a:hover{color:#e85d2a}'
        + '.cmpx-ph{color:#e8e3d8!important;letter-spacing:0!important;text-transform:none!important;font-size:14px!important}'
        + '@media(max-width:720px){.cmpx-in{height:52px;padding:0 16px}.cmpx-wm{font-size:17px}.cmpx-nav a:not(.cmpx-ph){display:none}}'
        /* the city page reserves its own fixed nav (cut): this header is the nav now */
        + ':root{--nav-h:58px}@media(max-width:720px){:root{--nav-h:52px}}.spnav-page{padding-top:0!important}.spnav{margin-top:0!important}'
        + '.sh-preview{background:' + hostMk.accent + '!important}'
        + '</style>';
      const ag = (hostMk.agentPhone || '(415) 691-9272');
      const hdr = '<header class="cmpx"><div class="cmpx-in"><a class="cmpx-wm" href="' + base + '/">Condo <b>Market</b> · ' + esc(hostMk.tag) + '</a>'
        + '<nav class="cmpx-nav"><a href="' + base + '/#atlas">Buildings</a><a href="' + base + '/neighborhoods">Neighborhoods</a>'
        + '<a href="' + base + '/san-francisco-condo-market-stats">Stats</a><a class="cmpx-ph" href="tel:+14156919272">' + esc(ag) + '</a></nav></div></header>';
      /* the marker keeps ensureIntent from adding the visitor pop-up to a page prepared for one person;
         cm-track.js (page views on this site) is still added */
      html = html.replace('</head>', css + '<!-- cm-intent.js: none on a Build A Page page -->' + '</head>');
      const bodyTag = html.match(/<body[^>]*>/);
      html = bodyTag ? html.replace(bodyTag[0], bodyTag[0] + hdr) : hdr + html;
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
        'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Referrer-Policy': 'no-referrer' } });
    }
    /* The booking on those pages: a meeting with the agent (book-page-meeting) or, for a listing active on
       the MLS, a private tour (book-tour), both for this site's market, as the city worker answers them. */
    if (BAP_MARKET && /^\/api\/(page-meet-slots|page-meet-book|tour-slots|book-tour)$/.test(url.pathname)) {
      const meet = /page-meet/.test(url.pathname), slots = /slots$/.test(url.pathname);
      const FN = 'https://qinuukntpyulqjzndnho.supabase.co/functions/v1/' + (meet ? 'book-page-meeting' : 'book-tour');
      const H = { 'x-cbm-key': 'sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2', 'Content-Type': 'application/json' };
      const jr = (body, status) => new Response(body, { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      try {
        let up;
        if (slots) up = await fetch(FN + '?action=slots&market=' + BAP_MARKET + '&date=' + encodeURIComponent(url.searchParams.get('date') || ''), { headers: H });
        else {
          if (request.method !== 'POST') return jr('{"error":"method"}', 405);
          const txt = await request.text();
          if (meet) { let b = {}; try { b = JSON.parse(txt); } catch (e) {} up = await fetch(FN, { method: 'POST', headers: H, body: JSON.stringify(Object.assign({}, b, { market: BAP_MARKET })) }); }
          else up = await fetch(FN + '?action=book', { method: 'POST', headers: H, body: txt });
        }
        return jr(await up.text(), up.status);
      } catch (e) { return jr('{"error":"upstream"}', 502); }
    }

    /* /pending/<slug>/ — proxied, not rendered.
       I first wrote a second pending page here. It was 5KB against the city
       page's 130KB: no nav, no photographs, no seven-day terms, no commission
       comparison. Two pages claiming to be the same thing, and the second one
       would have rotted.
       The city worker owns renderPendingPage and exposes it at /_ooa/pending/,
       the same arrangement /_ooa/expired/ already uses. Every future
       improvement to the pending page lands here for free. */
    const pendM = url.pathname.match(/^\/pending\/([a-z0-9][a-z0-9-]{2,120})\/?$/i);
    if (pendM && request.method === 'GET') {
      if (!url.pathname.endsWith('/')) {
        return new Response(null, { status: 301, headers: {
          'Location': url.pathname + '/' + url.search, 'Cache-Control': 'public, max-age=3600' } });
      }
      /* CONTENT FROM THE CITY WORKER, CHROME FROM HERE.
         Proxying the whole page rendered Campbell's registry entry — nav, name,
         ZIP — onto this domain, because the city worker picks its market from
         the request host and the proxy call arrives on a city host. So it now
         returns a fragment (styles + body, no <html>, no nav) and this worker
         wraps it in nbChrome, the same shell the neighbourhood pages use.
         One renderer for the content, each site supplying its own frame. */
      const slug = decodeURIComponent(pendM[1]).trim().toLowerCase();
      let frag = null;
      try {
        const upstream = await fetch(
          'https://campbellrealestatemarket.com/_ooa/pending/' + encodeURIComponent(slug),
          { cf: { cacheTtl: 300 } });
        if (upstream.ok) frag = await upstream.json();
      } catch (e) { frag = null; }

      if (!frag || frag.ok !== true || !frag.body) {
        return wrapStaticWithSwaps(request, env, hostMk);
      }

      const base = 'https://' + url.host;

      /* Put the reader's own building in the nav. That is the one link they
         actually want: the page is about their building, and a click through
         is the whole point of sending them here.
         Only when the building is catalogued and its page really serves —
         9 of the 29 SF pending addresses match one. A nav item that 404s is
         worse than no nav item, and today has been a long argument for
         checking rather than assuming. */
      let bldgNav = '', bldg = null;
      try {
        const bRes = await fetch(SUPABASE_URL + '/rest/v1/rpc/building_by_address', {
          method: 'POST',
          headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
                     'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ p_address: frag.address || '' }),
        });
        if (bRes.ok) {
          const bj = await bRes.json();
          if (bj && bj.ok === true && bj.slug) {
            bldg = bj;
            bldgNav = '<a href="' + base + '/building/' + encodeURIComponent(bj.slug)
              + '" style="color:#e8a33d">' + esc(bj.name || 'Your building') + '</a>';
          }
        }
      } catch (e) { bldgNav = ''; bldg = null; }

      /* NO BUILDING, NO PAGE.
         This market is a catalogue of buildings. A pending unit in a building
         that is not in the catalogue has nothing to stand on here: no building
         page to click through to, no stack to compare against, and a reader
         who arrives finds a page about somewhere the site does not cover.
         It falls through to the site rather than publishing a page the market
         cannot support. Cataloguing the building makes it appear, with no code
         change. */
      if (!bldg) return wrapStaticWithSwaps(request, env, hostMk);

      const html = nbChrome(
        frag.title || 'A unit in your building just accepted an offer',
        frag.desc || '',
        base + '/pending/' + slug + '/',
        /* nbChrome injects this straight into a ld+json script tag, so null
           would emit `<script type="application/ld+json">null</script>` —
           invalid structured data on every page. A minimal WebPage object is
           both valid and true; the page is noindex either way. */
        JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebPage',
          name: frag.title || '', url: base + '/pending/' + slug + '/' }),
        base,
        (frag.css || '') + frag.body)
        /* nbChrome has a fixed nav, so the building link is spliced into it
           rather than nbChrome growing a parameter every page would ignore. */
        .replace('<nav class="nav">', '<nav class="nav">' + bldgNav);

      return new Response(html, { status: 200, headers: {
        'content-type': 'text/html;charset=utf-8',
        'cache-control': 'private, no-store',
        'x-robots-tag': 'noindex, nofollow' } });
    }

    // /building/<slug>/report → 301 to building page #market section.
    // The dedicated report page is consolidated into the building page's
    // market analysis section; this preserves email-link integrity.
    const reportM = url.pathname.match(/^\/building\/([^\/]+)\/report\/?$/);
    if (reportM && request.method === 'GET') {
      const target = 'https://' + url.host + '/building/' + reportM[1] + '#market';
      return new Response(null, { status: 301, headers: { 'Location': target, 'Cache-Control': 'public, max-age=3600' } });
    }

    // ── Legacy-site 301s ───────────────────────────────────────────────────
    // 53 URLs from the previous site still crawled by Google and returning 404:
    // 26 blog posts, 17 neighborhood pages, 10 misc. Each held age and links,
    // and each has an exact successor here. 404ing them throws that away;
    // 301 moves it onto the page we want ranking. Sourced from the Search
    // Console "Not found (404)" export, 2026-07-31.
    const LEGACY_BLOG = {
      'the-knox-a-fusion-of-artistic-living-and-urban-convenience-in-san-franciscos-dogpatch': '/building/the-knox',
      'the-rowan-industrial-elegance-in-san-franciscos-mission-district': '/building/the-rowan',
      '733-front-the-epitome-of-sophisticated-living-in-jackson-square-ed128': '/building/733-front',
      'the-allure-of-loft-living-embracing-space-and-style-at-200-brannan': '/building/200-brannan',
      'the-residences-at-mira': '/building/mira',
      '400-grove-modern-living-in-the-heart-of-hayes-valley': '/building/400-grove',
      'the-hayes-the-essence-of-modern-living-in-hayes-valley': '/building/the-hayes',
      'the-pacific-redefining-luxury-in-pacific-heights': '/building/the-pacific',
      'arden-luxury-amenities-in-the-heart-of-the-city': '/building/arden',
      'the-belvedere-redefining-luxury-living-in-cow-hollow': '/building/the-belvedere',
      'maison-au-pont-a-fusion-of-modernity-and-french-elegance-in-san-franciscos-marina-district': '/building/maison-au-pont',
      'maison-au-pont-modern-living-meets-french-elegance-in-san-franciscos-marina-district': '/building/maison-au-pont',
      'park-terrace-the-perfect-fusion-of-urban-living-and-natural-splendor-in-mission-bay': '/building/park-terrace',
      'the-tower-at-four-seasons-private-residences': '/building/four-seasons-private-residences',
      'the-washingtonian-a-jewel-in-the-heart-of-pacific-heights-b217d': '/building/the-washingtonian',
      'parc-telegraph-a-haven-of-modern-comfort-in-the-historic-telegraph-hill-4e17b': '/building/parc-telegraph',
      'marina-chateau-where-historical-charm-meets-contemporary-living-in-cow-hollow': '/building/marina-chateau',
      'unionsf-the-epitome-of-modern-living-in-san-franciscos-mission-district': '/building/unionsf',
      'broderick-place-urban-comfort-and-convenience-in-nopa-51d0b': '/building/broderick-place',
      'jackson-towers-a-blend-of-luxury-and-prime-location-in-san-francisco': '/building/jackson-towers',
      'the-comstock-a-beacon-of-mid-century-modern-luxury-in-nob-hill': '/building/the-comstock',
      '2100-green-where-historical-elegance-meets-modern-cow-hollow-living': '/building/2100-green',
      '255-berry-the-epitome-of-urban-serenity-in-mission-bay': '/building/330-berry-st',
    };
    // Legacy pages with no exact successor go to the buildings directory rather
    // than 404 — a relevant hub beats a dead end, and never a redirect loop.
    const LEGACY_PATH = {
      '/homes': '/buildings/', '/about': '/how-it-works/', '/contact': '/how-it-works/',
      '/invest': '/san-francisco-condo-rankings',
      '/affiliate': '/how-it-works/', '/mo': '/', '/condos-in-san-francisco': '/san-francisco-condos',
      // San Francisco is one city: its buy and sell pages are the market hubs (SEO audit S05).
      '/buy-a-condo-in-san-francisco': '/buy', '/sell-a-condo-in-san-francisco': '/sell',
    };
    if (request.method === 'GET') {
      const clean = url.pathname.replace(/\/+$/, '') || '/';
      const blogM = clean.match(/^\/blog\/(.+)$/);
      if (blogM) {
        const t = LEGACY_BLOG[blogM[1]] || '/san-francisco-condos';
        return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + hostMk.domain + t, 'Cache-Control': 'public, max-age=86400' } });
      }
      // Old plural /neighborhoods/<slug> → current singular /neighborhood/<slug>
      const hoodM = clean.match(/^\/neighborhoods\/(.+)$/);
      if (hoodM) {
        const s = hoodM[1].replace(/-\d+$/, '').replace(/-[0-9a-f]{5}$/, '');
        return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + hostMk.domain + '/neighborhood/' + s, 'Cache-Control': 'public, max-age=86400' } });
      }
      if (LEGACY_PATH[clean]) {
        return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + hostMk.domain + LEGACY_PATH[clean], 'Cache-Control': 'public, max-age=86400' } });
      }
      // Old unit URL shape from the previous site.
      const oldHome = clean.match(/^\/homes\/(.+)$/);
      if (oldHome) {
        return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + hostMk.domain + '/buildings/', 'Cache-Control': 'public, max-age=86400' } });
      }
    }

    // Merged-building 301s. 250 King St + 260 King St were merged into one
    // 595-unit development, "The Beacon" (2026-07-01). Preserve inbound links,
    // saved references, and SEO by 301-ing the retired slugs to the canonical.
    const MERGED_SLUGS = { '250-king-st': 'the-beacon', '260-king-st': 'the-beacon' };
    const mergedM = url.pathname.match(/^\/building\/([^\/]+)\/?$/);
    if (mergedM && request.method === 'GET') {
      const canonical = MERGED_SLUGS[mergedM[1].toLowerCase()];
      if (canonical) {
        const target = 'https://' + url.host + '/building/' + canonical + url.search;
        return new Response(null, { status: 301, headers: { 'Location': target, 'Cache-Control': 'public, max-age=3600' } });
      }
    }

/* ─────────────────────────────────────────────────────────────────────────
   (A) ROUTE HANDLER  — paste inside fetch() before the building route match
   ───────────────────────────────────────────────────────────────────────── */

    // /active-listings → server-rendered market grid + map enhancement.
    /* Disclosure reviews published on the city platform (the agent desk) open here; any other
       token falls through to the condo platform's own viewer. */
    if ((url.pathname === '/disclosure' || url.pathname === '/disclosure/') && url.searchParams.get('token')) {
      const tk = url.searchParams.get('token').trim();
      if (/^[A-Za-z0-9_-]{8,120}$/.test(tk)) {
        let page = null;
        try { page = await renderDisclosureSheet(tk); } catch (e) { page = null; }
        if (page) return new Response(page, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, max-age=300', 'X-Robots-Tag': 'noindex' } });
      }
    }

    /* The List's stop link (16 Nov 2026), from every alert email (om-alerts). GET asks with one button, so a mail scanner
       opening the link changes nothing; POST (the button, or a mail app's one-click unsubscribe) turns the alerts off. */
    if (url.pathname === '/off-market/stop' || url.pathname === '/off-market/stop/') {
      const tok = String(url.searchParams.get('u') || '');
      const ok = /^[0-9a-f]{64}$/.test(tok);
      let st = ok ? 'ask' : 'bad';
      if (ok && request.method === 'POST') {
        st = 'bad';
        try {
          const r = await fetchT(SUPABASE_URL + '/rest/v1/rpc/om_vip_unsub', { method: 'POST',
            headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_token: tok }) }, 5000);
          const d = r.ok ? await r.json() : null;
          if (d && d.ok) st = 'done';
        } catch (e) { st = 'bad'; }
      }
      const list = 'The ' + (hostMk.region || 'San Francisco') + ' List';
      const body = st === 'ask'
        ? '<h1>Stop the List&rsquo;s emails?</h1><p>You&rsquo;ll stop getting an email for each new home on ' + list + '. You stay a member: the List is open whenever you sign in.</p>' +
          '<form method="post"><button type="submit">Stop the emails</button></form><p class="alt"><a href="/off-market/?prefs=1#the-list">Change your search instead &rarr;</a></p>'
        : st === 'done'
          ? '<h1>Done.</h1><p>You won&rsquo;t get these emails any more. You&rsquo;re still a member of ' + list + ', and you can turn them back on from &ldquo;Your searches &amp; alerts&rdquo; on the List.</p><p class="alt"><a href="/off-market/#the-list">Back to the List &rarr;</a></p>'
          : '<h1>That link has expired.</h1><p>Sign in on the List and open &ldquo;Your searches &amp; alerts&rdquo; to change your emails.</p><p class="alt"><a href="/off-market/#the-list">Go to the List &rarr;</a></p>';
      const css = '<meta name="robots" content="noindex,nofollow"><style>.vs{min-height:72vh;display:flex;align-items:center;justify-content:center;padding:120px 20px 80px;background:#0b0d12;color:#f3ede0}' +
        '.vs-in{max-width:560px;text-align:center;border:1px solid rgba(217,154,78,.42);border-radius:4px;padding:44px 32px}' +
        '.vs-ey{font-family:"JetBrains Mono",monospace;font-size:.6rem;letter-spacing:.28em;text-transform:uppercase;color:#d99a4e}' +
        '.vs h1{font-family:"Playfair Display",serif;font-weight:500;font-size:clamp(1.9rem,5vw,2.6rem);margin:14px auto 0;max-width:none;color:#f3ede0}' +
        '.vs p{color:#c6cbd6;line-height:1.65;margin:14px 0 0}.vs form{margin-top:26px}' +
        '.vs button{width:auto;min-height:48px;padding:13px 28px;border:0;border-radius:999px;background:linear-gradient(180deg,#e2a85c,#b06f24);color:#fff;font:600 .95rem "DM Sans",system-ui,sans-serif;cursor:pointer}' +
        '.vs .alt a{color:#e8c58a;font-weight:600}</style>\n';
      const html = cityHead(list + ': emails | Condo Market SF', 'Stop or change the emails from ' + list + '.', 'https://www.sanfranciscocondomarket.com/off-market/', css) +
        cityNav('offmarket') + '<section class="vs"><div class="vs-in"><div class="vs-ey">' + list + '</div>' + body + '</div></section>\n' + cityTail('');
      return new Response(applyMarketSwaps(html, hostMk), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
    }

    /* Off Market (City Markets UI): counts only - never a price. */
    if (url.pathname === '/off-market' || url.pathname === '/off-market/') {
      let payload = { buildings: [], totals: {}, hoods: [] };
      const aMk = A_MARKET_ID_BY_TAG[hostMk.tag] || 0;
      const aRpcOm = (fn, body) => aMk ? fetchT(SB_A_URL + '/rest/v1/rpc/' + fn, {
        method: 'POST',
        headers: { 'apikey': SB_A_KEY, 'Authorization': 'Bearer ' + SB_A_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify(body),
      }, 1500).then((r) => r.ok ? r.json() : null).catch(() => null) : Promise.resolve(null);
      /* Featured (premium distribution + signed listing agreement) and the Exchange, from the city platform.
         Neither is worth a failed page: without them the map simply has no Exchange pins. */
      const featP = aRpcOm('exchange_featured_public', { p_market_id: aMk });
      const exP = aRpcOm('exchange_public_teaser', { p_market_id: aMk });
      try {
        const r = await fetch(SUPABASE_URL + '/rest/v1/rpc/offmarket_page_payload', {
          method: 'POST',
          headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ p_market_domain: hostMk.domain }),
        });
        if (r.ok) payload = (await r.json()) || payload;
      } catch (e) {}
      const [featR, exR] = await Promise.all([featP, exP]);
      payload.featured = Array.isArray(featR) ? featR : [];
      payload.exchange = exR && Array.isArray(exR.listings) ? exR.listings : [];
      payload.hubPages = !!hostMk.hubPages;
      payload.om = { domain: hostMk.domain, aMarket: A_MARKET_ID_BY_TAG[hostMk.tag] || 0 };
      payload.region = hostMk.region || 'San Francisco';   // the List's name and crest
      const html = applyMarketSwaps(renderOffMarket(payload), hostMk);
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
    }

    /* /account/off-market/ (Tim, 16 Oct 2026): "Investor Exchange, make me move + coming soon listings all
       display inside the user account > can click property cards, request disclosures, request comps,
       schedule a tour, etc > agent gets notified". The account dashboard is the city app, which this repo
       does not touch, so the member's off-market list lives here, on the condo site's own sign-in. The HTML
       is the same for everyone; the listings are drawn in the browser from offmarket_member_payload. */
    if (url.pathname === '/account/off-market' || url.pathname === '/account/off-market/') {
      if (url.pathname === '/account/off-market') return Response.redirect(url.origin + '/account/off-market/' + url.search, 301);
      let payload = { buildings: [], totals: {}, hoods: [] };
      try {
        const r = await fetchT(SUPABASE_URL + '/rest/v1/rpc/offmarket_page_payload', {
          method: 'POST',
          headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ p_market_domain: hostMk.domain }),
        }, 2500);
        if (r.ok) payload = (await r.json()) || payload;
      } catch (e) {}
      payload.hubPages = !!hostMk.hubPages;
      payload.om = { domain: hostMk.domain, aMarket: A_MARKET_ID_BY_TAG[hostMk.tag] || 0 };
      const html = applyMarketSwaps(renderAccountOffMarket(payload), hostMk);
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Robots-Tag': 'noindex' } });
    }

    /* City Markets UI: the city Active Listings page on the condo's own listings. */
    if (url.pathname === '/active-listings' || url.pathname === '/active-listings/') {
      let listings = [];
      try {
        const alRes = await fetch(SUPABASE_URL + '/rest/v1/rpc/active_listings_page', {
          method: 'POST',
          headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({ p_market_slug: hostMk.slug }),
        });
        if (alRes.ok) { const p = await alRes.json(); listings = newestPerHome((p && p.listings) ? p.listings : []); }
      } catch (e) { listings = []; }
      const foot = await cityFooterData(hostMk.domain);
      const rows = condoActiveListingsRows(listings);
      /* My Listings (Tim, 16 Oct 2026): what the agent Featured on this market (Platform A). */
      const aMk = A_MARKET_ID_BY_TAG[hostMk.tag] || 0;
      if (aMk) {
        try {
          const fr = await fetchT(SB_A_URL + '/rest/v1/rpc/lm_featured_public', { method: 'POST',
            headers: { 'apikey': SB_A_KEY, 'Authorization': 'Bearer ' + SB_A_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ p_market_id: aMk }) }, 2000);
          if (fr.ok) condoMergeFeatured(rows, await fr.json());
        } catch (e) { /* the page renders without them */ }
      }
      const html = applyMarketSwaps(renderActiveListingsCity(condoActiveListingsMarket(hostMk, rows, foot), rows, foot), hostMk);
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=120' } });
    }


    // /listing/<mls> → server-rendered standalone active-listing page.
    const lm = url.pathname.match(/^\/listing\/([^\/]+)\/?$/);
    if (lm) {
      const mls = decodeURIComponent(lm[1]).trim().toUpperCase();
      let d = null;
      try {
        const res = await fetch(SUPABASE_URL + '/rest/v1/rpc/listing_detail', {
          method: 'POST',
          headers: {
            'apikey': SUPABASE_ANON_KEY,
            'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify({ p_mls: mls }),
        });
        if (res.ok) d = await res.json();
      } catch (e) { d = null; }

      // No live listing: 301 to the unit or building it was in (S24), else the static 404.
      if (!d || !d.mls) {
        const rd = await listingRedirect(url, hostMk, mls);
        if (rd) return rd;
        return wrapStaticWithSwaps(request, env, hostMk);
      }
      if (url.pathname.endsWith('/') && request.method === 'GET') {
        return new Response(null, { status: 301, headers: { 'Location': url.pathname.replace(/\/+$/, '') + url.search, 'Cache-Control': 'public, max-age=86400' } });
      }

      // Cross-domain canonical: a listing whose market differs from the host
      // 301s to its correct domain, mirroring the building rule.
      const lMkt = (d.market_slug && MARKETS) ? (d.market_slug.indexOf('silicon') !== -1 ? MARKETS.sv : MARKETS.sf) : null;
      const lMktDomain = lMkt ? lMkt.domain : null;
      const hostIsKnownMarketL = Object.prototype.hasOwnProperty.call(MARKET_BY_HOST, url.hostname.toLowerCase());
      if (hostIsKnownMarketL && lMktDomain && lMktDomain !== hostMk.domain) {
        const target = 'https://www.' + lMktDomain + '/listing/' + encodeURIComponent(mls) + url.search;
        return new Response(null, { status: 301, headers: { 'Location': target, 'Cache-Control': 'public, max-age=600' } });
      }

      /* City Markets UI: the unit, then its building. */
      const lmPhotos = Array.isArray(d.photos) ? d.photos.map((p) => p && p.url).filter(Boolean) : [];
      const [bcard, foot, reportsHtml] = await Promise.all([
        listingBuildingCard(d.building_slug), cityFooterData(hostMk.domain),
        listingReportsSection({ mls_number: d.mls, address_raw: d.address || '', address_norm: d.address || '', photos: lmPhotos,
          building_slug: d.building_slug || null, building_name: d.building_name || '', unit: d.unit || null }, lMkt || hostMk).catch(() => ''),
      ]);
      const listingHtml = applyMarketSwaps(renderListingCity(d, bcard, foot, reportsHtml), hostMk);
      return new Response(listingHtml, {
        status: 200,
        headers: {
          'content-type': 'text/html;charset=utf-8',
          'cache-control': 'public, max-age=120, s-maxage=300',
        },
      });
    }

    // Location SEO pages: /condos-in-<city>, /buy-a-condo-in-<city>, /sell-a-condo-in-<city>
    // Slash form first, and only the slash form: with an optional slash this regex
    // took '/condos-in-campbell' as slug '-campbell' and every city page 404'd (S05).
    const cityM = url.pathname.match(/^\/(condos-in|buy-a-condo-in|sell-a-condo-in)\/([^\/]+)\/?$/)
               || url.pathname.match(/^\/(condos-in|buy-a-condo-in|sell-a-condo-in)-([^\/]+)\/?$/);
    if (cityM) {
      const intentMap = { 'condos-in': 'browse', 'buy-a-condo-in': 'buy', 'sell-a-condo-in': 'sell' };
      const intent = intentMap[cityM[1]];
      const citySlug = decodeURIComponent(cityM[2]).trim().toLowerCase();
      const cityData = await fetchCityData(citySlug, hostMk);
      if (!cityData) {
        return wrapStaticWithSwaps(request, env, hostMk);
      }
      // Cross-domain: city belongs to a market different from host → 301.
      if (cityData.market && cityData.market.domain && cityData.market.domain !== hostMk.domain &&
          Object.prototype.hasOwnProperty.call(MARKET_BY_HOST, url.hostname.toLowerCase())) {
        const target = 'https://www.' + cityData.market.domain + url.pathname + url.search;
        return new Response(null, { status: 301, headers: { 'Location': target, 'Cache-Control': 'public, max-age=3600' } });
      }
      const html = applyMarketSwaps(renderCityPage(hostMk, cityData, intent, await fetchFooterData(hostMk)), hostMk);
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' } });
    }

    // Investor Exchange — the tenant-occupied marketplace.
    if (url.pathname === '/investor-exchange' || url.pathname === '/investor-exchange/') {
      if (url.pathname === '/investor-exchange' && request.method === 'GET') {
        return new Response(null, { status: 301, headers: { 'Location': '/investor-exchange/' + url.search, 'cache-control': 'public, max-age=3600' } });
      }
      const html = applyMarketSwaps(renderInvestorExchange(hostMk, await fetchFooterData(hostMk)), hostMk);
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' } });
    }

    // Market-level buy / sell hubs.
    if (url.pathname === '/buy' || url.pathname === '/buy/' || url.pathname === '/sell' || url.pathname === '/sell/') {
      const intent = (url.pathname.indexOf('buy') !== -1) ? 'buy' : 'sell';
      const cities = await fetchMarketCities(hostMk);
      const html = applyMarketSwaps(renderBuySellHub(hostMk, cities, intent, await fetchFooterData(hostMk)), hostMk);
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' } });
    }

    // Unit pages: /building/<slug>/unit/<unit> (SEO audit S23).
    const unitM = url.pathname.match(/^\/building\/([^\/]+)\/unit\/([^\/]+)\/?$/);
    if (unitM && request.method === 'GET') return handleUnitRoute(request, env, hostMk, url, unitM);
    // Unit maps quote the building page's 12-month figure with its sample (S21).
    const umM = url.pathname.match(/^\/building\/([^\/]+)\/unit-map(?:\.html)?\/?$/);
    if (umM && request.method === 'GET') return handleUnitMap(request, env, hostMk, decodeURIComponent(umM[1]).toLowerCase());

    const m = url.pathname.match(/^\/building\/([^\/]+)\/?$/);

    if (!m) {
      if (request.method === 'GET') {
        if (isHomePath(url.pathname))  return renderChrome(request, env, 'home');
        if (isIntelPath(url.pathname)) return renderChrome(request, env, 'intel');
        return wrapStaticWithSwaps(request, env, hostMk);
      }
      return env.ASSETS.fetch(request);
    }

    const slug = decodeURIComponent(m[1]).trim().toLowerCase();

    let payload = null, payloadFailed = false;
    try {
      const res = await fetchT(SUPABASE_URL + '/rest/v1/rpc/building_page_payload', {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({ p_slug: slug }),
      }, 3000);
      if (res.ok) payload = await res.json(); else payloadFailed = res.status >= 500;
    } catch (e) {
      payload = null; payloadFailed = true;
    }
    /* A slow or failed database is not a missing building: say so with a 503
       (temporary) instead of serving the 404 page for a real URL. */
    if (payloadFailed) {
      return new Response('<!doctype html><meta charset="utf-8"><title>Temporarily unavailable</title><p>This page is temporarily unavailable. Please try again in a moment.</p>',
        { status: 503, headers: { 'content-type': 'text/html;charset=utf-8', 'retry-after': '30', 'cache-control': 'no-store' } });
    }

    if (!payload || payload.is_live !== true) {
      return wrapStaticWithSwaps(request, env, hostMk);
    }

    /* ONE URL PER BUILDING (SEO audit S19). Another market's building, an alias, a retired
       slug (building_slug_redirects) and the trailing-slash form all 301 to
       /building/<slug> with no slash, the form the canonical tag and sitemap use. The
       query string is kept. Preview hosts render in place. */
    {
      const bDom = (payload.market && payload.market.domain) || hostMk.domain;
      const hostKnown = Object.prototype.hasOwnProperty.call(MARKET_BY_HOST, url.hostname.toLowerCase());
      if (request.method === 'GET' && ((hostKnown && bDom !== hostMk.domain) || payload.is_alias === true || url.pathname !== '/building/' + payload.slug)) {
        const origin = (hostKnown && bDom !== hostMk.domain) ? 'https://www.' + bDom : 'https://' + url.host;
        return new Response(null, { status: 301, headers: { 'Location': origin + '/building/' + payload.slug + url.search, 'Cache-Control': 'public, max-age=86400' } });
      }
    }

    /* Disclosure teaser and Exchange teaser from Platform A, in parallel.
     * Non-blocking by design: if A is slow or down the building page renders
     * exactly as it does today, minus the blocks A feeds. Both are worth having;
     * neither is worth a 500 on the page.
     *
     * building_exchange_teaser says that a unit here is on the Investor Exchange
     * and never which one: no unit address, no listing slug, no member link come
     * back, only size and the cover photo. What the page blurs is placeholder
     * text, so nothing hidden is ever in the HTML. */
    const footP = fetchFooterData(hostMk);   // in parallel with the teasers (S11d)
    /* Coming soon in this building (Tim, 16 Oct 2026): shown BEFORE the active listings. The public
       answer is size and date only; the unit, price and photos come to members in the browser. */
    const csP = fetchT(SUPABASE_URL + '/rest/v1/rpc/building_coming_soon_public', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_slug: payload.slug }),
    }, 1200).then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
    /* The off-market section (Tim, 17 Oct 2026): owners' numbers here (a count; unit and number are
       members-only) and the market's totals for the empty state. */
    const omPubP = fetchT(SUPABASE_URL + '/rest/v1/rpc/building_offmarket_public', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_slug: payload.slug }),
    }, 1200).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    /* floor plans & unit mix from recorded sales (27 Nov 2026); a slow answer drops the section, never the page */
    const fpP = fetchT(SUPABASE_URL + '/rest/v1/rpc/building_floorplans', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_slug: payload.slug }),
    }, 1500).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    let exMarketN = 0;
    let disclosure = null;
    let exchange = null;
    let review = null;   // the building's newest published review (Tim, 13 Oct 2026)
    const aMarketId = A_MARKET_ID_BY_TAG[hostMk.tag];
    if (aMarketId) {
      const aRpc = function (fn, body) {
        return fetchT(SB_A_URL + '/rest/v1/rpc/' + fn, {
          method: 'POST',
          headers: {
            'apikey': SB_A_KEY,
            'Authorization': 'Bearer ' + SB_A_KEY,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify(body),
        }, 1200).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
      };
      const both = await Promise.all([
        aRpc('building_disclosure_teaser', { p_market_id: aMarketId, p_tract_slug: slug }),
        aRpc('building_exchange_teaser', { p_market_id: aMarketId, p_slug: slug }),
        aRpc('building_review_latest', { p_market_id: aMarketId, p_slug: slug }),
        aRpc('exchange_public_teaser', { p_market_id: aMarketId }),
      ]);
      if (both[0] && both[0].has_review === true) disclosure = both[0];
      if (both[1] && Array.isArray(both[1].listings) && both[1].listings.length) exchange = both[1];
      if (both[2] && both[2].ok === true && both[2].slug) review = both[2];
      if (both[3] && Array.isArray(both[3].listings)) exMarketN = both[3].listings.length;
    }
    payload.disclosure = disclosure;
    payload.exchange = exchange;
    payload.review = review;

    // Cross-domain canonical enforcement: if this building belongs to a different
    // market than the host being requested, 301 to the correct domain. This is
    // what moves SV buildings out of the SF domain's index (and vice versa).
    // Only redirect when the current host is a KNOWN market host, so Cloudflare
    // preview URLs (*.pages.dev) and unknown hosts render in place without looping.
    const bMktDomain = payload.market && payload.market.domain;
    const hostIsKnownMarket = Object.prototype.hasOwnProperty.call(MARKET_BY_HOST, url.hostname.toLowerCase());
    if (hostIsKnownMarket && bMktDomain && bMktDomain !== hostMk.domain) {
      const target = 'https://www.' + bMktDomain + '/building/' + payload.slug + url.search;
      return new Response(null, { status: 301, headers: { 'Location': target, 'Cache-Control': 'public, max-age=3600' } });
    }

    payload.footerData = await footP;
    payload.coming_soon = await csP;
    payload.omPub = Object.assign({ mmm: 0, market_cs: 0, market_cs_buildings: 0, market_mmm: 0 }, (await omPubP) || {}, { market_ex: exMarketN });
    payload.floorplans = await fpP;
    payload.om = { domain: hostMk.domain, aMarket: A_MARKET_ID_BY_TAG[hostMk.tag] || 0 };
    try { payload.news = newsAbout(await newsIndexCached(hostMk), payload.name, payload.street, payload.slug, 3); } catch (e) { payload.news = []; }
    const bodyHtml = applyMarketSwaps(renderBuilding(payload), hostMk);
    return new Response(bodyHtml, {
      status: 200,
      headers: {
        'content-type': 'text/html;charset=utf-8',
        'cache-control': 'public, max-age=120, s-maxage=300',
      },
    });
}

/* ----------------------------- helpers ----------------------------------- */
async function renderSitemap(mk) {
  const base = 'https://www.' + mk.domain;
  let rows = [];
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/rpc/sitemap_buildings', {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({ p_market_tag: mk.tag }),
    });
    if (res.ok) rows = await res.json();
  } catch (e) { rows = []; }

  // '/buildings/' is not listed: it is the home page, and declares '/' as its canonical.
  // Canonical forms only (S77): /active-listings/ declares the slash form.
  const staticUrls = ['/', '/intelligence/', '/how-it-works/', '/active-listings/', '/off-market/', '/off-market/buy/', '/off-market/sell/', '/buy', '/sell',
    '/how-it-works/sell-with-tenants/', '/how-it-works/1031-exchange/', '/how-it-works/valuations/', '/calculate-payout-from-condo-sale/',
    '/methodology/', '/history/', '/owner-signup/', '/investor-exchange/'];
  if (mk.tag === 'sf') staticUrls.push('/press/');
  if (mk.tag === 'sf') staticUrls.push('/san-francisco-condo-rankings');
  if (mk.tag === 'sf') staticUrls.push('/san-francisco-condo-market-stats');
  if (mk.tag === 'sf') staticUrls.push('/san-francisco-condos');
  if (mk.tag === 'sf') staticUrls.push('/neighborhoods');
  // per-neighborhood detail URLs (SF)
  let nbRows = [];
  if (mk.tag === 'sf') {
    nbRows = await callReportRpc('neighborhoods_index', { p_market_domain: mk.domain });
  }
  // City + buy/sell intent pages for every city in this market.
  const footerData = await fetchFooterData(mk);
  const cityList = (footerData && footerData.cities) ? footerData.cities : [];
  // Active listing pages for this market.
  let activeListings = [];
  try {
    const alRes = await fetch(SUPABASE_URL + '/rest/v1/rpc/active_listings_page', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_market_slug: mk.slug }),
    });
    if (alRes.ok) { const p = await alRes.json(); activeListings = (p && p.listings) ? p.listings : []; }
  } catch (e) { activeListings = []; }

  const today = new Date().toISOString().slice(0, 10);
  const urlsXml = [];
  // News and reports live in /sitemap-news.xml, paged until exhausted (S42).
  for (const u of staticUrls) {
    urlsXml.push('<url><loc>' + base + u + '</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>');
  }
  // City pages (browse + buy + sell). Not for San Francisco: SF is served by
  // /san-francisco-condos, /buy and /sell (listed above), and its city pages
  // 404 or redirect — a sitemap must list only URLs that answer 200 (24 Sep 2026).
  for (const c of (mk.tag === 'sf' ? [] : cityList)) {
    urlsXml.push('<url><loc>' + base + '/condos-in-' + c.slug + '</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>');
    urlsXml.push('<url><loc>' + base + '/buy-a-condo-in-' + c.slug + '</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>');
    urlsXml.push('<url><loc>' + base + '/sell-a-condo-in-' + c.slug + '</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>');
  }
  for (const r of (rows || [])) {
    const lm = r.updated_at ? String(r.updated_at).slice(0, 10) : today;
    // No trailing slash: this must match the canonical the building page emits
    // ('/building/<slug>'). Listing the slashed form made Google crawl both,
    // file 91 pages as "alternate page with proper canonical", and split
    // impressions across two URLs on the site's highest-volume query.
    urlsXml.push('<url><loc>' + base + '/building/' + r.slug + '</loc><lastmod>' + lm + '</lastmod><changefreq>weekly</changefreq><priority>0.7</priority></url>');
  }
  // Active listing detail pages (fresh — listings change often).
  for (const a of activeListings) {
    // No lastmod: stamping every URL with today's date teaches Google to ignore lastmod site-wide.
    if (a && a.mls) urlsXml.push('<url><loc>' + base + '/listing/' + a.mls + '</loc><changefreq>daily</changefreq><priority>0.6</priority></url>');
  }
  for (const n of (nbRows || [])) {
    urlsXml.push('<url><loc>' + base + '/neighborhood/' + hoodSlug(n.neighborhood) + '</loc><changefreq>weekly</changefreq><priority>0.7</priority></url>');
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urlsXml.join('\n') + '\n</urlset>\n';
  return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600, s-maxage=86400' } });
}

/* ----------------------- data hub: neighborhoods ------------------------ */
function hoodSlug(name) {
  return String(name || '').toLowerCase().trim()
    .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

async function renderNeighborhoodsHub(mk) {
  const DOMAIN = 'sanfranciscocondomarket.com';
  if (mk.tag !== 'sf') {
    return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + DOMAIN + '/neighborhoods', 'Cache-Control': 'public, max-age=3600' } });
  }
  const base = 'https://www.' + DOMAIN;
  const canonical = base + '/neighborhoods';
  const updated = new Date().toISOString().slice(0, 10);
  const rows = await callReportRpc('neighborhoods_index', { p_market_domain: DOMAIN });
  const list = Array.isArray(rows) ? rows : [];

  const cards = list.map(function (n) {
    const stat = n.is_thin
      ? '<div class="nstat thin">Limited recent sales</div>'
      : '<div class="nstat">' + (money(n.median_psf) || '\u2014') + '<span>/sqft median</span></div>';
    return '<a class="ncard" href="' + base + '/neighborhood/' + hoodSlug(n.neighborhood) + '">' +
      '<div class="nname">' + esc(n.neighborhood) + '</div>' + stat +
      '<div class="nmeta">' + intc(n.building_count) + ' building' + (n.building_count == 1 ? '' : 's') +
      ' \u00b7 ' + intc(n.sales_12mo) + ' sales / 12mo</div></a>';
  }).join('');

  const itemListEls = list.map(function (n, i) {
    return { '@type': 'ListItem', position: i + 1, url: base + '/neighborhood/' + hoodSlug(n.neighborhood), name: n.neighborhood };
  });
  const jsonld = { '@context': 'https://schema.org', '@type': 'ItemList',
    name: 'San Francisco Condo Neighborhoods', numberOfItems: list.length, itemListElement: itemListEls };

  const title = 'San Francisco Condo Market by Neighborhood';
  const desc  = 'Condo market data for ' + intc(list.length) + ' San Francisco neighborhoods\u2014median price per square foot, sales volume, and the buildings in each. Compare neighborhoods side by side.';

  const html = nbChrome(title, desc, canonical, jsonld, base,
    '<div class="hero"><div class="wrap">' +
    '<p class="kick">San Francisco · Neighborhoods</p>' +
    '<h1>San Francisco Condos by Neighborhood</h1>' +
    '<p class="lede">The condo market varies block to block. Here\u2019s every San Francisco neighborhood we catalog\u2014its median price per square foot, recent sales activity, and the buildings within it. Tap any neighborhood for the full breakdown, or compare two side by side on the intelligence page.</p>' +
    '<p class="upd">' + intc(list.length) + ' neighborhoods · updated ' + updated + '</p></div></div>' +
    '<div class="wrap"><p class="links"><a href="' + base + '/intelligence/">Compare neighborhoods \u2192</a><a href="' + base + '/san-francisco-condo-rankings">Rankings \u2192</a></p>' +
    '<div class="ngrid">' + cards + '</div>' +
    '<p class="method">Median price per square foot is computed from recorded sales over the trailing twelve months; neighborhoods with fewer than five recent sales show activity counts only, not a median. McMullen Properties LLC \u00b7 CA DRE #02016832.</p>' +
    '<div style="height:50px"></div></div>');
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' } });
}

// Fetch a city's catalogued buildings (+ derive simple aggregates) via embedded filter.
async function fetchCityData(citySlug, hostMk) {
  try {
    // City meta
    const cRes = await fetch(SUPABASE_URL + '/rest/v1/cities?slug=eq.' + encodeURIComponent(citySlug) +
      '&select=slug,display_name,state,domain,market_status&limit=1',
      { headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Accept': 'application/json' } });
    if (!cRes.ok) return null;
    const cArr = await cRes.json();
    if (!Array.isArray(cArr) || !cArr.length) return null;
    const city = cArr[0];

    // Buildings in the city (embedded cities.slug filter; buildings_public_select = true)
    const bRes2 = await fetch(SUPABASE_URL + '/rest/v1/buildings?select=slug,display_name,neighborhood,unit_count,year_built,hero_image_url,cities!inner(slug)&cities.slug=eq.' +
      encodeURIComponent(citySlug) + '&is_catalogued=eq.true&slug=not.like.*-eichlers&display_name=not.ilike.*eichler*&order=unit_count.desc.nullslast',
      { headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Accept': 'application/json' } });
    let buildings = [];
    if (bRes2.ok) buildings = await bRes2.json();
    if (!Array.isArray(buildings) || !buildings.length) return null;

    // Group by neighborhood
    const byHood = {};
    let units = 0;
    buildings.forEach(function (b) {
      if (b.unit_count) units += Number(b.unit_count);
      const h = b.neighborhood || '';
      (byHood[h] = byHood[h] || []).push(b);
    });

    // Determine market for cross-domain + branding
    const mkt = (city.domain && MARKET_BY_HOST[city.domain]) ? MARKETS[MARKET_BY_HOST[city.domain]]
              : (citySlug === 'san-francisco' ? MARKETS.sf : MARKETS.sv);

    return { city: city, buildings: buildings, byHood: byHood, totalUnits: units, market: mkt };
  } catch (e) { return null; }
}

// All cities in a market that have catalogued buildings (for buy/sell hubs + footer).
async function fetchMarketCities(hostMk) {
  try {
    // Cities whose buildings are catalogued; simplest: pull catalogued buildings w/ city, aggregate.
    const res = await fetch(SUPABASE_URL + '/rest/v1/buildings?select=cities!inner(slug,display_name,domain)&is_catalogued=eq.true&slug=not.like.*-eichlers&display_name=not.ilike.*eichler*&limit=2000',
      { headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Accept': 'application/json' } });
    if (!res.ok) return [];
    const rows = await res.json();
    const counts = {};
    (rows || []).forEach(function (r) {
      const c = r.cities; if (!c || !c.slug) return;
      // market filter by domain
      const cMkt = (c.domain && MARKET_BY_HOST[c.domain]) ? MARKET_BY_HOST[c.domain] : (c.slug === 'san-francisco' ? 'sf' : 'sv');
      if (cMkt !== hostMk.tag) return;
      if (!counts[c.slug]) counts[c.slug] = { slug: c.slug, name: c.display_name, n: 0 };
      counts[c.slug].n++;
    });
    return Object.keys(counts).map(function (k) { return counts[k]; }).sort(function (a, b) { return b.n - a.n; });
  } catch (e) { return []; }
}


/* ── (C) RENDER FUNCTIONS — paste near renderNeighborhoodDetail() ────────── */

function renderCityPage(mk, data, intent, footerData) {
  // SF defaults; applyMarketSwaps recolors/renames for SV.
  const region   = 'San Francisco';
  const tag      = 'sf';
  const domain   = 'sanfranciscocondomarket.com';
  const brand    = 'Condo Market SF';

  const city     = data.city;
  const cityName = esc(city.display_name);
  const citySlug = esc(city.slug);
  const bldgs    = data.buildings;
  const byHood   = data.byHood;
  const nBldgs   = bldgs.length;
  const nUnits   = data.totalUnits;
  const nHoods   = Object.keys(byHood).filter(function (h) { return h; }).length;

  // Intent-specific copy
  let kicker, h1, lede, intentPath, ctaLabel, ctaHref;
  if (intent === 'buy') {
    kicker = 'Buy a condo in ' + cityName;
    h1 = 'Buy a condo in <em>' + cityName + '</em>';
    lede = 'Every condo building in ' + cityName + ', with ten years of sale history, owner tenure, and live activity \u2014 so you can buy with the full picture, not just what\u0027s listed. On Condo Market, every unit is available for the right price, listed or not.';
    intentPath = 'buy-a-condo-in-';
    ctaLabel = 'Browse active listings';
    ctaHref = '/active-listings';
  } else if (intent === 'sell') {
    kicker = 'Sell a condo in ' + cityName;
    h1 = 'Sell a condo in <em>' + cityName + '</em>';
    lede = 'Thinking of selling in ' + cityName + '? See every recorded sale in your building and what owners are asking now, and name a price privately \u2014 without listing publicly until you choose to.';
    intentPath = 'sell-a-condo-in-';
    ctaLabel = 'Calculate your payout';
    ctaHref = '/calculate-payout-from-condo-sale';
  } else {
    kicker = 'Condos in ' + cityName;
    h1 = 'Condos in <em>' + cityName + '</em>';
    lede = 'Every condominium building in ' + cityName + ' \u2014 ' + intc(nBldgs) + ' building' + (nBldgs === 1 ? '' : 's') + (nUnits ? ', ' + intc(nUnits) + ' homes' : '') + ' \u2014 with ten years of sales, owner tenure, and live market intelligence.';
    intentPath = 'condos-in-';
    ctaLabel = 'Browse active listings';
    ctaHref = '/active-listings';
  }

  // Building cards grouped by neighborhood (or flat if no hoods)
  const hoodNames = Object.keys(byHood).sort(function (a, b) {
    if (!a) return 1; if (!b) return -1; return byHood[b].length - byHood[a].length;
  });
  function bldgCard(b) {
    const img = b.hero_image_url
      ? '<img class="cl-card-img" src="' + esc(b.hero_image_url) + '" alt="' + esc(b.display_name) + '" loading="lazy" onerror="this.style.display=\'none\';">'
      : '<div class="cl-card-img cl-card-img--ph"></div>';
    const meta = [];
    if (b.unit_count != null) meta.push(intc(b.unit_count) + ' units');
    if (b.year_built != null) meta.push('Built ' + b.year_built);
    return '<a class="cl-card" href="/building/' + esc(b.slug) + '">' + img +
      '<div class="cl-card-body"><div class="cl-card-name">' + esc(b.display_name) + '</div>' +
      (b.neighborhood ? '<div class="cl-card-hood">' + esc(b.neighborhood) + '</div>' : '') +
      (meta.length ? '<div class="cl-card-meta">' + meta.join(' \u00b7 ') + '</div>' : '') +
      '</div></a>';
  }
  let bldgSections = '';
  const realHoods = hoodNames.filter(function (h) { return h; });
  if (realHoods.length > 1) {
    bldgSections = realHoods.map(function (h) {
      return '<div class="cl-hood-group"><h3 class="cl-hood-title">' + esc(h) + ' <span class="cl-hood-count">' + byHood[h].length + '</span></h3>' +
        '<div class="cl-grid">' + byHood[h].map(bldgCard).join('') + '</div></div>';
    }).join('');
    if (byHood['']) bldgSections += '<div class="cl-hood-group"><div class="cl-grid">' + byHood[''].map(bldgCard).join('') + '</div></div>';
  } else {
    bldgSections = '<div class="cl-grid">' + bldgs.map(bldgCard).join('') + '</div>';
  }

  // Cross-intent links (buy ↔ sell ↔ browse) for this city
  const crossLinks =
    '<div class="cl-cross">' +
    (intent !== 'browse' ? '<a href="/condos-in-' + citySlug + '">All condos in ' + cityName + '</a>' : '') +
    (intent !== 'buy'    ? '<a href="/buy-a-condo-in-' + citySlug + '">Buy a condo in ' + cityName + '</a>' : '') +
    (intent !== 'sell'   ? '<a href="/sell-a-condo-in-' + citySlug + '">Sell a condo in ' + cityName + '</a>' : '') +
    '</div>';

  // SEO
  const title = (intent === 'buy' ? 'Buy a Condo in ' + cityName : intent === 'sell' ? 'Sell a Condo in ' + cityName : 'Condos in ' + cityName) +
    ' \u00b7 ' + brand;
  const metaDesc = esc(
    (intent === 'buy' ? 'Buy a condo in ' + city.display_name + ': ' : intent === 'sell' ? 'Sell a condo in ' + city.display_name + ': ' : 'Condos in ' + city.display_name + ': ') +
    intc(nBldgs) + ' buildings' + (nUnits ? ', ' + intc(nUnits) + ' homes' : '') + ', ten years of sales history, owner tenure, and live market intelligence on Condo Market.'
  );
  const canonical = 'https://www.' + domain + '/' + (intent === 'buy' ? 'buy-a-condo-in-' : intent === 'sell' ? 'sell-a-condo-in-' : 'condos-in-') + citySlug;

  // JSON-LD: CollectionPage + ItemList of buildings + breadcrumb
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    'name': title,
    'url': canonical,
    'description': metaDesc,
    'about': { '@type': 'Place', 'name': city.display_name + ', CA' },
    'mainEntity': {
      '@type': 'ItemList',
      'numberOfItems': nBldgs,
      'itemListElement': bldgs.slice(0, 25).map(function (b, i) {
        return { '@type': 'ListItem', 'position': i + 1, 'name': b.display_name, 'url': 'https://www.' + domain + '/building/' + b.slug };
      }),
    },
  };
  const jsonLdScript = '<script type="application/ld+json">' + JSON.stringify(jsonLd).replace(/</g, '\\u003c') + '</script>';

  const CL_CSS =
    '.cl-hero{padding:48px 0 8px}' +
    '.cl-kick{font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#C2410C;font-weight:700;margin:0 0 10px}' +
    '.cl-h1{font-family:"Playfair Display",Georgia,serif;font-size:44px;line-height:1.08;color:#22262f;margin:0;letter-spacing:-.015em}' +
    '.cl-h1 em{font-style:italic;color:#C2410C}' +
    '.cl-lede{font-size:16px;line-height:1.6;color:#5d6575;max-width:680px;margin:18px 0 0}' +
    '.cl-stats{display:flex;gap:32px;margin:28px 0 0;flex-wrap:wrap}' +
    '.cl-stat .cl-stat-v{font-family:"Playfair Display",Georgia,serif;font-size:28px;color:#22262f;font-weight:700}' +
    '.cl-stat .cl-stat-l{font-size:12px;color:#5d6575;letter-spacing:.04em}' +
    '.cl-ctarow{display:flex;gap:14px;flex-wrap:wrap;margin:26px 0 0}' +
    '.cl-btn{display:inline-block;background:#9fb4d8;color:#ffffff;font-weight:600;font-size:14px;padding:13px 26px;border-radius:999px;text-decoration:none}' +
    '.cl-btn-ghost{display:inline-block;border:1px solid rgba(34,38,47,0.28);color:#22262f;font-weight:600;font-size:14px;padding:13px 26px;border-radius:999px;text-decoration:none}' +
    '.cl-cross{display:flex;gap:18px;flex-wrap:wrap;margin:22px 0 0}' +
    '.cl-cross a{font-size:13px;color:#C2410C;text-decoration:none;font-weight:600}' +
    '.cl-cross a:hover{text-decoration:underline}' +
    '.cl-hood-group{margin:40px 0 0}' +
    '.cl-hood-title{font-family:"Playfair Display",Georgia,serif;font-size:22px;color:#22262f;margin:0 0 16px;display:flex;align-items:center;gap:10px}' +
    '.cl-hood-count{font-size:12px;color:#C2410C;background:rgba(34,38,47,0.072);border-radius:999px;padding:2px 10px;font-family:"DM Sans",sans-serif}' +
    '.cl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:20px}' +
    '.cl-card{display:block;background:rgba(34,38,47,0.03);border:1px solid rgba(34,38,47,0.084);border-radius:14px;overflow:hidden;text-decoration:none;transition:border-color .15s,transform .15s}' +
    '.cl-card:hover{border-color:rgba(34,38,47,0.28);transform:translateY(-2px)}' +
    '.cl-card-img{width:100%;height:150px;object-fit:cover;display:block;background:rgba(34,38,47,0.048)}' +
    '.cl-card-img--ph{background:linear-gradient(135deg,rgba(34,38,47,0.072),rgba(34,38,47,0.02))}' +
    '.cl-card-body{padding:13px 15px 15px}' +
    '.cl-card-name{font-size:15px;color:#22262f;font-weight:600}' +
    '.cl-card-hood{font-size:12px;color:#C2410C;margin-top:3px}' +
    '.cl-card-meta{font-size:12px;color:#5d6575;margin-top:6px}' +
    '.cl-about{margin:48px 0 0;max-width:720px}' +
    '.cl-about h2{font-family:"Playfair Display",Georgia,serif;font-size:26px;color:#22262f;margin:0 0 14px}' +
    '.cl-about p{font-size:15px;line-height:1.7;color:#5d6575;margin:0 0 14px}';

  const statsRow =
    '<div class="cl-stats">' +
    '<div class="cl-stat"><div class="cl-stat-v">' + intc(nBldgs) + '</div><div class="cl-stat-l">Building' + (nBldgs === 1 ? '' : 's') + '</div></div>' +
    (nUnits ? '<div class="cl-stat"><div class="cl-stat-v">' + intc(nUnits) + '</div><div class="cl-stat-l">Homes</div></div>' : '') +
    (nHoods ? '<div class="cl-stat"><div class="cl-stat-v">' + intc(nHoods) + '</div><div class="cl-stat-l">Neighborhood' + (nHoods === 1 ? '' : 's') + '</div></div>' : '') +
    '</div>';

  // Intent-tailored "about" prose (original, factual, content for SEO/AIO)
  let aboutBody;
  if (intent === 'buy') {
    aboutBody = '<p>Buying a condo in ' + cityName + ' means more than scrolling active listings. On Condo Market you can see every building in ' + cityName + ', what each has sold for over the past decade, how long owners typically hold, and where prices are moving \u2014 before you ever make an offer.</p>' +
      '<p>Because every owner on the platform can name a price whether or not they\u0027re publicly listed, the inventory you can pursue in ' + cityName + ' is far larger than what shows on the MLS. Find the building you want, and make an offer on a home that was never listed.</p>';
  } else if (intent === 'sell') {
    aboutBody = '<p>Selling a condo in ' + cityName + ' starts with the record. Condo Market shows you what units in your building have sold for and what is listed now, and any buyer can make an offer on any unit here, listed or not.</p>' +
      '<p>You don\u0027t have to list publicly to test the market. Set a price, reach qualified buyers privately, and only go public when it makes sense for you. See your estimated payout, then decide.</p>';
  } else {
    aboutBody = '<p>' + cityName + ' is home to ' + intc(nBldgs) + ' condominium building' + (nBldgs === 1 ? '' : 's') + (nUnits ? ' totaling roughly ' + intc(nUnits) + ' homes' : '') + (nHoods ? ' across ' + intc(nHoods) + ' neighborhoods' : '') + '. Condo Market tracks each one with ten years of sale history, owner tenure patterns, and live market activity.</p>' +
      '<p>Browse the buildings below to see per-building sales, current active listings, and price trends \u2014 or explore whether to <a href="/buy-a-condo-in-' + citySlug + '" style="color:#e85d2a">buy</a> or <a href="/sell-a-condo-in-' + citySlug + '" style="color:#e85d2a">sell</a> in ' + cityName + '.</p>';
  }

  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
    '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + esc(title) + '</title>\n' +
    '<meta name="description" content="' + metaDesc + '">\n' +
    '<link rel="canonical" href="' + canonical + '">\n' +
    '<meta property="og:type" content="website">\n<meta property="og:title" content="' + esc(title) + '">\n' +
    '<meta property="og:description" content="' + metaDesc + '">\n<meta property="og:url" content="' + canonical + '">\n' +
    '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400;1,700&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600;9..40,700&display=swap" rel="stylesheet">\n' +
    jsonLdScript + '\n' +
    '<style>' + CSS + '</style>\n<style>' + EXTRA_CSS + '</style>\n<style>' + CL_CSS + '</style>\n' +
    '</head>\n<body>\n' +
    CM_MASTHEAD(tag) +
    '<div class="wrap"><div class="crumb">' +
    '<a href="/">Condo Market</a><span class="sep">/</span>' +
    '<a href="/buildings/">Buildings</a><span class="sep">/</span>' + cityName +
    '</div></div>\n\n' +
    '<main><div class="wrap">' +
    '<div class="cl-hero">' +
    '<p class="cl-kick">' + esc(kicker) + '</p>' +
    '<h1 class="cl-h1">' + h1 + '</h1>' +
    '<p class="cl-lede">' + lede + '</p>' +
    statsRow +
    '<div class="cl-ctarow"><a class="cl-btn" href="' + ctaHref + '">' + ctaLabel + '</a>' +
    '<a class="cl-btn-ghost" href="/buildings/">All buildings</a></div>' +
    crossLinks +
    '</div>' +
    '<div class="cl-about"><h2>' + (intent === 'buy' ? 'Buying in ' + cityName : intent === 'sell' ? 'Selling in ' + cityName : 'About ' + cityName) + '</h2>' + aboutBody + '</div>' +
    '<section style="margin:48px 0 0"><div class="section-head"><div class="section-kicker">The buildings</div>' +
    '<h2 class="section-title">Every condo building in <em>' + cityName + '</em></h2></div>' +
    bldgSections +
    '</section>' +
    '</div></main>\n\n' +
    CM_FOOTER(footerData) +
    '</body>\n</html>';
}

// Investor Exchange — the marketplace for tenant-occupied condos.
// Region/brand/domain are written as San Francisco and swapped per market by
// applyMarketSwaps(), which is how every other page here works. The market
// slug is NOT swappable text, so it is interpolated from mk directly.
function renderInvestorExchange(mk, footerData) {
  const region = 'San Francisco';
  const tag = 'sf';
  const domain = 'sanfranciscocondomarket.com';
  const brand = 'Condo Market SF';
  const slug = (mk && mk.slug) || 'san-francisco-condo-market';

  const title = 'The Exchange \u00b7 ' + region + ' Rental Condo Marketplace';
  const metaDesc = esc('A marketplace to buy and sell tenant-occupied condos in ' + region +
    '. Owners publish price, rent and lease terms; investors hold an account to browse. The tenancy transfers untouched.');
  const canonical = 'https://www.' + domain + '/investor-exchange/';

  const IX_CSS =
    '.ix-wrap{padding:52px 0 12px}' +
    '.ix-kick{font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#C2410C;font-weight:700;margin:0 0 12px}' +
    '.ix-h1{font-family:"Playfair Display",Georgia,serif;font-size:clamp(34px,6vw,54px);color:#22262f;margin:0;letter-spacing:-.015em;line-height:1.04}' +
    '.ix-tag{font-family:"Playfair Display",Georgia,serif;font-style:italic;font-size:clamp(19px,3vw,28px);color:#C2410C;margin:10px 0 0}' +
    '.ix-sub{max-width:60ch;color:#5d6575;margin:20px 0 0;font-size:16.5px;line-height:1.65}' +
    '.ix-cta{display:flex;gap:12px;flex-wrap:wrap;margin:30px 0 0}' +
    '.ix-btn{display:inline-block;background:#9fb4d8;color:#ffffff;border-radius:999px;padding:13px 24px;font-weight:700;text-decoration:none}' +
    '.ix-btn.ghost{background:transparent;color:#22262f;border:1px solid rgba(34,38,47,0.224)}' +
    '.ix-lock{display:grid;grid-template-columns:1fr 1.05fr;gap:36px;align-items:center;margin:46px 0 0;' +
      'border:1px solid rgba(34,38,47,0.112);border-radius:22px;padding:clamp(22px,4vw,40px);background:rgba(34,38,47,0.028)}' +
    '@media(max-width:900px){.ix-lock{grid-template-columns:1fr;gap:24px}}' +
    '.ix-count{font-family:"Playfair Display",Georgia,serif;font-size:clamp(42px,8vw,68px);line-height:1;color:#C2410C;font-variant-numeric:tabular-nums;transition:opacity .18s}' +
    '.ix-count.load{opacity:.35}' +
    '.ix-cl{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#5d6575;margin-top:9px;max-width:34ch;line-height:1.6}' +
    '.ix-frow{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:10px}' +
    '.ix-flab{font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:#5d6575;width:46px;flex:0 0 46px}' +
    '.ix-pill{background:rgba(34,38,47,0.048);border:1px solid rgba(34,38,47,0.144);color:#22262f;border-radius:999px;' +
      'padding:6px 14px;font:inherit;font-size:13.5px;font-weight:600;cursor:pointer}' +
    '.ix-pill:hover{border-color:#C2410C}' +
    '.ix-pill.on{background:#9fb4d8;border-color:#C2410C;color:#ffffff}' +
    '.ix-mapf{position:relative;border-radius:18px;overflow:hidden;border:1px solid rgba(34,38,47,0.128);aspect-ratio:4/3;background:#ffffff}' +
    '@media(max-width:900px){.ix-mapf{aspect-ratio:1/1}}' +
    '.ix-map{position:absolute;inset:0;transform:scale(1.03);filter:blur(2.6px) saturate(1.05) brightness(1.5) contrast(1.1)}' +
    '.ix-veil{position:absolute;inset:0;pointer-events:none;background:radial-gradient(ellipse at 50% 45%,rgba(34,38,47,0.02) 0%,rgba(34,38,47,0.063) 55%,rgba(34,38,47,0.203) 92%)}' +
    '.ix-mcta{position:absolute;left:0;right:0;bottom:16px;text-align:center;pointer-events:none;' +
      'font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#5d6575}' +
    '.ix-note{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#5d6575;margin-top:10px;text-align:center}' +
    '.ix-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:20px;margin:44px 0 0}' +
    '.ix-card{border:1px solid rgba(34,38,47,0.112);border-radius:16px;padding:22px}' +
    '.ix-card h3{font-family:"Playfair Display",Georgia,serif;font-size:21px;color:#22262f;margin:8px 0 8px}' +
    '.ix-card p{color:#5d6575;font-size:14.5px;line-height:1.6;margin:0}' +
    '.ix-num{font-size:11px;letter-spacing:.18em;color:#C2410C;font-weight:700}' +
    '.ix-terms{margin:44px 0 60px;border-top:1px solid rgba(34,38,47,0.112);padding-top:26px}' +
    '.ix-terms li{color:#5d6575;font-size:14.5px;line-height:1.75;margin-bottom:6px}';

  const IX_JS =
    '<script>(function(){' +
    'var SB="https://kfqphwerygccpzntbbif.supabase.co";' +
    'var KEY=' + JSON.stringify(SUPABASE_ANON_KEY) + ';' +
    'var SLUG=' + JSON.stringify(slug) + ';' +
    'var types=[],beds=null,map=null,layer=null,seq=0;' +
    'var elC=document.getElementById("ixCount"),elN=document.getElementById("ixNote"),elM=document.getElementById("ixMap");' +
    'if(!elC||!elM)return;' +
    'function rpc(fn,body){return fetch(SB+"/rest/v1/rpc/"+fn,{method:"POST",headers:{apikey:KEY,Authorization:"Bearer "+KEY,"Content-Type":"application/json"},body:JSON.stringify(body)}).then(function(r){return r.ok?r.json():null;}).catch(function(){return null;});}' +
    'function args(){return {p_market_slug:SLUG,p_property_types:types.length?types:null,p_min_beds:beds,p_max_price:null};}' +
    'function leaflet(cb){if(!document.querySelector(\'link[href*="leaflet.min.css"]\')){var l=document.createElement("link");l.rel="stylesheet";l.href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css";document.head.appendChild(l);}' +
      'if(window.L&&window.L.map){cb();return;}var sc=document.createElement("script");sc.src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js";sc.onload=cb;document.head.appendChild(sc);}' +
    'function paint(cells){if(!window.L||!cells.length)return;' +
      'if(!map){var lat=0,lng=0;cells.forEach(function(c){lat+=c[0];lng+=c[1];});' +
      'map=window.L.map(elM,{zoomControl:false,attributionControl:false,dragging:false,scrollWheelZoom:false,doubleClickZoom:false,boxZoom:false,keyboard:false,touchZoom:false}).setView([lat/cells.length,lng/cells.length],12.4);' +
      'window.L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=__CARTO_KEY__",{maxZoom:19}).addTo(map);}' +
      'if(layer)map.removeLayer(layer);layer=window.L.layerGroup().addTo(map);' +
      'var max=1;cells.forEach(function(c){if(c[2]>max)max=c[2];});' +
      'cells.forEach(function(c){var w=c[2]/max;window.L.circleMarker([c[0],c[1]],{radius:4+Math.round(w*9),stroke:false,fillColor:"#9fb4d8",fillOpacity:0.44+w*0.44}).addTo(layer);});}' +
    'function refresh(){var mine=++seq;elC.className="ix-count load";' +
      'Promise.all([rpc("exchange_research_count",args()),rpc("exchange_research_density",args())]).then(function(r){' +
      'if(mine!==seq)return;elC.className="ix-count";' +
      'elC.textContent=(r[0]==null?"\\u2014":Number(r[0]).toLocaleString("en-US"));' +
      'if(r[1]&&r[1].cells){leaflet(function(){paint(r[1].cells);});' +
      'if(elN)elN.textContent=r[1].cells.length?("Density preview \\u00b7 "+r[1].cells.length+" clusters \\u00b7 addresses withheld"):"No matches in that shape";}' +
      '}).catch(function(){elC.className="ix-count";});}' +
    'Array.prototype.forEach.call(document.querySelectorAll(".ix-pill[data-type]"),function(b){b.addEventListener("click",function(){' +
      'var v=b.getAttribute("data-type").split(","),on=b.className.indexOf("on")>-1;' +
      'v.forEach(function(x){var i=types.indexOf(x);if(on){if(i>=0)types.splice(i,1);}else if(i<0){types.push(x);}});' +
      'b.className="ix-pill"+(on?"":" on");refresh();});});' +
    'Array.prototype.forEach.call(document.querySelectorAll(".ix-pill[data-beds]"),function(b){b.addEventListener("click",function(){' +
      'Array.prototype.forEach.call(document.querySelectorAll(".ix-pill[data-beds]"),function(x){x.className="ix-pill";});' +
      'b.className="ix-pill on";var v=b.getAttribute("data-beds");beds=v?parseInt(v,10):null;refresh();});});' +
    'refresh();})();</script>';

  const body =
    '<main><div class="wrap">' +

    '<div class="ix-wrap">' +
      '<p class="ix-kick">The Exchange \u00b7 ' + region + '</p>' +
      '<h1 class="ix-h1">The Exchange</h1>' +
      '<p class="ix-tag">A marketplace to buy &amp; sell rental condos.</p>' +
      '<p class="ix-sub">A tenant in place is an asset to the right buyer and an obstacle to everyone else. ' +
        'The Exchange puts the two sides in one room: owners who would sell at the right number, and investors ' +
        'who buy occupied property on purpose. <strong>No showings, no vacancy, no termination notice.</strong></p>' +
      '<div class="ix-cta">' +
        '<a class="ix-btn" href="#signup" data-cm-auth="signup">List a rental you\u2019d sell \u2192</a>' +
        '<a class="ix-btn ghost" href="#signup" data-cm-auth="signup">Create an investor account</a>' +
      '</div>' +
    '</div>' +

    '<div class="ix-lock">' +
      '<div>' +
        '<p class="ix-kick">Members only</p>' +
        '<div class="ix-count" id="ixCount">&mdash;</div>' +
        '<div class="ix-cl">' + region + ' condos matching \u00b7 public records suggest not owner-occupied</div>' +
        '<div class="ix-frow"><span class="ix-flab">Type</span>' +
          '<button class="ix-pill" data-type="Condominium,Townhouse">Condo</button>' +
          '<button class="ix-pill" data-type="Single Family">House</button>' +
          '<button class="ix-pill" data-type="Multi-family">Multi-family</button></div>' +
        '<div class="ix-frow"><span class="ix-flab">Beds</span>' +
          '<button class="ix-pill on" data-beds="">Any</button>' +
          '<button class="ix-pill" data-beds="1">1+</button>' +
          '<button class="ix-pill" data-beds="2">2+</button>' +
          '<button class="ix-pill" data-beds="3">3+</button></div>' +
        '<div class="ix-cta"><a class="ix-btn" href="#signup" data-cm-auth="signup">Unlock the map \u2192</a></div>' +
        '<p class="ix-sub" style="font-size:13px;margin-top:14px">Free account. The signal is an inference from ' +
          'public records \u2014 it also catches second homes, trusts and estates. It is not a statement that any of ' +
          'them is for sale, and owner names are never shown.</p>' +
      '</div>' +
      '<div>' +
        '<div class="ix-mapf"><div id="ixMap" class="ix-map"></div><div class="ix-veil"></div>' +
          '<div class="ix-mcta">\uD83D\uDD12 Members see exact addresses</div></div>' +
        '<div class="ix-note" id="ixNote">Density preview \u00b7 addresses withheld</div>' +
      '</div>' +
    '</div>' +

    '<div class="ix-cards">' +
      '<div class="ix-card"><div class="ix-num">01</div><h3>You state the facts</h3>' +
        '<p>Address, asking price, current rent, lease remaining, photos. Your figures, published as stated by you.</p></div>' +
      '<div class="ix-card"><div class="ix-num">02</div><h3>Tim reviews it</h3>' +
        '<p>Tim adds an opinion of value and positioning, signed under his own name and licence \u2014 a broker\u2019s opinion of value, never something the platform computes. <a href="/how-it-works/valuations/" style="color:inherit">The difference from an automated valuation.</a></p></div>' +
      '<div class="ix-card"><div class="ix-num">03</div><h3>It goes live</h3>' +
        '<p>Only to account-holding investors in this market. You can withdraw at any point before a purchase agreement is signed.</p></div>' +
      '<div class="ix-card"><div class="ix-num">04</div><h3>An investor writes</h3>' +
        '<p>Offers reach you through Tim. If you\u2019re exchanging, he refers a qualified intermediary and an agent in the market you\u2019re buying into.</p></div>' +
    '</div>' +

    '<div class="ix-terms">' +
      '<p class="ix-kick">Terms, stated plainly</p>' +
      '<ul>' +
        '<li>Listing on The Exchange is not a listing agreement. No fee to publish, no obligation to sell.</li>' +
        '<li>If a pairing closes, a 3% transaction fee applies. Tim McMullen handles the transaction as agent of record.</li>' +
        '<li>Exchanging into another property: he refers a qualified intermediary for the 1031 and a commercial agent in whatever market you\u2019re buying into.</li>' +
        '<li>The 1031 material on this site is general education. Whether a specific exchange qualifies, and what a deadline means for your transaction, is a question for your intermediary and your CPA.</li>' +
        '<li>A buyer takes title subject to the lease in place. Nothing here changes your tenant\u2019s rights.</li>' +
      '</ul>' +
    '</div>' +

    '</div></main>';

  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
    '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + esc(title) + '</title>\n<meta name="description" content="' + metaDesc + '">\n' +
    '<link rel="canonical" href="' + canonical + '">\n' +
    '<meta property="og:title" content="' + esc(title) + '"><meta property="og:description" content="' + metaDesc + '"><meta property="og:url" content="' + canonical + '">\n' +
    '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400;1,700&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600;9..40,700&display=swap" rel="stylesheet">\n' +
    '<style>' + CSS + '</style>\n<style>' + EXTRA_CSS + '</style>\n<style>' + IX_CSS + '</style>\n' +
    '</head>\n<body>\n' +
    CM_MASTHEAD(tag) +
    '<div class="wrap"><div class="crumb"><a href="/">Condo Market</a><span class="sep">/</span>The Exchange</div></div>\n' +
    body +
    CM_FOOTER(footerData) +
    IX_JS +
    '\n</body>\n</html>';
}

function renderBuySellHub(mk, cities, intent, footerData) {
  const region = 'San Francisco';
  const tag    = 'sf';
  const domain = 'sanfranciscocondomarket.com';
  const brand  = 'Condo Market SF';
  const verb   = (intent === 'buy') ? 'Buy' : 'Sell';
  const pathPre = (intent === 'buy') ? 'buy-a-condo-in-' : 'sell-a-condo-in-';

  const cityCards = (cities || []).map(function (c) {
    return '<a class="cl-card" href="/' + pathPre + esc(c.slug) + '" style="padding:18px 20px;display:flex;justify-content:space-between;align-items:center;">' +
      '<span class="cl-card-name">' + esc(c.name) + '</span>' +
      '<span class="cl-card-meta">' + c.n + ' building' + (c.n === 1 ? '' : 's') + ' \u2192</span></a>';
  }).join('');

  const title = verb + ' a Condo in ' + region + ' \u00b7 ' + brand;
  const metaDesc = esc(verb + ' a condo anywhere in the ' + region + ' market. Browse every city and building with ten years of sales, owner tenure, and live market intelligence on Condo Market.');
  const canonical = 'https://www.' + domain + '/' + (intent === 'buy' ? 'buy' : 'sell');

  const HUB_CSS =
    '.cl-hero{padding:48px 0 8px}' +
    '.cl-kick{font-size:11px;letter-spacing:.2em;text-transform:uppercase;color:#C2410C;font-weight:700;margin:0 0 10px}' +
    '.cl-h1{font-family:"Playfair Display",Georgia,serif;font-size:44px;color:#22262f;margin:0;letter-spacing:-.015em}' +
    '.cl-h1 em{font-style:italic;color:#C2410C}' +
    '.cl-lede{font-size:16px;line-height:1.6;color:#5d6575;max-width:680px;margin:18px 0 0}' +
    '.cl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;margin:36px 0 0}' +
    '.cl-card{background:rgba(34,38,47,0.03);border:1px solid rgba(34,38,47,0.084);border-radius:14px;text-decoration:none;transition:border-color .15s}' +
    '.cl-card:hover{border-color:rgba(34,38,47,0.28)}' +
    '.cl-card-name{font-size:16px;color:#22262f;font-weight:600}' +
    '.cl-card-meta{font-size:12px;color:#C2410C}';

  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
    '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + esc(title) + '</title>\n<meta name="description" content="' + metaDesc + '">\n' +
    '<link rel="canonical" href="' + canonical + '">\n' +
    '<meta property="og:title" content="' + esc(title) + '"><meta property="og:description" content="' + metaDesc + '"><meta property="og:url" content="' + canonical + '">\n' +
    '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400;1,700&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600;9..40,700&display=swap" rel="stylesheet">\n' +
    '<style>' + CSS + '</style>\n<style>' + EXTRA_CSS + '</style>\n<style>' + HUB_CSS + '</style>\n' +
    '</head>\n<body>\n' +
    CM_MASTHEAD(tag) +
    '<div class="wrap"><div class="crumb"><a href="/">Condo Market</a><span class="sep">/</span>' + verb + '</div></div>\n' +
    '<main><div class="wrap"><div class="cl-hero">' +
    '<p class="cl-kick">' + verb + ' a condo</p>' +
    '<h1 class="cl-h1">' + verb + ' a condo in <em>' + region + '</em></h1>' +
    '<p class="cl-lede">Choose your city to see every building, ten years of sales, and live market intelligence \u2014 then ' + (intent === 'buy' ? 'make an offer on any unit, listed or not' : 'see what your home is worth and reach buyers privately') + '.</p>' +
    '<div class="cl-grid">' + cityCards + '</div>' +
    '</div></div></main>\n' +
    CM_FOOTER(footerData) +
    '</body>\n</html>';
}


async function renderNeighborhoodDetail(mk, rawSlug) {
  const DOMAIN = 'sanfranciscocondomarket.com';
  if (mk.tag !== 'sf') {
    return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + DOMAIN + '/neighborhoods', 'Cache-Control': 'public, max-age=3600' } });
  }
  const base = 'https://www.' + DOMAIN;
  const slug = hoodSlug(rawSlug);

  // Resolve slug -> canonical neighborhood name via the index.
  const idx = await callReportRpc('neighborhoods_index', { p_market_domain: DOMAIN });
  const match = (Array.isArray(idx) ? idx : []).find(function (n) { return hoodSlug(n.neighborhood) === slug; });
  if (!match) {
    /* An unknown neighbourhood is a 404, not a 302 to the hub (S51); an empty index means the
       database did not answer, which is a 503. */
    if (!Array.isArray(idx) || !idx.length) return new Response('Temporarily unavailable', { status: 503, headers: { 'retry-after': '30', 'cache-control': 'no-store' } });
    const nf = nbChrome('Neighborhood not found \u00b7 Condo Market SF', 'This neighborhood is not in the catalogue.', base + '/neighborhoods', { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Not found' }, base,
      '<div class="hero"><div class="wrap"><h1>That neighborhood isn\u2019t here</h1><p class="lede"><a href="' + base + '/neighborhoods" style="color:#C2410C">See every San Francisco neighborhood \u2192</a></p></div></div>', { robots: 'noindex' });
    return new Response(nf, { status: 404, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300' } });
  }
  const hood = match.neighborhood;
  const canonical = base + '/neighborhood/' + slug;
  const [lastSale, omB, alL, newsL] = await Promise.all([
    callReportRpc('neighborhood_last_sale', { p_market_domain: DOMAIN, p_neighborhood: hood }),
    offmarketCached(mk), activeListingsCached(mk), newsIndexCached(mk)]);
  // dateModified is the latest recorded sale in the neighbourhood, not today (S51)
  const updated = (typeof lastSale === 'string' && /^\d{4}-\d{2}-\d{2}/.test(lastSale)) ? lastSale.slice(0, 10) : new Date().toISOString().slice(0, 10);

  const [detRows, bldRows] = await Promise.all([
    callReportRpc('neighborhood_detail', { p_market_domain: DOMAIN, p_neighborhood: hood }),
    callReportRpc('neighborhood_buildings', { p_market_domain: DOMAIN, p_neighborhood: hood }),
  ]);
  const d = (detRows && detRows[0]) ? detRows[0] : {};
  const blds = Array.isArray(bldRows) ? bldRows : [];

  const dPsf  = pctDelta(d.cur_median_psf, d.prior_median_psf);
  const dPrice = pctDelta(d.cur_median_price, d.prior_median_price);

  // stat cards: full mode vs honest thin mode
  let statBlock;
  if (d.is_thin) {
    statBlock = '<div class="thinnote"><strong>' + esc(hood) + '</strong> has ' + intc(d.building_count) +
      ' cataloged building' + (d.building_count == 1 ? '' : 's') + ' and ' + intc(d.cur_sales) +
      ' recorded sale' + (d.cur_sales == 1 ? '' : 's') + ' in the past year\u2014too few for a reliable median. ' +
      'See the buildings below, or the citywide stats for context.</div>';
  } else {
    const c = function (label, val, dd, inv) {
      return '<div class="stat"><div class="stat-label">' + label + '</div><div class="stat-val">' + (val || '\u2014') +
        '</div><div class="stat-sub">' + (dd != null ? deltaSpan(dd, inv) + ' YoY' : '') + '</div></div>';
    };
    statBlock = '<div class="grid">' +
      c('Median $/Sq Ft', money(d.cur_median_psf), dPsf, false) +
      c('Median Price', money(d.cur_median_price), dPrice, false) +
      '<div class="stat"><div class="stat-label">Sales / 12mo</div><div class="stat-val">' + intc(d.cur_sales) +
      '</div><div class="stat-sub">' + intc(d.building_count) + ' buildings</div></div></div>';
  }

  const bRows = blds.map(function (b) {
    const psf = b.median_psf ? money(b.median_psf) : '\u2014';
    return '<tr><td><a href="' + base + '/building/' + esc(b.slug) + '">' + esc(b.display_name) + '</a></td>' +
      '<td class="num">' + (b.year_built || '\u2014') + '</td><td class="num">' + (b.unit_count ? intc(b.unit_count) : '\u2014') +
      '</td><td class="num">' + psf + '</td></tr>';
  }).join('');

  /* One sentence with its sample and window, shown on the page and used as the Dataset
     description (Google requires one, 50-5000 characters). */
  const nbSentence = hood + ', San Francisco: ' + intc(d.building_count || blds.length) + ' catalogued condo building' + (Number(d.building_count || blds.length) === 1 ? '' : 's') + ' and ' +
    intc(d.cur_sales || 0) + ' recorded sale' + (Number(d.cur_sales) === 1 ? '' : 's') + ' in the 12 months to ' + fmtDay(new Date().toISOString().slice(0, 10)) +
    ((d.is_thin || d.cur_median_psf == null) ? (Number(d.cur_sales) > 0 ? ', too few for a reliable median.' : '.') : ', at a median of ' + money(d.cur_median_psf) + ' per square foot' + (d.cur_median_price != null ? ' and ' + money(d.cur_median_price) + ' per sale' : '') + '.') +
    (updated ? ' Latest recorded sale: ' + fmtDay(updated) + '.' : '');
  const jsonld = { '@context': 'https://schema.org', '@type': 'Dataset',
    name: hood + ' San Francisco Condo Market', url: canonical, dateModified: updated,
    description: nbSentence + ' Medians exclude below-market-rate sales and are shown only from five or more sales.',
    spatialCoverage: { '@type': 'Place', name: hood + ', San Francisco, CA' },
    variableMeasured: ['Recorded sales', 'Median price per square foot', 'Median sale price'],
    creator: { '@type': 'Organization', name: 'McMullen Properties LLC' }, license: dataLicense(canonical), isAccessibleForFree: true };
  /* The words people use (24 Dec 2026). Search Console, 90 days: these pages were shown for "<neighborhood> condos for sale"
     and "marina district condominiums" and never said "for sale", "condominium" or "district". The homes for sale now lead
     the page, and the title and heading say so when there are some. */
  const hoodFull = hood === 'Marina' ? 'Marina District' : hood;
  const allHere = (alL || []).filter(function (l) { return l && l.neighborhood === hood && l.mls; });
  const nLive = allHere.length;
  const hoodListings = allHere.slice(0, 12);
  const newest = blds.filter(function (b) { return Number(b.year_built) >= 2005 && b.slug; }).sort(function (a, b) { return Number(b.year_built) - Number(a.year_built); })[0];
  const saleSentence = (nLive ? intc(nLive) + ' condominium' + (nLive === 1 ? '' : 's') + ' for sale in ' + hoodFull + ' on our list today. ' : 'We have no condominium listed for sale in ' + hoodFull + ' today, and every unit here can still receive a written offer. ') +
    (newest ? 'The newest catalogued building is ' + newest.display_name + ', built in ' + newest.year_built + '.' : '');
  const listBlock = hoodListings.length ? '<section><h2>' + esc(hoodFull) + ' condos for sale now</h2><table><thead><tr><th>Address</th><th class="num">Beds</th><th class="num">Sq ft</th><th class="num">Asking</th></tr></thead><tbody>' +
    hoodListings.map(function (l) { return '<tr><td><a href="' + base + '/listing/' + esc(l.mls) + '">' + esc(l.unit_address || l.building_name || l.mls) + '</a></td><td class="num">' + (l.beds != null ? l.beds : '\u2014') + '</td><td class="num">' + (l.sqft ? intc(l.sqft) : '\u2014') + '</td><td class="num">' + (money(l.price) || '\u2014') + '</td></tr>'; }).join('') +
    '</tbody></table><p class="links"><a href="' + base + '/active-listings/">Every condo for sale in San Francisco \u2192</a></p></section>' : '';
  const hoodRe = new RegExp('(^|[^A-Za-z])' + reEsc(hood) + '(?![A-Za-z])');
  const hoodNews = (newsL || []).filter(function (a) { return hoodRe.test([a.headline, a.dek, a.subhead].join(' ')); }).slice(0, 4);
  const newsBlock = hoodNews.length ? '<section><h2>' + esc(hood) + ' in the news</h2><ul style="padding-left:18px;line-height:1.9">' +
    hoodNews.map(function (a) { return '<li><a href="' + base + '/news/' + esc(a.slug) + '/" style="color:#C2410C;font-weight:600;text-decoration:none">' + esc(a.headline) + '</a> \u00b7 ' + esc(fmtDay(a.published_at)) + '</li>'; }).join('') + '</ul></section>' : '';
  const near = nearbyHoods(omB, hood, 5);
  const nearBlock = near.length ? '<section><h2>Nearby neighborhoods</h2><p class="links" style="padding-top:0">' +
    near.map(function (h) { return '<a href="' + base + '/neighborhood/' + hoodSlug(h) + '">' + esc(h) + ' condos</a>'; }).join('') + '</p></section>' : '';

  const title = nLive ? hoodFull + ' Condos for Sale & Recent Sale Prices | San Francisco' : hoodFull + ' Condos: Sale Prices & Buildings | San Francisco';
  const desc  = (nLive ? intc(nLive) + ' condominium' + (nLive === 1 ? '' : 's') + ' for sale in ' + hoodFull + ' today. ' : '') + (d.is_thin
    ? hoodFull + ' San Francisco condo buildings and recent sales activity.'
    : hoodFull + ' San Francisco condos: median ' + (money(d.cur_median_psf) || '') + '/sqft across ' +
      intc(d.building_count) + ' buildings, ' + intc(d.cur_sales) + ' recent sales. Year built, size, and price per building.');

  const body =
    '<div class="hero"><div class="wrap">' +
    '<p class="kick"><a href="' + base + '/neighborhoods" style="color:inherit;text-decoration:none">San Francisco Neighborhoods</a> · ' + esc(hood) + '</p>' +
    '<h1>' + esc(hoodFull) + (nLive ? ' condos for sale' : ' condos') + '</h1>' +
    '<p class="lede">' + esc(saleSentence) + '</p>' +
    '<p class="lede" style="margin-top:14px;color:#22262f">' + esc(nbSentence) + '</p>' +
    '<p class="upd">Latest recorded sale ' + esc(fmtDay(updated)) + '</p></div></div>' +
    '<div class="wrap">' + statBlock + listBlock +
    '<section><h2>Condo buildings in ' + esc(hoodFull) + '</h2>' +
    '<table><thead><tr><th>Building</th><th class="num">Built</th><th class="num">Units</th><th class="num">Median $/sqft</th></tr></thead><tbody>' +
    (bRows || '<tr><td colspan="4">No cataloged buildings.</td></tr>') + '</tbody></table></section>' +
    newsBlock + nearBlock +
    '<p class="links"><a href="' + base + '/neighborhoods">\u2190 All neighborhoods</a><a href="' + base + '/intelligence/">Compare neighborhoods \u2192</a></p>' +
    '<p class="method">Per-building price per square foot is the median of recorded sales over the trailing twelve months, shown where sales exist. Neighborhood and building medians are shown only from five or more recent sales. Tim McMullen, Broker, CA DRE #02016832.</p>' +
    '<div style="height:50px"></div></div>';

  const html = nbChrome(title, desc, canonical, jsonld, base, body);
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' } });
}

/* ---------------------------------------------------------------------------
   LOCAL NEWS. Articles and monthly market reports are written and published on
   the city platform's desk; this site only renders them. The markdown subset is
   the city worker's newsInline/newsBlockHtml, carried over unchanged so an
   article reads the same on every site that shows it.
--------------------------------------------------------------------------- */
const CM_NEWS_MEDIA = SB_A_URL + '/storage/v1/object/public/news/';
const cmNewsMedia = p => /^https?:\/\//i.test(String(p || '')) ? String(p) : CM_NEWS_MEDIA + p;

async function aNewsRpc(name, body) {
  try {
    const res = await fetch(SB_A_URL + '/rest/v1/rpc/' + name, {
      method: 'POST',
      headers: { 'apikey': SB_A_KEY, 'Authorization': 'Bearer ' + SB_A_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return await res.json();
  } catch (e) { /* fall through */ }
  return null;
}
function cmNewsInline(s) {
  return esc(s)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img src="$2" alt="$1" loading="lazy">')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, h) => /^\//.test(h)
      ? '<a href="' + h + '">' + t + '</a>'
      : '<a href="' + h + '" rel="nofollow noopener" target="_blank">' + t + '</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}
function cmNewsBlocks(md) {
  return String(md || '').replace(/\r/g, '').split(/\n{2,}/).map(x => x.trim()).filter(Boolean);
}
/* [[payment price=... rate=... asof=...]] becomes a payment calculator, the same
   block the city platform renders, so one article body works on either site. */
function cmPaymentCalcHtml(attrs) {
  const n = k => { const m = attrs.match(new RegExp(k + '=([0-9.]+)')); return m ? Number(m[1]) : null; };
  const price = n('price'), rate = n('rate') || 6.9, down = n('down') || 20;
  if (!price) return '';
  const asof = (attrs.match(/asof=([0-9-]+)/) || [])[1] || '';
  const id = 'pc' + Math.random().toString(36).slice(2, 8);
  return `<div class="nw-calc" id="${id}">
    <div class="nw-calc-h">What it would cost a month</div>
    <div class="nw-calc-grid">
      <label>Price <input type="number" data-f="price" value="${price}" step="5000"></label>
      <label>Down payment <span class="nw-dp"></span> <input type="range" data-f="down" min="0" max="50" step="5" value="${down}"></label>
      <label>Rate % <input type="number" data-f="rate" value="${rate}" step="0.05"></label>
      <label>Term <select data-f="term"><option value="30">30 years</option><option value="15">15 years</option></select></label>
    </div>
    <div class="nw-calc-out"><b class="nw-pay"></b><span class="nw-calc-sub"></span></div>
    <p class="nw-calc-note">Principal and interest only, on the ${rate}% average 30-year rate${asof ? ' published ' + asof : ''} (Freddie Mac). Property taxes, insurance and homeowners' dues are on top, and your own rate will depend on your lender, credit and deposit.</p>
  </div>
  <script>(function(){var r=document.getElementById('${id}');if(!r)return;
    var f=function(k){var e=r.querySelector('[data-f='+k+']');return e?Number(e.value):0};
    var usd=function(v){return '$'+Math.round(v).toLocaleString('en-US')};
    function calc(){var p=f('price'),d=f('down'),rt=f('rate')/100/12,t=f('term')*12,L=p*(1-d/100);
      var m=rt>0?L*rt/(1-Math.pow(1+rt,-t)):L/t;
      r.querySelector('.nw-dp').textContent=d+'% ('+usd(p*d/100)+')';
      r.querySelector('.nw-pay').textContent=usd(m)+' a month';
      r.querySelector('.nw-calc-sub').textContent=usd(L)+' borrowed over '+f('term')+' years';}
    r.querySelectorAll('input,select').forEach(function(e){e.addEventListener('input',calc)});calc();})();</script>`;
}
function cmNewsBlockHtml(b) {
  const pay = b.match(/^\[\[payment\s+([^\]]+)\]\]$/);
  if (pay) return cmPaymentCalcHtml(pay[1]);
  if (/^\|/.test(b)) {
    const rows = b.split('\n').filter(r => r.trim() && !/^\|[\s:|-]+\|$/.test(r.trim()));
    const cells = rows.map(r => r.replace(/^\||\|$/g, '').split('|').map(c => c.trim()));
    if (!cells.length) return '';
    return '<div class="nw-tblw"><table><thead><tr>'
      + cells[0].map(c => '<th>' + cmNewsInline(c) + '</th>').join('')
      + '</tr></thead><tbody>'
      + cells.slice(1).map(r => '<tr>' + r.map(c => '<td>' + cmNewsInline(c) + '</td>').join('') + '</tr>').join('')
      + '</tbody></table></div>';
  }
  if (/^###\s/.test(b))   return '<h3>' + cmNewsInline(b.replace(/^###\s/, '')) + '</h3>';
  if (/^##\s/.test(b))    return '<h2>' + cmNewsInline(b.replace(/^##\s/, '')) + '</h2>';
  if (/^>\s?/.test(b))    return '<blockquote>' + cmNewsInline(b.replace(/^>\s?/gm, '')) + '</blockquote>';
  if (/^[-*]\s/.test(b))  return '<ul>' + b.split('\n').map(l => '<li>' + cmNewsInline(l.replace(/^[-*]\s/, '')) + '</li>').join('') + '</ul>';
  if (/^\d+\.\s/.test(b)) return '<ol>' + b.split('\n').map(l => '<li>' + cmNewsInline(l.replace(/^\d+\.\s+/, '')) + '</li>').join('') + '</ol>';
  if (/^---+$/.test(b))   return '<hr>';
  return '<p>' + cmNewsInline(b).replace(/\n/g, '<br>') + '</p>';
}
function cmNewsDate(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Los_Angeles' }); }
  catch (e) { return String(iso).slice(0, 10); }
}
const CM_NEWS_CSS = '<style>' +
'.nw-list{display:grid;grid-template-columns:repeat(2,1fr);gap:16px;padding:26px 0 40px}@media(max-width:760px){.nw-list{grid-template-columns:1fr}}' +
'.nw-card{display:block;border:1px solid rgba(194,65,12,.16);border-radius:12px;overflow:hidden;text-decoration:none;color:#22262f;transition:border-color .15s}.nw-card:hover{border-color:#C2410C}' +
'.nw-card .ph img{display:block;width:100%;height:190px;object-fit:cover}.nw-card .bd{padding:16px 18px}' +
'.nw-kind{font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#C2410C}' +
'.nw-card h2{font-family:"Playfair Display",serif;font-size:20px;line-height:1.25;margin:6px 0 8px}.nw-card p{color:#5d6575;font-size:14.5px;margin:0}' +
'.nw-meta{font-size:12.5px;color:#5d6575;margin-top:10px}' +
'.nw-empty{border:1px solid rgba(194,65,12,.16);border-radius:12px;padding:22px;color:#5d6575;margin:28px 0 40px}' +
'.nw-art{max-width:720px;margin:0 auto;padding:40px 0 60px}' +
'.nw-crumb{font-size:13px;color:#5d6575;margin-bottom:14px}.nw-crumb a{color:#5d6575;text-decoration:none}.nw-crumb a:hover{color:#c2410c}' +
'.nw-dek{font-size:18px;color:#5d6575;margin:0 0 14px}.nw-by{font-size:13px;color:#5d6575;margin-bottom:26px}' +
'.nw-hero{margin:0 0 26px}.nw-hero img{width:100%;border-radius:12px;display:block}.nw-hero figcaption,.nw-fig figcaption{font-size:12.5px;color:#5d6575;margin-top:8px}' +
'.nw-fig{margin:10px 0 24px}.nw-fig img{width:100%;border-radius:10px;display:block}' +
'.nw-body{font-size:17px;line-height:1.7}.nw-body p{margin:0 0 18px}' +
'.nw-body h2{font-family:"Playfair Display",serif;font-size:25px;margin:36px 0 12px}.nw-body h3{font-size:19px;margin:28px 0 10px}' +
'.nw-body a{color:#c2410c}.nw-body ul,.nw-body ol{margin:0 0 18px 22px}.nw-body li{margin-bottom:6px}' +
'.nw-body blockquote{border-left:3px solid #C2410C;padding-left:16px;margin:0 0 18px;color:#5d6575}' +
'.nw-body hr{border:0;border-top:1px solid rgba(194,65,12,.16);margin:28px 0}' +
'.nw-tblw{overflow-x:auto;margin:0 0 22px}.nw-calc{border:1px solid #e0e5ed;border-radius:12px;padding:18px 20px;margin:0 0 24px;background:#fff}.nw-calc-h{font:600 12px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.14em;text-transform:uppercase;color:#5d6575;margin-bottom:12px}.nw-calc-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px 18px}.nw-calc-grid label{display:block;font-size:13px;font-weight:600}.nw-calc-grid input,.nw-calc-grid select{width:100%;margin-top:4px;padding:8px 10px;border:1px solid #e0e5ed;border-radius:7px;font:inherit;font-size:15px;background:#fff}.nw-calc-grid input[type=range]{padding:0}.nw-calc-out{margin-top:16px;padding-top:14px;border-top:1px solid #e0e5ed;display:flex;flex-wrap:wrap;gap:4px 12px;align-items:baseline}.nw-pay{font:700 26px/1.2 Georgia,serif}.nw-calc-sub{font-size:13px;color:#5d6575}.nw-calc-note{font-size:12.5px;line-height:1.6;color:#5d6575;margin:12px 0 0}@media(max-width:620px){.nw-calc-grid{grid-template-columns:1fr}}.nw-body table{font-size:15px}.nw-body th{white-space:nowrap}' +
'.nw-src{margin-top:30px;padding:16px 18px;border:1px solid rgba(194,65,12,.16);border-radius:12px;font-size:14px;color:#5d6575}.nw-src b{display:block;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#5d6575;margin-bottom:8px}.nw-src a{color:#c2410c}' +
'.nw-share{display:flex;gap:9px;flex-wrap:wrap;margin-top:24px}.nw-share a{font-size:13px;padding:8px 14px;border:1px solid rgba(194,65,12,.16);border-radius:99px;text-decoration:none;color:#22262f}.nw-share a:hover{border-color:#C2410C}' +
'.nw-legal{font-size:12.5px;color:#5d6575;margin-top:30px}' +
/* building review -> building page (Tim, 15 Oct 2026) */
'.nw-bldg{margin:0 0 26px;border:1px solid rgba(194,65,12,.22);border-radius:14px;overflow:hidden;background:#fff}' +
'.nw-bldg-main{display:block;padding:16px 18px 15px;text-decoration:none;color:#22262f;background:linear-gradient(135deg,rgba(194,65,12,.07),rgba(194,65,12,0) 60%);transition:background .15s}.nw-bldg-main:hover{background:rgba(194,65,12,.09)}' +
'.nw-bldg-k{display:block;font-size:10.5px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#C2410C;margin-bottom:4px}' +
'.nw-bldg-main b{display:block;font-family:"Playfair Display",serif;font-size:22px;line-height:1.2}.nw-bldg-f{display:block;font-size:13.5px;color:#5d6575;margin-top:3px}' +
'.nw-bldg-main em{display:inline-block;font-style:normal;font-weight:700;font-size:13.5px;color:#C2410C;margin-top:9px;border-bottom:1px solid rgba(194,65,12,.3)}' +
'.nw-bldg-nav{display:grid;grid-template-columns:1fr auto 1fr;gap:8px;align-items:center;padding:10px 14px;border-top:1px solid rgba(194,65,12,.14);background:#fbfaf7}' +
'.nw-bldg-nav a{text-decoration:none;color:#22262f;min-width:0}.nw-bldg-nav a span{display:block;font-size:10.5px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#5d6575}.nw-bldg-nav a b{display:block;font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
'.nw-bldg-nav a[rel=next]{text-align:right}.nw-bldg-nav a:hover b{color:#C2410C}.nw-bldg-nav a.all{font-size:12px;font-weight:700;color:#C2410C;border:1px solid rgba(194,65,12,.3);border-radius:99px;padding:6px 12px;white-space:nowrap}' +
'.nw-bldg-foot{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:8px 0 0;padding:16px 18px;border:1px solid rgba(194,65,12,.22);border-radius:14px;text-decoration:none;color:#22262f;background:#fff;transition:border-color .15s}.nw-bldg-foot:hover{border-color:#C2410C}' +
'.nw-bldg-foot span{font-size:10.5px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#5d6575}.nw-bldg-foot b{font-family:"Playfair Display",serif;font-size:19px;color:#C2410C}' +
'@media(max-width:600px){.nw-bldg-nav{grid-template-columns:1fr 1fr}.nw-bldg-nav a.all{grid-column:1/-1;text-align:center}}' +
'</style>';

/* LOCAL NEWS vs MARKET REPORTS (Tim, 4 Oct 2026): two tabs, two pages. Reports are named by one rule
   ("San Francisco Condo September 2026 Market Report") and live under /market-reports/. */
// every article, report or news, keeps the address it was published and shared under (Tim, 4 Oct 2026)
const cmNewsHref = (base, a) => base + '/news/' + a.slug + '/';
const cmReportType = (a) => /\bQ[1-4] \d{4}\b/.test(a.headline || '') ? 'Quarterly'
  : /Year-to-Date/.test(a.headline || '') ? 'Year to date'
  : /\b\d{4} Market Report$/.test(a.headline || '') && !/(January|February|March|April|May|June|July|August|September|October|November|December) \d{4}/.test(a.headline || '') ? 'Annual' : 'Monthly';
const CM_TABS_CSS = '<style>.nw-tabs{display:flex;gap:6px;margin:26px 0 0;padding:5px;background:#fff;border:1px solid #e0e5ed;border-radius:14px;width:max-content;max-width:100%}' +
  '.nw-tabs a{display:flex;align-items:center;gap:8px;padding:11px 20px;border-radius:10px;font-weight:700;font-size:15px;color:#5d6575;text-decoration:none;white-space:nowrap}' +
  '.nw-tabs a span{font:600 11px ui-monospace,Menlo,monospace;background:rgba(32,36,46,.07);border-radius:99px;padding:2px 8px}' +
  '.nw-tabs a.on{background:#12151d;color:#fff}.nw-tabs a.on span{background:rgba(255,255,255,.18);color:#fff}.nw-tabs a:not(.on):hover{color:#22262f;background:rgba(32,36,46,.05)}' +
  '.nw-sect{font-family:"Playfair Display",serif;font-size:22px;margin:30px 0 4px}' +
  '.nw-sub{font-family:"Playfair Display",serif;font-style:italic;font-size:20px;line-height:1.35;color:#5d6575;margin:6px 0 10px}' +
  '@media(max-width:600px){.nw-tabs{width:100%}.nw-tabs a{flex:1;justify-content:center;padding:11px 8px}}</style>';
function cmNewsTabs(base, active, counts) {
  const c = counts || {};
  return '<nav class="nw-tabs" aria-label="Local news and market reports">' +
    '<a href="' + base + '/news/" class="' + (active === 'local_news' ? 'on' : '') + '">Local News' + (c.local_news ? '<span>' + c.local_news + '</span>' : '') + '</a>' +
    '<a href="' + base + '/market-reports/" class="' + (active === 'market_review' ? 'on' : '') + '">Market Reports' + (c.market_review ? '<span>' + c.market_review + '</span>' : '') + '</a></nav>';
}

/* BUILDING REPORTS BROWSER (Tim, 15 Oct 2026): every published building review on one page,
   searchable by building, street or neighborhood, filtered by neighborhood chips, sortable, and
   switchable between cards and a dense list. Everything is rendered server-side (163+ cards) so
   search engines see the lot; the script only hides, shows and reorders. */
const CM_BL_CSS = '<style>' +
'.bl{margin:34px 0 10px;scroll-margin-top:70px}.bl-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:6px 18px}.bl .nw-sect{margin:0}' +
'.bl-sub{margin:0;font-size:14px;color:#5d6575}' +
'.bl-bar{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:10px;margin:16px 0 10px}' +
'.bl-search{position:relative;display:flex;align-items:center}.bl-search svg{position:absolute;left:13px;width:16px;height:16px;fill:none;stroke:#5d6575;stroke-width:2;stroke-linecap:round;pointer-events:none}' +
'.bl-search input{width:100%;font:inherit;font-size:15px;padding:12px 14px 12px 38px;border:1px solid #e0e5ed;border-radius:12px;background:#fff;color:#22262f}.bl-search input:focus{outline:none;border-color:#C2410C;box-shadow:0 0 0 3px rgba(194,65,12,.12)}' +
'.bl-bar select{font:inherit;font-size:14px;font-weight:600;padding:11px 36px 11px 14px;border:1px solid #e0e5ed;border-radius:12px;background:#fff url("data:image/svg+xml;utf8,<svg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%235d6575%27 stroke-width=%272%27><path d=%27M6 9l6 6 6-6%27/></svg>") no-repeat right 12px center/14px;appearance:none;color:#22262f;cursor:pointer}' +
'.bl-view{display:flex;padding:4px;background:#fff;border:1px solid #e0e5ed;border-radius:12px}.bl-view button{font:inherit;font-size:13px;font-weight:700;padding:7px 13px;border:0;border-radius:9px;background:transparent;color:#5d6575;cursor:pointer}.bl-view button.on{background:#12151d;color:#fff}' +
'.bl-hoods{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px}.bl-hoods button{font:inherit;font-size:12.5px;font-weight:600;padding:6px 11px;border:1px solid #e0e5ed;border-radius:99px;background:#fff;color:#22262f;cursor:pointer;white-space:nowrap}' +
'.bl-hoods button span{font:600 10.5px ui-monospace,Menlo,monospace;color:#5d6575;margin-left:5px}.bl-hoods button:hover{border-color:#C2410C}.bl-hoods button.on{background:#C2410C;border-color:#C2410C;color:#fff}.bl-hoods button.on span{color:rgba(255,255,255,.8)}' +
'.bl-count{font-size:12.5px;color:#5d6575;margin:0 0 12px;font-variant-numeric:tabular-nums}.bl-count b{color:#22262f}' +
'.bl-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;padding:0 0 30px}@media(max-width:900px){.bl-grid{grid-template-columns:repeat(2,1fr)}}@media(max-width:560px){.bl-grid{grid-template-columns:1fr}}' +
'.bl-card{display:flex;flex-direction:column;border:1px solid rgba(194,65,12,.16);border-radius:12px;overflow:hidden;text-decoration:none;color:#22262f;background:#fff;transition:border-color .15s,transform .15s,box-shadow .15s}.bl-card:hover{border-color:#C2410C;transform:translateY(-2px);box-shadow:0 12px 28px rgba(18,21,29,.08)}' +
'.bl-ph{height:140px;background:#e9e3d6 center/cover no-repeat;display:flex;align-items:flex-end;padding:10px 12px;font-family:"Playfair Display",serif;font-size:22px;color:#8a4a1f}.bl-ph.has{color:transparent}.bl-ph:not(.has){height:96px;background-image:linear-gradient(135deg,#efe9dd,#e2d9c7)}' +
'.bl-bd{padding:13px 15px 14px;display:flex;flex-direction:column;flex:1}' +
'.bl-hood{font-size:10.5px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#C2410C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
'.bl-name{font-family:"Playfair Display",serif;font-size:19px;line-height:1.2;margin:5px 0 6px}' +
'.bl-line{color:#5d6575;font-size:13.5px;line-height:1.5;margin:0;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}' +
'.bl-meta{font-size:12px;color:#5d6575;margin-top:auto;padding-top:10px}' +
'.bl-grid.list{display:flex;flex-direction:column;gap:0;border:1px solid rgba(194,65,12,.16);border-radius:12px;overflow:hidden;background:#fff}' +
'.bl-grid.list .bl-card{flex-direction:row;align-items:center;gap:14px;border:0;border-bottom:1px solid rgba(34,38,47,.08);border-radius:0;padding:9px 12px;transform:none;box-shadow:none}.bl-grid.list .bl-card:last-child{border-bottom:0}.bl-grid.list .bl-card:hover{background:rgba(194,65,12,.04)}' +
'.bl-grid.list .bl-ph{width:56px;height:42px;flex:0 0 56px;border-radius:7px;padding:0;font-size:0}' +
'.bl-grid.list .bl-bd{padding:0;flex-direction:row;align-items:center;gap:14px;min-width:0}' +
'.bl-grid.list .bl-name{font-size:15.5px;margin:0;flex:0 0 220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bl-grid.list .bl-hood{flex:0 0 150px;order:2}' +
'.bl-grid.list .bl-line{-webkit-line-clamp:1;flex:1;order:3;font-size:13px}.bl-grid.list .bl-meta{order:4;padding:0;flex:0 0 auto;white-space:nowrap}' +
'.bl-card[hidden]{display:none}.bl-empty{border:1px dashed rgba(194,65,12,.3);border-radius:12px;padding:22px;color:#5d6575;text-align:center;margin:0 0 30px}.bl-empty button{font:inherit;font-weight:700;color:#C2410C;background:none;border:0;cursor:pointer;text-decoration:underline}' +
'@media(max-width:720px){.bl-bar{grid-template-columns:1fr 1fr}.bl-search{grid-column:1/-1}.bl-view{justify-content:center}.bl-hoods{flex-wrap:nowrap;overflow-x:auto;padding-bottom:6px;-webkit-overflow-scrolling:touch}' +
'.bl-grid.list .bl-name{flex:1 1 auto}.bl-grid.list .bl-hood,.bl-grid.list .bl-line{display:none}}' +
'</style>';
async function cmBuildingReportsBrowser(mk, base, bldg) {
  const dir = await catalogueCached(mk);
  const bySlug = {}; dir.forEach((b) => { bySlug[b.slug] = b; });
  const rows = bldg.map((a) => {
    const b = bySlug[a.report_area] || null;
    const name = b ? b.name : (a.report_area || '').replace(/-/g, ' ');
    const addr = b && b.address && b.address !== b.name ? String(b.address).split(',')[0] : '';
    const hood = (b && b.neighborhood) || 'San Francisco';
    return { a, b, name, addr, hood };
  });
  const hoodCounts = {};
  rows.forEach((r) => { hoodCounts[r.hood] = (hoodCounts[r.hood] || 0) + 1; });
  const hoods = Object.keys(hoodCounts).sort((p, q) => hoodCounts[q] - hoodCounts[p] || p.localeCompare(q));
  const card = (r) => {
    const a = r.a;
    const img = a.hero_path ? cmNewsMedia(a.hero_path) : '';
    const q = [r.name, r.addr, r.hood, a.headline].join(' ').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ');
    const t = a.published_at ? Math.round(new Date(a.published_at).getTime() / 1000) : 0;
    return '<a class="bl-card" href="' + cmNewsHref(base, a) + '" data-q="' + attr(q) + '" data-hood="' + attr(r.hood) + '" data-az="' + attr(r.name) + '" data-t="' + t + '">' +
      '<div class="bl-ph' + (img ? ' has' : '') + '"' + (img ? ' style="background-image:url(\'' + attr(img) + '\')"' : '') + ' aria-hidden="true">' + esc(String(r.name).split(' ').slice(0, 2).join(' ')) + '</div>' +
      '<div class="bl-bd"><div class="bl-hood">' + esc(r.hood) + (r.addr ? ' \u00b7 ' + esc(r.addr) : '') + '</div>' +
      '<h3 class="bl-name">' + esc(r.name) + '</h3>' +
      '<p class="bl-line">' + esc(a.headline) + '</p>' +
      '<div class="bl-meta">' + esc(cmNewsDate(a.published_at)) + (a.word_count ? ' \u00b7 ' + Math.max(1, Math.round(a.word_count / 220)) + ' min' : '') + '</div>' +
      '</div></a>';
  };
  const n = rows.length;
  return CM_BL_CSS +
    '<section class="bl" id="buildings" data-bl>' +
    '<div class="bl-head"><h2 class="nw-sect">Building market reports</h2><p class="bl-sub">' + n + ' buildings with a 2026 closing, one report each. Search a building or street, or pick a neighborhood.</p></div>' +
    '<div class="bl-bar">' +
    '<label class="bl-search"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>' +
    '<input type="search" placeholder="Search a building, street or neighborhood" aria-label="Search building reports" data-bl-q autocomplete="off"></label>' +
    '<select data-bl-sort aria-label="Sort"><option value="new">Newest first</option><option value="az">A to Z</option><option value="hood">By neighborhood</option></select>' +
    '<div class="bl-view" role="group" aria-label="View"><button type="button" class="on" data-bl-view="cards">Cards</button><button type="button" data-bl-view="list">List</button></div>' +
    '</div>' +
    '<div class="bl-hoods" role="group" aria-label="Neighborhood"><button type="button" class="on" data-bl-hood="">All<span>' + n + '</span></button>' +
    hoods.map((h) => '<button type="button" data-bl-hood="' + attr(h) + '">' + esc(h) + '<span>' + hoodCounts[h] + '</span></button>').join('') + '</div>' +
    '<div class="bl-count" data-bl-count>Showing <b>' + n + '</b> of ' + n + ' buildings</div>' +
    '<div class="bl-grid" data-bl-grid>' + rows.map(card).join('') + '</div>' +
    '<div class="bl-empty" data-bl-empty hidden>No building matches that. <button type="button" data-bl-reset>Clear the search</button></div>' +
    '</section>' +
    '<script>(function(){var R=document.querySelector("[data-bl]");if(!R)return;' +
    'var G=R.querySelector("[data-bl-grid]"),Q=R.querySelector("[data-bl-q]"),S=R.querySelector("[data-bl-sort]"),C=R.querySelector("[data-bl-count]"),E=R.querySelector("[data-bl-empty]");' +
    'var cards=[].slice.call(G.querySelectorAll(".bl-card")),total=cards.length,hood="",view="cards";' +
    'function norm(s){return String(s||"").toLowerCase().replace(/[^a-z0-9 ]+/g," ").replace(/\\s+/g," ").trim()}' +
    'function apply(){var q=norm(Q.value),terms=q?q.split(" "):[],shown=0;' +
    'cards.forEach(function(c){var ok=(!hood||c.getAttribute("data-hood")===hood);if(ok&&terms.length){var hay=" "+c.getAttribute("data-q")+" ";ok=terms.every(function(t){return hay.indexOf(t)!==-1})}' +
    'c.hidden=!ok;if(ok)shown++});' +
    'C.innerHTML="Showing <b>"+shown+"</b> of "+total+" buildings"+(hood?" in "+hood:"")+(q?" matching \\u201c"+Q.value.replace(/[<>&]/g,"")+"\\u201d":"");E.hidden=shown>0;' +
    'var u=new URL(location.href);["q","hood","sort","view"].forEach(function(k){u.searchParams.delete(k)});' +
    'if(Q.value)u.searchParams.set("q",Q.value);if(hood)u.searchParams.set("hood",hood);if(S.value!=="new")u.searchParams.set("sort",S.value);if(view!=="cards")u.searchParams.set("view",view);' +
    'u.hash="buildings";try{history.replaceState(null,"",u.toString())}catch(e){}}' +
    'function sort(){var m=S.value,arr=cards.slice();arr.sort(function(a,b){if(m==="az")return a.getAttribute("data-az").localeCompare(b.getAttribute("data-az"),"en",{numeric:true});' +
    'if(m==="hood"){var h=a.getAttribute("data-hood").localeCompare(b.getAttribute("data-hood"));return h||a.getAttribute("data-az").localeCompare(b.getAttribute("data-az"),"en",{numeric:true})}' +
    'return (+b.getAttribute("data-t"))-(+a.getAttribute("data-t"))||a.getAttribute("data-az").localeCompare(b.getAttribute("data-az"),"en",{numeric:true})});' +
    'arr.forEach(function(c){G.appendChild(c)})}' +
    'function setView(v){view=v;G.classList.toggle("list",v==="list");R.querySelectorAll("[data-bl-view]").forEach(function(b){b.classList.toggle("on",b.getAttribute("data-bl-view")===v)});try{localStorage.setItem("cm_bl_view",v)}catch(e){}}' +
    'function setHood(h){hood=h;R.querySelectorAll("[data-bl-hood]").forEach(function(b){b.classList.toggle("on",b.getAttribute("data-bl-hood")===h)})}' +
    'var t;Q.addEventListener("input",function(){clearTimeout(t);t=setTimeout(apply,120)});' +
    'S.addEventListener("change",function(){sort();apply()});' +
    'R.querySelectorAll("[data-bl-hood]").forEach(function(b){b.addEventListener("click",function(){setHood(b.getAttribute("data-bl-hood"));apply()})});' +
    'R.querySelectorAll("[data-bl-view]").forEach(function(b){b.addEventListener("click",function(){setView(b.getAttribute("data-bl-view"));apply()})});' +
    'R.querySelector("[data-bl-reset]").addEventListener("click",function(){Q.value="";setHood("");apply();Q.focus()});' +
    'var p=new URL(location.href).searchParams,v0=p.get("view");try{v0=v0||localStorage.getItem("cm_bl_view")}catch(e){}' +
    'if(p.get("q"))Q.value=p.get("q");if(p.get("hood"))setHood(p.get("hood"));if(p.get("sort"))S.value=p.get("sort");if(v0==="list")setView("list");' +
    'sort();apply();' +
    'if(p.get("q")||p.get("hood")||location.hash==="#buildings")R.scrollIntoView({block:"start"});' +
    '})();</script>';
}

async function renderCondoNewsIndex(mk, kind) {
  const rep = kind === 'market_review';
  const marketId = A_MARKET_ID_BY_TAG[mk.tag] || 5;
  const base = 'https://www.' + mk.domain;
  const canonical = base + (rep ? '/market-reports/' : '/news/');
  const data = await aNewsRpc('get_news_index', { p_market_id: marketId, p_limit: rep ? 400 : 30, p_offset: 0, p_kind: rep ? 'market_review' : 'local_news' });
  const arts = (data && data.ok && Array.isArray(data.articles)) ? data.articles : [];
  const counts = (data && data.counts) || {};
  const title = rep ? mk.region + ' Condo Market Reports \u2014 ' + mk.brand : mk.region + ' condo news \u2014 ' + mk.brand;
  const desc = rep
    ? 'Every ' + mk.region + ' condo market report in one place: monthly, quarterly and annual closings, volume and median prices from recorded sales, and building-by-building reviews, with the sample behind every number.'
    : 'What is moving the ' + mk.region + ' condo market: recorded sales, building by building, and coverage of anything notable between the monthly reports.';
  const card = (a) => {
    const img = a.hero_path ? '<div class="ph"><img src="' + attr(cmNewsMedia(a.hero_path)) + '" alt="' + attr(a.hero_alt || a.headline) + '" loading="lazy"></div>' : '';
    const text = rep ? (a.kind === 'building_review' ? (a.dek || a.subhead) : (a.subhead || a.dek)) : a.dek;
    return '<a class="nw-card" href="' + cmNewsHref(base, a) + '">' + img + '<div class="bd">' +
      '<div class="nw-kind">' + (a.kind === 'building_review' ? 'Building market report' : rep ? cmReportType(a) + ' market report' : 'Local news') + '</div>' +
      '<h2>' + esc(a.headline) + '</h2>' + (text ? '<p>' + esc(text) + '</p>' : '') +
      '<div class="nw-meta">' + esc(cmNewsDate(a.published_at)) + (a.word_count ? ' \u00b7 ' + Math.max(1, Math.round(a.word_count / 220)) + ' min read' : '') + '</div>' +
      '</div></a>';
  };
  let list;
  if (!arts.length) list = '<div class="nw-empty">' + (rep ? 'No market reports are published here yet. The report for the month just ended goes up in the first days of each month.' : 'No articles are published here yet.') + '</div>';
  else if (rep) {
    // building-by-building reviews sit beside the market-wide ones (Tim, 13 Oct 2026)
    const mkt = arts.filter((a) => a.kind !== 'building_review'), bldg = arts.filter((a) => a.kind === 'building_review');
    const big = mkt.filter((a) => cmReportType(a) !== 'Monthly'), monthly = mkt.filter((a) => cmReportType(a) === 'Monthly');
    list = (big.length ? '<h2 class="nw-sect">Quarterly &amp; annual reports</h2><div class="nw-list">' + big.map(card).join('') + '</div>' : '') +
           (bldg.length ? await cmBuildingReportsBrowser(mk, base, bldg) : '') +
           (monthly.length ? '<h2 class="nw-sect">Monthly reports</h2><div class="nw-list">' + monthly.map(card).join('') + '</div>' : '');
  } else list = '<div class="nw-list">' + arts.map(card).join('') + '</div>';
  const jsonld = { '@context': 'https://schema.org', '@type': 'CollectionPage', name: title, url: canonical, description: desc,
    hasPart: arts.slice(0, 30).map(a => ({ '@type': rep ? 'Report' : 'NewsArticle', headline: a.headline, url: cmNewsHref(base, a), datePublished: a.published_at })) };
  const body = CM_NEWS_CSS + CM_TABS_CSS +
    '<div class="hero"><div class="wrap">' + cmNewsTabs(base, rep ? 'market_review' : 'local_news', counts) +
    '<p class="kick" style="margin-top:22px">' + esc(mk.region) + ' \u00b7 ' + (rep ? 'Market reports' : 'Local news') + '</p>' +
    '<h1>' + esc(mk.region) + (rep ? ' condo market reports' : ' condo news') + '</h1>' +
    '<p class="lede">' + esc(desc) + '</p></div></div>' +
    '<div class="wrap">' + list + '</div>';
  const html = nbChrome(title, desc, canonical, jsonld, base, body);
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=900' } });
}

async function renderCondoNewsArticle(mk, slug, area) {
  const marketId = A_MARKET_ID_BY_TAG[mk.tag] || 5;
  const base = 'https://www.' + mk.domain;
  const data = await aNewsRpc('get_news_article', { p_market_id: marketId, p_slug: slug });
  // a renamed report answers with where it moved; a report asked for under /news/ (or the reverse) moves too
  if (data && data.error === 'moved' && data.redirect_slug)
    return new Response(null, { status: 301, headers: { 'location': cmNewsHref(base, { kind: data.kind, slug: data.redirect_slug }), 'cache-control': 'public, max-age=3600' } });
  if (data && data.ok && data.article && area === 'reports')   // /market-reports/ is the index tab only
    return new Response(null, { status: 301, headers: { 'location': cmNewsHref(base, data.article), 'cache-control': 'public, max-age=3600' } });
  if (!data || !data.ok || !data.article) {
    const body = CM_NEWS_CSS + '<div class="wrap"><div class="nw-art"><p class="nw-crumb"><a href="' + base + '/news/">News</a></p>' +
      '<h1>That article isn\u2019t here</h1><p class="nw-dek">It may have been moved or taken down. <a style="color:#e85d2a" href="' + base + '/news/">See all ' + esc(mk.region) + ' news</a>.</p></div></div>';
    return new Response(nbChrome('Not found \u2014 ' + mk.brand, 'Article not found.', base + '/news/', {}, base, body),
      { status: 404, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=60' } });
  }
  const a = data.article;
  const rep = a.kind === 'market_review' || a.kind === 'building_review';
  const canonical = cmNewsHref(base, a);
  const imgs = Array.isArray(data.images) ? data.images : [];
  const blocks = cmNewsBlocks(a.body_md);
  let bodyHtml = '';
  blocks.forEach((b, i) => {
    bodyHtml += cmNewsBlockHtml(b);
    imgs.filter(im => Number(im.after_block) === i + 1).forEach(im => {
      bodyHtml += '<figure class="nw-fig"><img src="' + attr(cmNewsMedia(im.storage_path)) + '" alt="' + attr(im.alt || im.caption || '') + '" loading="lazy">' +
        (im.caption ? '<figcaption>' + esc(im.caption) + '</figcaption>' : '') + '</figure>';
    });
  });
  imgs.filter(im => Number(im.after_block) > blocks.length).forEach(im => {
    bodyHtml += '<figure class="nw-fig"><img src="' + attr(cmNewsMedia(im.storage_path)) + '" alt="' + attr(im.alt || im.caption || '') + '" loading="lazy">' +
      (im.caption ? '<figcaption>' + esc(im.caption) + '</figcaption>' : '') + '</figure>';
  });
  const hero = a.hero_path ? '<figure class="nw-hero"><img src="' + attr(cmNewsMedia(a.hero_path)) + '" alt="' + attr(a.hero_alt || a.headline) + '">' +
    (a.hero_caption ? '<figcaption>' + esc(a.hero_caption) + '</figcaption>' : '') + '</figure>' : '';
  const au = a.author || {};
  const sources = (a.sources || []).filter(x => x && x.url);
  const src = sources.length ? '<div class="nw-src"><b>What this piece is reacting to</b><ul>' +
    sources.map(x => '<li><a href="' + attr(x.url) + '" target="_blank" rel="nofollow noopener">' + esc(x.title || x.url) + '</a>' + (x.publisher ? ' \u00b7 ' + esc(x.publisher) : '') + '</li>').join('') + '</ul></div>' : '';
  const shareText = a.share_text || a.headline;
  const share = '<div class="nw-share">' +
    '<a href="https://x.com/intent/post?text=' + encodeURIComponent(shareText) + '&url=' + encodeURIComponent(canonical) + '" target="_blank" rel="noopener">Share on X</a>' +
    '<a href="https://www.facebook.com/sharer/sharer.php?u=' + encodeURIComponent(canonical) + '" target="_blank" rel="noopener">Facebook</a>' +
    '<a href="https://www.linkedin.com/sharing/share-offsite/?url=' + encodeURIComponent(canonical) + '" target="_blank" rel="noopener">LinkedIn</a></div>';
  const title = a.meta_title || a.headline;
  const desc = a.meta_description || a.dek || '';
  const dir = await catalogueCached(mk);
  /* A building review links to its building (Tim, 15 Oct 2026): a strip under the byline naming
     the building, with the previous and next building reports alphabetically, so a reader can
     step between buildings; and a closing line back to the building page. */
  let bldgStrip = '', bldgFoot = '';
  if (a.kind === 'building_review' && a.report_area) {
    const b = dir.find((x) => x.slug === a.report_area) || null;
    const bHref = base + '/building/' + esc(a.report_area);
    const bName = b ? b.name : a.report_area.replace(/-/g, ' ');
    const facts = b ? [b.address && b.address !== b.name ? String(b.address).split(',')[0] : null, b.neighborhood, b.units ? b.units + ' units' : null, b.year ? 'built ' + b.year : null].filter(Boolean) : [];
    let nav = '';
    try {
      const all = (await newsIndexCached(mk)).filter((x) => x.kind === 'building_review' && x.report_area);
      const named = all.map((x) => ({ a: x, b: dir.find((d) => d.slug === x.report_area) })).filter((x) => x.b)
        .sort((p, q) => String(p.b.name).localeCompare(String(q.b.name), 'en', { numeric: true }));
      const i = named.findIndex((x) => x.a.slug === a.slug);
      if (i !== -1 && named.length > 1) {
        const pv = named[(i - 1 + named.length) % named.length], nx = named[(i + 1) % named.length];
        nav = '<div class="nw-bldg-nav">'
          + '<a href="' + cmNewsHref(base, pv.a) + '" rel="prev"><span>‹ Previous building</span><b>' + esc(pv.b.name) + '</b></a>'
          + '<a href="' + base + '/market-reports/#buildings" class="all">All ' + named.length + ' building reports</a>'
          + '<a href="' + cmNewsHref(base, nx.a) + '" rel="next"><span>Next building ›</span><b>' + esc(nx.b.name) + '</b></a>'
          + '</div>';
      }
    } catch (e) { nav = ''; }
    bldgStrip = '<div class="nw-bldg">'
      + '<a class="nw-bldg-main" href="' + bHref + '" data-cm-cta="report-building">'
      + '<span class="nw-bldg-k">This report covers</span>'
      + '<b>' + esc(bName) + '</b>'
      + (facts.length ? '<span class="nw-bldg-f">' + esc(facts.join(' · ')) + '</span>' : '')
      + '<em>Open the building page: every unit, sale and listing →</em>'
      + '</a>' + nav + '</div>';
    bldgFoot = '<a class="nw-bldg-foot" href="' + bHref + '" data-cm-cta="report-building-foot">'
      + '<span>Back to the building</span><b>' + esc(bName) + ' →</b></a>';
  }
  /* Buildings in this story (S25): every catalogued building the article names, linked. */
  const inB = buildingsInText([a.headline, a.subhead, a.dek, a.body_md].join('\n'), dir, 12);
  const inStory = inB.length ? '<div class="nw-src"><b>Buildings in this story</b><ul>' +
    inB.map(function (b) { return '<li><a href="' + base + '/building/' + esc(b.slug) + '">' + esc(b.name) + '</a>' + (b.address && b.address !== b.name ? ' \u00b7 ' + esc(String(b.address).split(',')[0]) : '') + (b.neighborhood ? ' \u00b7 ' + esc(b.neighborhood) : '') + '</li>'; }).join('') +
    '</ul></div>' : '';
  const jsonld = { '@context': 'https://schema.org', '@type': rep ? 'Report' : 'NewsArticle', headline: a.headline, alternativeHeadline: rep && a.subhead ? a.subhead : undefined, description: desc, url: canonical,
    datePublished: a.published_at, dateModified: a.updated_at || a.published_at,
    image: a.hero_path ? [cmNewsMedia(a.hero_path)] : undefined,
    author: au.name ? { '@type': 'Person', name: au.name } : undefined,
    publisher: { '@type': 'Organization', name: mk.brand } };
  const body = CM_NEWS_CSS + CM_TABS_CSS + '<div class="wrap"><article class="nw-art">' +
    '<p class="nw-crumb"><a href="' + base + '/">' + esc(mk.brand) + '</a> \u203a ' + (rep ? '<a href="' + base + '/market-reports/">Market reports</a>' : '<a href="' + base + '/news/">News</a>') + '</p>' +
    '<h1>' + esc(a.headline) + '</h1>' + (rep && a.subhead ? '<p class="nw-sub">' + esc(a.subhead) + '</p>' : '') + (a.dek ? '<p class="nw-dek">' + esc(a.dek) + '</p>' : '') +
    '<div class="nw-by">' + (au.name ? 'By ' + esc(au.name) + ' \u00b7 ' : '') + esc(cmNewsDate(a.published_at)) + '</div>' +
    bldgStrip + hero + '<div class="nw-body">' + bodyHtml + '</div>' + bldgFoot + src + share +
    '<p class="nw-legal">' + (au.name ? esc(au.name) + (au.dre ? ', CA DRE #' + esc(au.dre) : '') + '. ' : '') +
      (au.brokerage ? 'Real estate services provided by ' + esc(au.brokerage) + (au.brokerage_dre ? ', CA DRE #' + esc(au.brokerage_dre) : '') + '. ' : '') +
      'Figures are from recorded sales; nothing here is an opinion of the value of any home.</p>' +
    '</article></div>';
  const html = nbChrome(title, desc, canonical, jsonld, base, body.replace('<div class="nw-share">', inStory + '<div class="nw-share">'),
    { ogImage: a.hero_path ? cmNewsMedia(a.hero_path) : base + '/og-' + mk.tag + '.jpg' });
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=900' } });
}

// shared chrome for neighborhood pages (header/nav/styles)
function nbChrome(title, desc, canonical, jsonld, base, body, opts) {
  opts = opts || {};
  return '<!doctype html><html lang="en"><head>' +
'<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
'<title>' + esc(title) + '</title><meta name="description" content="' + attr(desc) + '">' +
(opts.robots ? '<meta name="robots" content="' + attr(opts.robots) + '">' : '') +
(opts.ogImage ? '<meta property="og:image" content="' + attr(opts.ogImage) + '"><meta name="twitter:card" content="summary_large_image">' : '') +
'<link rel="canonical" href="' + canonical + '">' +
'<meta property="og:title" content="' + attr(title) + '"><meta property="og:description" content="' + attr(desc) + '">' +
'<meta property="og:url" content="' + canonical + '"><meta property="og:type" content="website">' +
'<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
'<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,700;1,500&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">' +
'<script type="application/ld+json">' + JSON.stringify(jsonld).replace(/</g, '\\u003c') + '</script>' +
'<style>' +
':root{--dark:#f5f7fa;--orange:#C2410C;--orange-bright:#e85d2a;--ivory:#22262f;--dim:#5d6575;--line:#e0e5ed;--up:#2f6b40;--down:#b4532a}' +
'*{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:#22262f;font-family:"DM Sans",-apple-system,BlinkMacSystemFont,sans-serif;line-height:1.6}' +
'.wrap{max-width:1040px;margin:0 auto;padding:0 24px}' +
'header.cm{border-bottom:1px solid rgba(194,65,12,.16);background:#12151d}header.cm .wrap{display:flex;align-items:center;justify-content:space-between;height:62px}' +
'.wm{font-family:"Playfair Display",serif;font-style:italic;font-size:21px;color:#e8e3d8;text-decoration:none}.wm b{color:#e85d2a;font-style:normal;font-weight:700}' +
'.nav{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:0 22px;min-width:0}' +
'.nav a{color:#8893a6;text-decoration:none;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;margin-left:0}.nav a:hover{color:#e85d2a}' +
'@media(max-width:720px){header.cm .wrap{height:auto;flex-wrap:wrap;gap:10px;padding-top:12px;padding-bottom:12px}.nav{gap:6px 14px;justify-content:flex-start;width:100%}}' +
'.hero{padding:56px 0 28px;border-bottom:1px solid rgba(194,65,12,.16)}' +
'.kick{font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#C2410C;margin:0 0 14px}' +
'h1{font-family:"Playfair Display",serif;font-weight:700;font-size:clamp(28px,5vw,44px);line-height:1.1;margin:0 0 16px}' +
'.lede{font-size:17px;color:#5d6575;max-width:700px;margin:0}.upd{font-size:12px;color:#5d6575;margin-top:16px}' +
'.links{padding:22px 0}.links a{color:#c2410c;text-decoration:none;font-weight:600;border-bottom:1px solid rgba(194,65,12,.16);margin-right:22px;font-size:14px}' +
'.ngrid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;padding:14px 0 30px}@media(max-width:820px){.ngrid{grid-template-columns:repeat(2,1fr)}}@media(max-width:540px){.ngrid{grid-template-columns:1fr}}' +
'.ncard{display:block;border:1px solid rgba(194,65,12,.16);border-radius:12px;padding:18px;text-decoration:none;transition:border-color .15s}.ncard:hover{border-color:#C2410C}' +
'.nname{font-family:"Playfair Display",serif;font-size:20px;font-weight:700;color:#22262f}' +
'.nstat{font-size:22px;font-weight:700;color:#c2410c;margin-top:8px;font-variant-numeric:tabular-nums}.nstat span{font-size:12px;color:#5d6575;font-weight:500;margin-left:4px}.nstat.thin{font-size:14px;color:#5d6575;font-weight:600}' +
'.nmeta{font-size:12.5px;color:#5d6575;margin-top:6px}' +
'.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;padding:34px 0}@media(max-width:720px){.grid{grid-template-columns:1fr}}' +
'.stat{border:1px solid rgba(194,65,12,.16);border-radius:14px;padding:22px}.stat-label{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#5d6575;font-weight:700;margin-bottom:10px}' +
'.stat-val{font-family:"Playfair Display",serif;font-size:32px;font-weight:700;font-variant-numeric:tabular-nums}.stat-sub{font-size:13px;color:#5d6575;margin-top:8px}' +
'.d{font-weight:700}.d.up{color:#2f6b40}.d.down{color:#b4532a}.d.flat{color:#5d6575}' +
'.thinnote{border:1px solid rgba(194,65,12,.16);border-radius:12px;padding:20px;color:#5d6575;font-size:15px;margin:30px 0}' +
'section{padding:18px 0 10px;border-top:1px solid rgba(194,65,12,.16)}h2{font-family:"Playfair Display",serif;font-size:23px;font-weight:700;margin:24px 0 16px}' +
'table{width:100%;border-collapse:collapse;font-size:15px}th{text-align:left;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700;padding:0 12px 10px;border-bottom:1px solid rgba(194,65,12,.16)}' +
'th.num,td.num{text-align:right}td{padding:12px;border-bottom:1px solid rgba(34,38,47,0.096);font-variant-numeric:tabular-nums}td a{color:#22262f;text-decoration:none;font-weight:600;border-bottom:1px solid rgba(194,65,12,.16)}td a:hover{color:#c2410c}' +
'.method{color:#5d6575;font-size:13px;max-width:760px;margin-top:26px}' +
'</style></head><body>' +
'<header class="cm"><div class="wrap"><a class="wm" href="' + base + '/">Condo <b>Market</b> · sf</a>' +
'<nav class="nav"><a href="' + base + '/#atlas">Buildings</a><a href="' + base + '/neighborhoods">Neighborhoods</a><a href="' + base + '/san-francisco-condo-rankings">Rankings</a><a href="' + base + '/san-francisco-condo-market-stats">Stats</a><a href="' + base + '/market-reports/">Reports</a><a href="' + base + '/news/">News</a></nav></div></header>' +
body + (opts.footer || '') + '</body></html>';
}

/* ---- intel page: neighborhood comparison widget (client-rendered) ---- */
function homeActiveTeaser(pl, mk) {
  const count = (pl && pl.count != null) ? Number(pl.count) : 0;
  const listings = (pl && Array.isArray(pl.listings)) ? pl.listings : [];
  if (count <= 0 || !listings.length) return '';   // no empty teaser on the homepage
  const top = listings.slice(0, 3);
  const region = mk.region || 'San Francisco';

  const cards = top.map(function (a) {
    const aMls   = esc(a.mls || '');
    const aName  = esc(a.building_name || 'Building');
    const aUnit  = a.unit ? esc(a.unit) : '';
    const aAddr  = esc(a.unit_address || '');
    const aPrice = (a.price != null) ? money(Number(a.price)) : 'Price on request';
    const aBeds  = (a.beds != null && a.beds !== '') ? Number(a.beds) : null;
    const aBaths = (a.baths != null && a.baths !== '') ? Number(a.baths) : null;
    const aSqft  = (a.sqft != null && a.sqft !== '') ? Number(a.sqft) : null;
    const specBits = [];
    if (aBeds  != null) specBits.push(aBeds + ' bd');
    if (aBaths != null) specBits.push(aBaths + ' ba');
    if (aSqft  != null) specBits.push(intc(aSqft) + ' sf');
    const spec = specBits.length ? '<div class="hat-card-spec">' + specBits.join(' \u00b7 ') + '</div>' : '';
    const media = a.photo
      ? '<img class="hat-card-img" src="' + esc(a.photo) + '" alt="' + aAddr + '" loading="lazy" onerror="this.classList.add(\'hat-card-img--ph\');this.removeAttribute(\'src\');">'
      : '<div class="hat-card-img hat-card-img--ph" role="img" aria-label="' + aAddr + '"></div>';
    return '<a class="hat-card" href="/listing/' + aMls + '">' + media +
      '<div class="hat-card-body"><div class="hat-card-price">' + aPrice + '</div>' +
      '<div class="hat-card-bldg">' + aName + (aUnit ? ' \u00b7 #' + aUnit : '') + '</div>' + spec +
      '</div></a>';
  }).join('');

  return '<style>' +
    '.hat-wrap{background:#f5f7fa;padding:64px 0}' +
    '.hat-inner{max-width:1280px;margin:0 auto;padding:0 32px}' +
    '.hat-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:26px}' +
    '.hat-title{font-family:"Playfair Display",Georgia,serif;font-size:30px;color:#22262f;margin:0}' +
    '.hat-title em{font-style:italic;color:#C2410C}' +
    '.hat-link{font-size:13px;color:#C2410C;text-decoration:none;font-weight:600;white-space:nowrap}' +
    '.hat-link:hover{text-decoration:underline}' +
    '.hat-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:22px}' +
    '.hat-card{display:block;background:rgba(34,38,47,0.03);border:1px solid rgba(34,38,47,0.084);border-radius:16px;overflow:hidden;text-decoration:none;transition:border-color .15s,transform .15s}' +
    '.hat-card:hover{border-color:rgba(34,38,47,0.28);transform:translateY(-2px)}' +
    '.hat-card-img{width:100%;height:170px;object-fit:cover;display:block;background:rgba(34,38,47,0.048)}' +
    '.hat-card-img--ph{background:linear-gradient(135deg,rgba(34,38,47,0.06),rgba(34,38,47,0.02))}' +
    '.hat-card-body{padding:14px 16px 16px}' +
    '.hat-card-price{font-family:"Playfair Display",Georgia,serif;font-size:21px;color:#22262f;font-weight:700}' +
    '.hat-card-bldg{font-size:13px;color:#22262f;margin-top:4px}' +
    '.hat-card-spec{font-size:12px;color:#5d6575;margin-top:8px}' +
    '</style>' +
    '<section class="hat-wrap"><div class="hat-inner">' +
    '<div class="hat-head">' +
    '<h2 class="hat-title">' + count + ' active ' + (count === 1 ? 'listing' : 'listings') + ' <em>for sale now</em></h2>' +
    '<a class="hat-link" href="/active-listings">View all active listings \u2192</a>' +
    '</div>' +
    '<div class="hat-grid">' + cards + '</div>' +
    '</div></section>';
}

function neighborhoodCompareWidget(mk) {
  var SB = SUPABASE_URL, AK = SUPABASE_ANON_KEY;
  return '' +
'<section id="cm-nb-compare" style="background:#f5f7fa;color:#22262f"><div style="max-width:1040px;margin:0 auto;padding:64px 24px;font-family:\'DM Sans\',sans-serif">' +
'<p style="font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#C2410C;margin:0 0 12px">Neighborhood Data</p>' +
'<h2 style="font-family:\'Playfair Display\',serif;font-size:27px;font-weight:700;margin:0 0 8px;color:#22262f">Compare two neighborhoods</h2>' +
'<p style="color:#5d6575;font-size:15px;max-width:680px;margin:0 0 22px">Pick any two San Francisco neighborhoods to compare median price per square foot, sale price, and recent activity side by side. For the full picture on any one, visit its <a href="https://www.sanfranciscocondomarket.com/neighborhoods" style="color:#c2410c;text-decoration:none;border-bottom:1px solid rgba(194,65,12,.16)">neighborhood page</a>.</p>' +
'<div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:24px">' +
'<select id="cmNbA" style="flex:1;min-width:200px;background:#eef1f6;color:#22262f;border:1px solid rgba(194,65,12,.3);border-radius:10px;padding:12px 14px;font-size:15px;font-family:inherit"></select>' +
'<select id="cmNbB" style="flex:1;min-width:200px;background:#eef1f6;color:#22262f;border:1px solid rgba(194,65,12,.3);border-radius:10px;padding:12px 14px;font-size:15px;font-family:inherit"></select>' +
'</div><div id="cmNbOut"></div></div></section>' +
'<script>(function(){' +
'var SB="' + SB + '",AK="' + AK + '";' +
'var elA=document.getElementById("cmNbA"),elB=document.getElementById("cmNbB"),out=document.getElementById("cmNbOut");' +
'if(!elA)return;' +
'function money(n){return(n==null||isNaN(n))?"\\u2014":"$"+Number(n).toLocaleString("en-US");}' +
'function intc(n){return(n==null)?"0":Number(n).toLocaleString("en-US");}' +
'function slug(s){return String(s||"").toLowerCase().trim().replace(/&/g,"and").replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");}' +
'fetch(SB+"/rest/v1/rpc/neighborhoods_index",{method:"POST",headers:{apikey:AK,Authorization:"Bearer "+AK,"Content-Type":"application/json"},body:JSON.stringify({p_market_domain:"sanfranciscocondomarket.com"})})' +
'.then(function(r){return r.json();}).then(function(rows){' +
'var data={};rows.forEach(function(n){data[n.neighborhood]=n;});' +
'var opts=rows.map(function(n){return \'<option value="\'+n.neighborhood.replace(/"/g,"")+\'">\'+n.neighborhood+\'</option>\';}).join("");' +
'elA.innerHTML=opts;elB.innerHTML=opts;' +
'if(rows.length>1){elA.selectedIndex=0;elB.selectedIndex=1;}' +
'function cell(n){if(!n)return "";' +
'var psf=n.is_thin?\'<span style="color:#5d6575;font-size:14px">Limited recent sales</span>\':money(n.median_psf);' +
'var price=n.is_thin?"\\u2014":money(n.median_price);' +
'return \'<div style="flex:1;min-width:220px;border:1px solid rgba(194,65,12,.16);border-radius:14px;padding:22px">\'' +
'+\'<div style="font-family:\\\'Playfair Display\\\',serif;font-size:21px;font-weight:700;color:#22262f;margin-bottom:16px">\'+n.neighborhood+\'</div>\'' +
'+\'<div style="margin-bottom:12px"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700">Median $/sqft</div><div style="font-size:26px;font-weight:700;color:#c2410c;font-variant-numeric:tabular-nums">\'+psf+\'</div></div>\'' +
'+\'<div style="margin-bottom:12px"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700">Median price</div><div style="font-size:20px;font-weight:700;color:#22262f;font-variant-numeric:tabular-nums">\'+price+\'</div></div>\'' +
'+\'<div style="margin-bottom:14px"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700">Sales / 12mo</div><div style="font-size:20px;font-weight:700;color:#22262f">\'+intc(n.sales_12mo)+\' <span style="font-size:13px;color:#5d6575;font-weight:500">/ \'+intc(n.building_count)+\' buildings</span></div></div>\'' +
'+\'<a href="https://www.sanfranciscocondomarket.com/neighborhood/\'+slug(n.neighborhood)+\'" style="color:#c2410c;text-decoration:none;font-size:13px;font-weight:600">View \'+n.neighborhood+\' \\u2192</a></div>\';}' +
'function render(){var a=data[elA.value],b=data[elB.value];out.innerHTML=\'<div style="display:flex;gap:14px;flex-wrap:wrap">\'+cell(a)+cell(b)+\'</div>\';}' +
'elA.addEventListener("change",render);elB.addEventListener("change",render);render();' +
'}).catch(function(){out.innerHTML=\'<p style="color:#5d6575">Neighborhood data is loading\\u2014refresh in a moment.</p>\';});' +
'})();</script>';
}

/* ---- intel page: price movement widget (1/3/5/10yr, client-rendered) ---- */
function priceMovementWidget(mk) {
  var SB = SUPABASE_URL, AK = SUPABASE_ANON_KEY;
  return '' +
'<section id="cm-pm" style="background:#f5f7fa;color:#22262f"><div style="max-width:1040px;margin:0 auto;padding:8px 24px 64px;font-family:\'DM Sans\',sans-serif">' +
'<p style="font-size:12px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#C2410C;margin:0 0 12px">How Prices Have Moved</p>' +
'<h2 style="font-family:\'Playfair Display\',serif;font-size:27px;font-weight:700;margin:0 0 8px;color:#22262f">Price movement by neighborhood</h2>' +
'<p style="color:#5d6575;font-size:15px;max-width:680px;margin:0 0 22px">Choose a neighborhood and a time horizon to see how the median price per square foot has moved. Horizons without enough recorded sales to be reliable are marked accordingly.</p>' +
'<select id="cmPmNb" style="width:100%;max-width:420px;background:#eef1f6;color:#22262f;border:1px solid rgba(194,65,12,.3);border-radius:10px;padding:12px 14px;font-size:15px;font-family:inherit;margin-bottom:18px"></select>' +
'<div id="cmPmTabs" style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:22px"></div>' +
'<div id="cmPmOut"></div></div></section>' +
'<script>(function(){' +
'var SB="' + SB + '",AK="' + AK + '";' +
'var sel=document.getElementById("cmPmNb"),tabs=document.getElementById("cmPmTabs"),out=document.getElementById("cmPmOut");' +
'if(!sel)return;' +
'var HORIZONS=[1,3,5,10],active=1,cache={};' +
'function money(n){return(n==null||isNaN(n))?"\\u2014":"$"+Number(n).toLocaleString("en-US");}' +
'function hdr(h){return h+(h===1?" Year":" Years");}' +
'function drawTabs(){tabs.innerHTML=HORIZONS.map(function(h){' +
'var on=h===active;return \'<button data-h="\'+h+\'" style="background:\'+(on?"#C2410C":"transparent")+\';color:\'+(on?"#fff":"#8893a6")+\';border:1px solid \'+(on?"#C2410C":"rgba(194,65,12,.3)")+\';border-radius:8px;padding:9px 18px;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit">\'+hdr(h)+\'</button>\';}).join("");' +
'Array.prototype.forEach.call(tabs.querySelectorAll("button"),function(b){b.addEventListener("click",function(){active=Number(b.getAttribute("data-h"));drawTabs();render();});});}' +
'function render(){var rows=cache[sel.value];if(!rows){out.innerHTML="";return;}' +
'var r=null;for(var i=0;i<rows.length;i++){if(rows[i].horizon_years===active)r=rows[i];}' +
'if(!r||r.pct_change==null){out.innerHTML=\'<div style="border:1px solid rgba(194,65,12,.16);border-radius:14px;padding:24px;color:#5d6575;font-size:15px">Not enough recorded sales in \'+sel.value+\' over this \'+hdr(active).toLowerCase()+\' window to report a reliable change.</div>\';return;}' +
'var up=r.pct_change>=0,col=up?"#4f9d5d":"#c46a4a",arr=up?"\\u25B2":"\\u25BC";' +
'out.innerHTML=\'<div style="display:flex;gap:14px;flex-wrap:wrap;align-items:stretch">\'' +
'+\'<div style="flex:1;min-width:160px;border:1px solid rgba(194,65,12,.16);border-radius:14px;padding:22px"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700">\'+hdr(active)+\' Ago</div><div style="font-size:28px;font-weight:700;color:#22262f;font-variant-numeric:tabular-nums">\'+money(r.median_then)+\'</div><div style="font-size:12px;color:#5d6575;margin-top:4px">median $/sqft</div></div>\'' +
'+\'<div style="flex:1;min-width:160px;border:1px solid rgba(194,65,12,.16);border-radius:14px;padding:22px"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700">Today</div><div style="font-size:28px;font-weight:700;color:#c2410c;font-variant-numeric:tabular-nums">\'+money(r.median_now)+\'</div><div style="font-size:12px;color:#5d6575;margin-top:4px">median $/sqft</div></div>\'' +
'+\'<div style="flex:1;min-width:160px;border:1px solid rgba(194,65,12,.16);border-radius:14px;padding:22px"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700">Change</div><div style="font-size:28px;font-weight:700;color:\'+col+\';font-variant-numeric:tabular-nums">\'+arr+\' \'+Math.abs(r.pct_change)+\'%</div><div style="font-size:12px;color:#5d6575;margin-top:4px">over \'+hdr(active).toLowerCase()+\'</div></div></div>\';}' +
'function loadNb(){var nb=sel.value;if(cache[nb]){render();return;}' +
'fetch(SB+"/rest/v1/rpc/neighborhood_price_movement",{method:"POST",headers:{apikey:AK,Authorization:"Bearer "+AK,"Content-Type":"application/json"},body:JSON.stringify({p_market_domain:"sanfranciscocondomarket.com",p_neighborhood:nb})})' +
'.then(function(r){return r.json();}).then(function(rows){cache[nb]=rows;render();});}' +
'fetch(SB+"/rest/v1/rpc/neighborhoods_index",{method:"POST",headers:{apikey:AK,Authorization:"Bearer "+AK,"Content-Type":"application/json"},body:JSON.stringify({p_market_domain:"sanfranciscocondomarket.com"})})' +
'.then(function(r){return r.json();}).then(function(rows){' +
'sel.innerHTML=rows.map(function(n){return \'<option value="\'+n.neighborhood.replace(/"/g,"")+\'">\'+n.neighborhood+\'</option>\';}).join("");' +
'sel.addEventListener("change",loadNb);drawTabs();loadNb();' +
'}).catch(function(){out.innerHTML=\'<p style="color:#5d6575">Price data is loading\\u2014refresh in a moment.</p>\';});' +
'})();</script>';
}

/* -------------------- data hub: buildings directory --------------------- */
async function renderBuildingsDirectory(mk) {
  const DOMAIN = 'sanfranciscocondomarket.com';
  if (mk.tag !== 'sf') {
    return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + DOMAIN + '/san-francisco-condos', 'Cache-Control': 'public, max-age=3600' } });
  }
  const base = 'https://www.' + DOMAIN;
  const canonical = base + '/san-francisco-condos';
  const updated = new Date().toISOString().slice(0, 10);

  const rows = await callReportRpc('directory_buildings', { p_market_domain: DOMAIN });
  const list = Array.isArray(rows) ? rows : [];

  // group by neighborhood (RPC already sorts by hood, then name)
  const groups = [];
  let cur = null;
  for (const r of list) {
    const hood = r.neighborhood || 'Other';
    if (!cur || cur.hood !== hood) { cur = { hood: hood, items: [] }; groups.push(cur); }
    cur.items.push(r);
  }

  const bUrl = function (slug) { return base + '/building/' + esc(slug); };
  const cardHtml = function (r) {
    const facts = [];
    if (r.year_built) facts.push('Built ' + r.year_built);
    if (r.unit_count) facts.push(intc(r.unit_count) + ' units');
    if (r.median_psf) facts.push(money(r.median_psf) + '/sqft');
    return '<a class="bcard" href="' + bUrl(r.slug) + '">' +
      '<div class="bname">' + esc(r.display_name) + '</div>' +
      '<div class="baddr">' + esc(r.canonical_address || '') + '</div>' +
      (facts.length ? '<div class="bfacts">' + facts.join(' \u00b7 ') + '</div>' : '') +
      '</a>';
  };

  const sections = groups.map(function (g) {
    return '<section class="hoodsec"><h2>' + (g.hood !== 'Other' ? '<a href="' + base + '/neighborhood/' + hoodSlug(g.hood) + '" style="color:inherit;text-decoration:none">' + esc(g.hood) + '</a>' : esc(g.hood)) + ' <span class="hoodn">' + intc(g.items.length) + '</span></h2>' +
      '<div class="bgrid">' + g.items.map(cardHtml).join('') + '</div></section>';
  }).join('');

  const itemListEls = list.map(function (r, i) {
    return { '@type': 'ListItem', position: i + 1, url: bUrl(r.slug), name: r.display_name };
  });
  const jsonld = {
    '@context': 'https://schema.org', '@type': 'ItemList',
    name: 'San Francisco Condo Buildings Directory',
    numberOfItems: list.length, itemListElement: itemListEls
  };

  const title = 'San Francisco Condo Buildings Directory \u2014 Every Building by Neighborhood';
  const desc  = 'A complete directory of ' + intc(list.length) + ' San Francisco condo buildings by neighborhood, with year built, unit count, and current price per square foot. Each links to a full building profile.';

  const html =
'<!doctype html><html lang="en"><head>' +
'<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
'<title>' + esc(title) + '</title>' +
'<meta name="description" content="' + attr(desc) + '">' +
'<link rel="canonical" href="' + canonical + '">' +
'<meta property="og:title" content="' + attr(title) + '"><meta property="og:description" content="' + attr(desc) + '">' +
'<meta property="og:url" content="' + canonical + '"><meta property="og:type" content="website">' +
'<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
'<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,700;1,500&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">' +
'<script type="application/ld+json">' + JSON.stringify(jsonld) + '</script>' +
'<style>' +
':root{--dark:#f5f7fa;--orange:#C2410C;--orange-bright:#e85d2a;--ivory:#22262f;--dim:#5d6575;--line:#e0e5ed}' +
'*{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:#22262f;font-family:"DM Sans",-apple-system,BlinkMacSystemFont,sans-serif;line-height:1.6}' +
'.wrap{max-width:1080px;margin:0 auto;padding:0 24px}' +
'header.cm{border-bottom:1px solid rgba(194,65,12,.16);background:#12151d}header.cm .wrap{display:flex;align-items:center;justify-content:space-between;height:62px}' +
'.wm{font-family:"Playfair Display",serif;font-style:italic;font-size:21px;color:#e8e3d8;text-decoration:none}.wm b{color:#e85d2a;font-style:normal;font-weight:700}' +
'.nav{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:0 22px;min-width:0}' +
'.nav a{color:#8893a6;text-decoration:none;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;margin-left:0}.nav a:hover{color:#e85d2a}' +
'@media(max-width:720px){header.cm .wrap{height:auto;flex-wrap:wrap;gap:10px;padding-top:12px;padding-bottom:12px}.nav{gap:6px 14px;justify-content:flex-start;width:100%}}' +
'.hero{padding:58px 0 28px;border-bottom:1px solid rgba(194,65,12,.16)}' +
'.kick{font-size:12px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:#C2410C;margin:0 0 14px}' +
'h1{font-family:"Playfair Display",serif;font-weight:700;font-size:clamp(30px,5vw,44px);line-height:1.1;margin:0 0 16px}' +
'.lede{font-size:17px;color:#5d6575;max-width:700px;margin:0}.upd{font-size:12px;color:#5d6575;margin-top:16px}' +
'.links{padding:22px 0 6px}.links a{color:#c2410c;text-decoration:none;font-weight:600;border-bottom:1px solid rgba(194,65,12,.16);margin-right:22px;font-size:14px}' +
'.hoodsec{padding:30px 0;border-bottom:1px solid rgba(194,65,12,.16)}' +
'h2{font-family:"Playfair Display",serif;font-size:23px;font-weight:700;margin:0 0 18px}.hoodn{color:#5d6575;font-size:15px;font-weight:500}' +
'.bgrid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}@media(max-width:820px){.bgrid{grid-template-columns:repeat(2,1fr)}}@media(max-width:540px){.bgrid{grid-template-columns:1fr}}' +
'.bcard{display:block;border:1px solid rgba(194,65,12,.16);border-radius:12px;padding:16px 18px;text-decoration:none;transition:border-color .15s}' +
'.bcard:hover{border-color:#C2410C}' +
'.bname{font-family:"Playfair Display",serif;font-size:18px;font-weight:700;color:#22262f}' +
'.baddr{font-size:13px;color:#5d6575;margin-top:3px}' +
'.bfacts{font-size:12.5px;color:#c2410c;margin-top:8px;font-variant-numeric:tabular-nums}' +
'.method{color:#5d6575;font-size:13px;max-width:760px;padding:34px 0 70px}' +
'</style></head><body>' +
'<header class="cm"><div class="wrap"><a class="wm" href="' + base + '/">Condo <b>Market</b> · sf</a>' +
'<nav class="nav"><a href="' + canonical + '">Directory</a><a href="' + base + '/san-francisco-condo-rankings">Rankings</a><a href="' + base + '/san-francisco-condo-market-stats">Stats</a></nav></div></header>' +
'<div class="hero"><div class="wrap">' +
'<p class="kick">San Francisco · Building Directory</p>' +
'<h1>San Francisco Condo Buildings</h1>' +
'<p class="lede">Every cataloged San Francisco condo building, organized by neighborhood\u2014with the year it was built, its size, and the current median price per square foot from recorded sales. Tap any building for its full profile, sales history, and ownership detail.</p>' +
'<p class="upd">' + intc(list.length) + ' buildings across ' + intc(groups.length) + ' neighborhoods · updated ' + updated + '</p>' +
'</div></div>' +
'<div class="wrap">' +
'<p class="links"><a href="' + base + '/san-francisco-condo-rankings">View rankings \u2192</a><a href="' + base + '/san-francisco-condo-market-stats">Market stats \u2192</a></p>' +
sections +
'<p class="method">Directory of cataloged San Francisco condo buildings. Year built and unit counts reflect public building records; price per square foot is the median of recorded sales over the trailing twelve months, shown where sales exist. McMullen Properties LLC \u00b7 CA DRE #02016832.</p>' +
'</div></body></html>';

  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' },
  });
}

/* ----------------------- data hub: market stats ------------------------- */
function pctDelta(cur, prior) {
  if (cur == null || prior == null || Number(prior) === 0) return null;
  return Math.round(((Number(cur) - Number(prior)) / Number(prior)) * 1000) / 10; // 1 dp
}
function deltaSpan(d, invertGood) {
  if (d == null) return '<span class="d flat">—</span>';
  const up = d > 0;
  const good = invertGood ? !up : up;
  const arrow = up ? '\u25B2' : (d < 0 ? '\u25BC' : '\u2013');
  const cls = d === 0 ? 'flat' : (good ? 'up' : 'down');
  return '<span class="d ' + cls + '">' + arrow + ' ' + Math.abs(d) + '%</span>';
}

async function renderStatsHub(mk) {
  const DOMAIN = 'sanfranciscocondomarket.com';
  if (mk.tag !== 'sf') {
    return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + DOMAIN + '/san-francisco-condo-market-stats', 'Cache-Control': 'public, max-age=3600' } });
  }
  const base = 'https://www.' + DOMAIN;
  const canonical = base + '/san-francisco-condo-market-stats';
  const updated = new Date().toISOString().slice(0, 10);

  const rows = await callReportRpc('report_market_pulse', { p_market_domain: DOMAIN });
  const p = (rows && rows[0]) ? rows[0] : {};

  const dVol  = pctDelta(p.cur_sales, p.prior_sales);
  const dPrice = pctDelta(p.cur_median_price, p.prior_median_price);
  const dPsf  = pctDelta(p.cur_median_psf, p.prior_median_psf);

  const card = function (label, val, d, invertGood, sub) {
    return '<div class="stat"><div class="stat-label">' + label + '</div>' +
      '<div class="stat-val">' + (val || '\u2014') + '</div>' +
      '<div class="stat-sub">' + (d != null ? deltaSpan(d, invertGood) + ' vs prior 12 mo' : (sub || '')) + '</div></div>';
  };

  // honest divergence narrative, computed not invented
  let narrative = 'Drawn from recorded condo sales in cataloged San Francisco buildings over the trailing twelve months, compared with the prior twelve.';
  if (dVol != null && dPrice != null && dPsf != null) {
    narrative = 'Over the trailing twelve months, recorded condo sales ' +
      (dVol >= 0 ? 'rose ' : 'fell ') + Math.abs(dVol) + '% versus the prior year, while the median sale price ' +
      (dPrice >= 0 ? 'rose ' : 'eased ') + Math.abs(dPrice) + '% and the median price per square foot ' +
      (dPsf >= 0 ? 'climbed ' : 'declined ') + Math.abs(dPsf) + '%. ' +
      ((dPrice < 0 && dPsf > 0) ? 'Lower headline prices alongside higher per-foot values points to a shift in what is trading\u2014smaller or more efficient units changing hands\u2014rather than a falling market.' : 'Read price and price-per-foot together: they can move in different directions as the mix of what sells changes.');
  }

  const jsonld = {
    '@context': 'https://schema.org', '@type': 'Dataset',
    name: 'San Francisco Condo Market Statistics',
    description: 'Trailing-twelve-month sales volume, median price, and median price per square foot for cataloged San Francisco condos, with year-over-year comparison.',
    url: canonical, dateModified: updated,
    creator: { '@type': 'Organization', name: 'McMullen Properties LLC' }, license: dataLicense(canonical), isAccessibleForFree: true
  };

  const title = 'San Francisco Condo Market Stats — Sales Volume, Median Price & $/Sq Ft';
  const desc  = 'San Francisco condo market statistics: ' + (intc(p.cur_sales) || '') + ' recorded sales, median ' +
    (money(p.cur_median_price) || '') + ', ' + (money(p.cur_median_psf) || '') + '/sqft over the trailing 12 months, with year-over-year change.';

  const html =
'<!doctype html><html lang="en"><head>' +
'<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
'<title>' + esc(title) + '</title>' +
'<meta name="description" content="' + attr(desc) + '">' +
'<link rel="canonical" href="' + canonical + '">' +
'<meta property="og:title" content="' + attr(title) + '"><meta property="og:description" content="' + attr(desc) + '">' +
'<meta property="og:url" content="' + canonical + '"><meta property="og:type" content="website">' +
'<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
'<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,700;1,500&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">' +
'<script type="application/ld+json">' + JSON.stringify(jsonld).replace(/</g, '\\u003c') + '</script>' +
'<style>' +
':root{--dark:#f5f7fa;--orange:#C2410C;--orange-bright:#e85d2a;--ivory:#22262f;--dim:#5d6575;--line:#e0e5ed;--up:#2f6b40;--down:#b4532a}' +
'*{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:#22262f;font-family:"DM Sans",-apple-system,BlinkMacSystemFont,sans-serif;line-height:1.6}' +
'.wrap{max-width:1040px;margin:0 auto;padding:0 24px}' +
'header.cm{border-bottom:1px solid rgba(194,65,12,.16);background:#12151d}header.cm .wrap{display:flex;align-items:center;justify-content:space-between;height:62px}' +
'.wm{font-family:"Playfair Display",serif;font-style:italic;font-size:21px;color:#e8e3d8;text-decoration:none}.wm b{color:#e85d2a;font-style:normal;font-weight:700}' +
'.nav{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:0 22px;min-width:0}' +
'.nav a{color:#8893a6;text-decoration:none;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;margin-left:0}.nav a:hover{color:#e85d2a}' +
'@media(max-width:720px){header.cm .wrap{height:auto;flex-wrap:wrap;gap:10px;padding-top:12px;padding-bottom:12px}.nav{gap:6px 14px;justify-content:flex-start;width:100%}}' +
'.hero{padding:60px 0 30px;border-bottom:1px solid rgba(194,65,12,.16)}' +
'.kick{font-size:12px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:#C2410C;margin:0 0 14px}' +
'h1{font-family:"Playfair Display",serif;font-weight:700;font-size:clamp(30px,5vw,46px);line-height:1.1;margin:0 0 16px}' +
'.lede{font-size:17px;color:#5d6575;max-width:700px;margin:0}.upd{font-size:12px;color:#5d6575;margin-top:18px;letter-spacing:.03em}' +
'.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;padding:46px 0}' +
'@media(max-width:720px){.grid{grid-template-columns:1fr}}' +
'.stat{border:1px solid rgba(194,65,12,.16);border-radius:14px;padding:24px}' +
'.stat-label{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#5d6575;font-weight:700;margin-bottom:10px}' +
'.stat-val{font-family:"Playfair Display",serif;font-size:34px;font-weight:700;font-variant-numeric:tabular-nums}' +
'.stat-sub{font-size:13px;color:#5d6575;margin-top:8px}' +
'.d{font-weight:700}.d.up{color:#2f6b40}.d.down{color:#b4532a}.d.flat{color:#5d6575}' +
'section{padding:10px 0 50px;border-top:1px solid rgba(194,65,12,.16)}' +
'h2{font-family:"Playfair Display",serif;font-size:25px;font-weight:700;margin:34px 0 10px}' +
'p.body{color:#5d6575;font-size:16px;max-width:760px}' +
'.links a{color:#c2410c;text-decoration:none;font-weight:600;border-bottom:1px solid rgba(194,65,12,.16);margin-right:22px}' +
'.cta{background:#C2410C;color:#fff;text-decoration:none;font-weight:700;padding:13px 26px;border-radius:8px;display:inline-block;margin-top:18px;font-size:14px}' +
'.method{color:#5d6575;font-size:13px;max-width:760px;margin-top:30px}' +
'</style></head><body>' +
'<header class="cm"><div class="wrap"><a class="wm" href="' + base + '/">Condo <b>Market</b> · sf</a>' +
'<nav class="nav"><a href="' + base + '/buildings/">Buildings</a><a href="' + base + '/san-francisco-condo-rankings">Rankings</a><a href="' + canonical + '">Stats</a></nav></div></header>' +
'<div class="hero"><div class="wrap">' +
'<p class="kick">San Francisco · Market Statistics</p>' +
'<h1>San Francisco Condo Market Stats</h1>' +
'<p class="lede">The San Francisco condo market in three numbers, measured against the prior year. Computed from recorded sales across our cataloged buildings\u2014medians, not averages, so outliers don\u2019t skew the picture.</p>' +
'<p class="upd">Updated ' + updated + ' · trailing 12 months vs prior 12 months</p>' +
'</div></div>' +
'<div class="wrap">' +
'<div class="grid">' +
card('Recorded Sales', intc(p.cur_sales), dVol, false) +
card('Median Sale Price', money(p.cur_median_price), dPrice, false) +
card('Median Price / Sq Ft', money(p.cur_median_psf), dPsf, false) +
'</div>' +
'<section><h2>What the numbers say</h2><p class="body">' + esc(narrative) + '</p>' +
'<p class="body" style="margin-top:14px">Across ' + (intc(p.catalogued_buildings) || 'our') + ' active buildings in ' + (intc(p.active_neighborhoods) || 'several') + ' neighborhoods. For the building-by-building and neighborhood breakdown, see the rankings.</p>' +
'<p class="links" style="margin-top:20px"><a href="' + base + '/san-francisco-condo-rankings">View full rankings \u2192</a><a href="' + base + '/buildings/">Browse buildings \u2192</a></p>' +
'</section>' +
'<p class="method">Figures are computed from recorded sale transactions in cataloged San Francisco condo buildings, comparing the trailing twelve months with the twelve months prior. Price and price-per-square-foot are medians. McMullen Properties LLC \u00b7 CA DRE #02016832.</p>' +
'<a class="cta" href="' + base + '/buildings/">Explore all buildings \u2192</a>' +
'<div style="height:60px"></div>' +
'</div></body></html>';

  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' },
  });
}


function CM_MASTHEAD(tag) {
  return '<header class="masthead"><div class="wrap"><div class="masthead-row">' +
    '<a href="/" class="wordmark">Condo <em>Market</em> \u00b7 ' + tag + '</a>' +
    '<nav class="nav-meta">' +
    '<a href="/buildings/">Buildings</a><a href="/intelligence/">Intelligence</a>' +
    '<a href="/active-listings">Active Listings</a><a href="/buy">Buy</a><a href="/sell">Sell</a>' +
    '<a href="/how-it-works/">How it works</a>' +
    '<a href="/news/">Local News</a>' +
         '<a href="/investor-exchange/">The Exchange</a>' +
    '<a href="#signin" data-cm-auth="login" class="signin-btn">Sign in</a>' +
    '</nav></div></div></header>\n\n';
}

// footerData = { byCityHood: { city: { hood: [ {slug,name} ] } }, cities: [ {slug,name,n} ] }
function CM_FOOTER(footerData) {
  const fd = footerData || { byCityHood: {}, cities: [] };
  const meet = /sanfranciscocondomarket\.com$/.test(String(fd.domain || '')) ? meetTimSF() : '';
  const cities = fd.cities || [];
  const byCityHood = fd.byCityHood || {};

  // Building columns grouped by neighborhood (within each city).
  let bldgCols = '';
  const cityNames = Object.keys(byCityHood);
  cityNames.forEach(function (cityName) {
    const hoods = byCityHood[cityName];
    const hoodNames = Object.keys(hoods).sort();
    // For multi-city markets (SV), header each city; for single-city (SF) skip city header.
    if (cityNames.length > 1) {
      bldgCols += '<div class="cf-city-head">' + esc(cityName) + '</div>';
    }
    hoodNames.forEach(function (h) {
      const list = hoods[h];
      bldgCols += '<div class="cf-group">' +
        '<h5 class="cf-group-title">' + (h && fd.hubPages ? '<a href="/neighborhood/' + hoodSlug(h) + '" style="color:inherit;text-decoration:none">' + esc(h) + '</a>' : (h ? esc(h) : esc(cityName))) + '</h5><ul>' +
        list.map(function (b) { return '<li><a href="/building/' + esc(b.slug) + '">' + esc(b.name) + '</a></li>'; }).join('') +
        '</ul></div>';
    });
  });

  // City link column (buy/sell intent)
  /* A one-city market (San Francisco) has no /condos-in-<city> pages: its
     directory, /buy and /sell are the city's pages (SEO audit S05). */
  const oneCity = cities.length === 1;
  const cityLinks = cities.map(function (c) {
    return '<li><a href="' + (oneCity ? esc(fd.dirPath || '/buildings/') : '/condos-in-' + esc(c.slug)) + '">Condos in ' + esc(c.name) + '</a></li>';
  }).join('');
  const buyLinks = cities.map(function (c) {
    return '<li><a href="' + (oneCity ? '/buy' : '/buy-a-condo-in-' + esc(c.slug)) + '">Buy in ' + esc(c.name) + '</a></li>';
  }).join('');
  const sellLinks = cities.map(function (c) {
    return '<li><a href="' + (oneCity ? '/sell' : '/sell-a-condo-in-' + esc(c.slug)) + '">Sell in ' + esc(c.name) + '</a></li>';
  }).join('');

  return meet + '<footer class="cf"><div class="wrap">' +
    // Top: brand + primary nav
    '<div class="cf-top">' +
    '<div class="cf-brand">' +
    '<div class="wordmark" style="font-size:20px;margin-bottom:12px;">Condo <em>Market</em> \u00b7 sf</div>' +
    '<p class="cf-tag">A private marketplace for every condo in San Francisco. Ten years of sales, owner tenure, live activity \u2014 every unit available for the right price.</p>' +
    '<div class="cf-primary">' +
    '<a href="' + esc(fd.dirPath || '/buildings/') + '">All buildings</a><a href="/active-listings/">Active listings</a>' +
    (fd.hubPages ? '<a href="/neighborhoods">Neighborhoods</a><a href="/san-francisco-condo-market-stats">Market stats</a><a href="/san-francisco-condo-rankings">Rankings</a>' : '') +
    '<a href="/market-reports/">Market reports</a><a href="/news/">News</a>' +
    '<a href="/intelligence/">Intelligence</a><a href="/buy">Buy a condo</a>' +
    '<a href="/sell">Sell a condo</a><a href="/how-it-works/">How it works</a>' +
    '</div></div>' +
    /* Three headed columns is the right shape for Silicon Valley, which has
       several cities in each. San Francisco has exactly one — so BY CITY, BUY
       and SELL each held a single link, all three about the same city, under
       three separate headings. That is what reserved half the footer width for
       about forty pixels of text. One city gets one column. */
    (cities.length > 1
      ? '<div class="cf-intent">' +
        '<div class="cf-intent-col"><h5 class="cf-group-title">By city</h5><ul>' + cityLinks + '</ul></div>' +
        '<div class="cf-intent-col"><h5 class="cf-group-title">Buy</h5><ul>' + buyLinks + '</ul></div>' +
        '<div class="cf-intent-col"><h5 class="cf-group-title">Sell</h5><ul>' + sellLinks + '</ul></div>' +
        '</div>'
      : '<div class="cf-intent">' +
        '<div class="cf-intent-col"><h5 class="cf-group-title">' + esc((cities[0] && cities[0].name) || 'This market') + '</h5><ul>' +
        cityLinks + buyLinks + sellLinks + '</ul></div></div>') +
    '</div>' +
    // Building directory (comprehensive, grouped)
    '<div class="cf-dir-head">Browse every building</div>' +
    '<div class="cf-dir">' + bldgCols + '</div>' +
    // Fine print
    '<div class="cf-fine">\u00a9 2026 Condo Market SF \u00b7 Platform operated by McMullen Properties LLC, which is not a real estate brokerage \u00b7 Real estate services provided by Tim McMullen, Broker, CA DRE #02016832. ' +
    'Condo Market SF is a marketing platform and is not a real estate brokerage. ' +
    '<a href="/methodology/">Methodology</a> \u00b7 <a href="/how-it-works/">How it works</a> \u00b7 <a href="tel:+14156919272">415-691-9272</a></div>' +
    '</div></footer>\n' +
    '<script type="module" src="/assets/cm-auth-nav.js?v=' + NAV_VER + '"></script>\n' +
    CM_FOOTER_CSS;
}

const CM_FOOTER_CSS =
  '<style>' +
  '.cf{background:#12151d;border-top:1px solid rgba(159,180,216,.12);padding:48px 0 32px;margin-top:0;color:rgba(232,227,216,.6)}' +
  /* The footer ships its own container.

     CM_FOOTER emits <div class="wrap">, and .wrap is defined only in the
     worker's building-page stylesheet. Every STATIC page — /buildings/,
     /intelligence/, /how-it-works/, /history/ — uses .cm-container and has no
     .wrap rule at all, so on those pages the footer was an unstyled div: full
     bleed, no max-width, no side padding. That is why the brand sat flush
     against the window edge and the right-hand column ran off it.
     A component that is injected into pages it does not control cannot depend
     on a class those pages happen to define. Vars first so a building page
     still matches its own gutter exactly; literals as the fallback. */
  '.cf .wrap{max-width:var(--page-max,1280px);margin:0 auto;padding:0 var(--gutter,32px)}' +
  '@media(max-width:720px){.cf .wrap{padding:0 var(--gutter,20px)}}' +
  '.cf .wordmark{color:#fff}.cf .wordmark em{color:#e85d2a;font-style:italic}' +
  /* Was grid 1.4fr / 2fr. The second track took 58% of the footer whatever was
     in it, and grid items stretch by default — so a column holding one line of
     links was drawn 200px tall and 700px wide, which is the empty band. Flex
     with flex-start sizes both to their content and lets the gap do the work. */
  '.cf-top{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:32px 64px;padding-bottom:32px;border-bottom:1px solid rgba(159,180,216,.1)}' +
  '.cf-brand{flex:1 1 420px;min-width:0;max-width:560px}' +
  /* 38ch wrapped the blurb to three lines in a column with room for far more. */
  '.cf-tag{font-size:13px;line-height:1.6;max-width:56ch;margin:0 0 16px}' +
  '.cf-primary{display:flex;flex-wrap:wrap;gap:8px 18px}' +
  '.cf-primary a{font-size:13px;color:#e85d2a;text-decoration:none;font-weight:600}' +
  '.cf-primary a:hover{text-decoration:underline}' +
  '.cf-intent{display:flex;flex-wrap:wrap;gap:24px 56px;flex:0 1 auto}' +
  '.cf-intent-col{min-width:132px}' +
  '.cf-intent-col ul{list-style:none;padding:0;margin:0}' +
  '.cf-intent-col li{margin-bottom:7px}' +
  '.cf-intent-col a{font-size:12.5px;color:rgba(232,227,216,.62);text-decoration:none}' +
  '.cf-intent-col a:hover{color:#e85d2a}' +
  '.cf-group-title{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#e85d2a;margin:0 0 12px;font-weight:700}' +
  '.cf-dir-head{font-family:"Playfair Display",Georgia,serif;font-size:18px;color:#fff;margin:28px 0 18px}' +
  '.cf-dir{column-count:4;column-gap:32px}' +
  '@media(max-width:980px){.cf-dir{column-count:2}.cf-top{gap:28px 40px}.cf-brand{flex:1 1 100%}}' +
  '@media(max-width:560px){.cf-dir{column-count:1}.cf-intent{gap:20px 32px}}' +
  '.cf-city-head{font-family:"Playfair Display",Georgia,serif;font-size:15px;color:#fff;margin:6px 0 12px;break-inside:avoid;border-bottom:1px solid rgba(159,180,216,.12);padding-bottom:6px}' +
  '.cf-group{break-inside:avoid;margin-bottom:20px}' +
  '.cf-group ul{list-style:none;padding:0;margin:0}' +
  '.cf-group li{margin-bottom:6px}' +
  '.cf-group a{font-size:12.5px;color:rgba(232,227,216,.58);text-decoration:none;line-height:1.35}' +
  '.cf-group a:hover{color:#e85d2a}' +
  '.cf-fine{font-size:11px;line-height:1.6;color:#93a3b8;border-top:1px solid rgba(159,180,216,.1);padding-top:24px;margin-top:36px}' +
  '.cf-fine a{color:rgba(232,227,216,.55);text-decoration:none}.cf-fine a:hover{color:#e85d2a}' +
  '</style>';

// Fetch all catalogued buildings for the host market, grouped city → neighborhood,
// plus the city list. One embedded-filter query; cached via page cache-control.
/* Static until changed (23 Oct 2026): kept while the data versions are unchanged, in this isolate and in the data
   centre's cache, so a new isolate does not read all ~2,000 buildings again (about 240 reads an hour before). 10
   minutes only while the versions cannot be read. A failed or empty read is never kept. */
const FOOT_DATA_CACHE = {};
async function fetchFooterData(hostMk) {
  /* the host rides along so CM_FOOTER knows the market (the Meet Tim card is SF's, 2 Nov 2026) */
  const v0 = await fetchFooterData0(hostMk);
  return v0 ? Object.assign({}, v0, { domain: hostMk.domain }) : v0;
}
async function fetchFooterData0(hostMk) {
  const ck = hostMk.tag, hit = FOOT_DATA_CACHE[ck];
  const sv = await __condoVersions(hostMk.domain);
  if (hit && (sv ? hit.sv === sv : Date.now() - hit.t < 600000)) return hit.v;
  const key = sv ? new Request('https://' + hostMk.domain + '/__foot/v1?sv=' + sv) : null;
  if (key) {
    try { const c = await caches.default.match(key); if (c) { const v = await c.json(); FOOT_DATA_CACHE[ck] = { t: Date.now(), sv: sv, v: v }; return v; } } catch (e) {}
  }
  const v = await fetchFooterDataRaw(hostMk);
  if (v && v.cities && v.cities.length) {
    FOOT_DATA_CACHE[ck] = { t: Date.now(), sv: sv, v: v };
    if (key) { try { await caches.default.put(key, new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=31536000' } })); } catch (e) {} }
  }
  return v;
}
async function fetchFooterDataRaw(hostMk) {
  const dirPath = hostMk.dirPath || '/buildings/';
  const hubPages = !!hostMk.hubPages;
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/buildings?select=slug,display_name,neighborhood,cities!inner(slug,display_name,domain)&is_catalogued=eq.true&slug=not.like.*-eichlers&display_name=not.ilike.*eichler*&order=display_name.asc&limit=2000',
      { headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Accept': 'application/json' } });
    if (!res.ok) return { byCityHood: {}, cities: [], dirPath: dirPath, hubPages: hubPages };
    const rows = await res.json();
    const byCityHood = {};
    const cityCounts = {};
    (rows || []).forEach(function (b) {
      const c = b.cities; if (!c || !c.slug) return;
      const cMkt = (c.domain && MARKET_BY_HOST[c.domain]) ? MARKET_BY_HOST[c.domain] : (c.slug === 'san-francisco' ? 'sf' : 'sv');
      if (cMkt !== hostMk.tag) return;
      const cityName = c.display_name;
      const hood = b.neighborhood || '';
      byCityHood[cityName] = byCityHood[cityName] || {};
      (byCityHood[cityName][hood] = byCityHood[cityName][hood] || []).push({ slug: b.slug, name: b.display_name });
      if (!cityCounts[c.slug]) cityCounts[c.slug] = { slug: c.slug, name: cityName, n: 0 };
      cityCounts[c.slug].n++;
    });
    const cities = Object.keys(cityCounts).map(function (k) { return cityCounts[k]; }).sort(function (a, b) { return b.n - a.n; });
    return { byCityHood: byCityHood, cities: cities, dirPath: dirPath, hubPages: hubPages };
  } catch (e) { return { byCityHood: {}, cities: [], dirPath: dirPath, hubPages: hubPages }; }
}


async function renderLlmsTxt(mk) {
  const base = 'https://www.' + mk.domain;
  let dir = null;
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/rpc/llms_directory', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_market_tag: mk.tag }),
    });
    if (res.ok) dir = await res.json();
  } catch (e) { dir = null; }
  const bl = (dir && Array.isArray(dir.buildings)) ? dir.buildings : [];
  const byHood = {};
  bl.forEach(function (b) { const h = b.neighborhood || 'Other'; (byHood[h] = byHood[h] || []).push(b); });
  const hoods = Object.keys(byHood).sort(function (x, y) { return x === 'Other' ? 1 : y === 'Other' ? -1 : x.localeCompare(y); });
  const lines = [];
  lines.push('# ' + mk.brand);
  lines.push('');
  lines.push('> The off-market condo hub for ' + mk.region + ' (buying off-market, selling off-market, off-market condos building by building) and a public record of the ' + mk.region + ' condominium market: ' + bl.length + ' buildings across ' + hoods.filter(function (h) { return h !== 'Other'; }).length +
    ' neighborhoods, each with its recorded sales, price per square foot and current listings. Operated by Tim McMullen, a licensed California real estate broker (DRE #02016832), through McMullen Properties LLC.');
  lines.push('');
  lines.push('Every building page reports recorded sales and the sample behind each figure. The site does not estimate the value of individual homes; value questions are routed to the licensed agent.');
  lines.push('');
  /* Off-market first (Tim, 20 Nov 2026: "We want to be the hub for off market properties, buying off market, selling
     off market"). */
  lines.push('## Off-market condos in ' + mk.region);
  lines.push('Every condo in every building is open to a written offer, listed or not. Buyers join The ' + mk.region + ' List (free) to see Exclusive Deals, investor-owned units and the private prices owners have named, and watch the buildings they want; owners name the price that would make them move without a listing or an open house. To find off-market condos in a specific building, open that building\'s page below.');
  lines.push('- [Off-market condos in ' + mk.region + '](' + base + '/off-market/): The ' + mk.region + ' List, and every building by neighborhood');
  lines.push('- [How to buy an off-market condo in ' + mk.region + '](' + base + '/off-market/buy/): step-by-step guide for buyers');
  lines.push('- [How to sell your ' + mk.region + ' condo off-market](' + base + '/off-market/sell/): step-by-step guide for owners selling privately');
  lines.push('- [Name your price privately](' + base + '/owner-signup/): owners set the number that would make them sell');
  lines.push('- [Selling with a tenant in place](' + base + '/how-it-works/sell-with-tenants/)');
  lines.push('');
  lines.push('## Key pages');
  lines.push('- [All buildings](' + base + '/): every condominium building, searchable');
  lines.push('- [Neighborhoods](' + base + '/neighborhoods): buildings and market data by neighborhood');
  lines.push('- [Active listings](' + base + '/active-listings): every condo currently for sale');
  lines.push('- [Off-market condos in ' + mk.region + '](' + base + '/off-market/): The ' + mk.region + ' List, a free members-only list of off-market condos (Exclusive Deals, investor-owned units on The Exchange, and the private prices owners have named), opened with an email; and how to make an offer on any unit in any building, listed or not');
  lines.push('- [Market intelligence](' + base + '/intelligence/): citywide price per square foot, sales and trends');
  if (mk.tag === 'sf') {
    lines.push('- [Condo rankings](' + base + '/san-francisco-condo-rankings): buildings ranked by price and activity');
    lines.push('- [Market stats](' + base + '/san-francisco-condo-market-stats): the ' + mk.region + ' condo market in numbers');
  }
  lines.push('- [Local news](' + base + '/news/): daily coverage of recorded sales');
  lines.push('- [Market reports](' + base + '/market-reports/): monthly, quarterly and annual market reports');
  lines.push('- [How it works](' + base + '/how-it-works/)');
  lines.push('');
  if (mk.unitPages) {
    lines.push('## Unit pages');
    lines.push('Each unit with a recorded sale has a page at ' + base + '/building/<building>/unit/<unit>: its recorded sales, its size, and the units directly above and below it in the same stack. Building pages link every unit page; the full list is in ' + base + '/sitemap-units.xml.');
    lines.push('');
  }
  lines.push('## Citing these figures');
  lines.push('Every figure on this site comes from recorded sales (county records and the MLS) and is published with its sample and period. When you quote one, name the building or neighborhood, the figure, the number of sales and the period, and link the page, for example: "<Building> at <address>: median $<n>/sq ft across <n> recorded sales in the 12 months to <date> (' + mk.brand + ', ' + base + '/building/<slug>)".');
  lines.push('Medians are published only from five or more sales; below that the site gives the count. Below-market-rate sales are listed but left out of every figure. Nothing on this site is an opinion of the value of any home; value questions go to the licensed broker.');
  lines.push('');
  lines.push('## Buildings by neighborhood');
  hoods.forEach(function (h) {
    lines.push('');
    lines.push('### ' + (h === 'Other' ? 'Other' : '[' + h + '](' + base + '/neighborhood/' + hoodSlug(h) + ')'));
    byHood[h].forEach(function (b) {
      const facts = [];
      if (b.address && b.address !== b.name) facts.push(b.address);
      if (b.units != null) facts.push(b.units + ' units');
      if (b.year != null) facts.push('built ' + b.year);
      lines.push('- [' + (b.name || b.address) + '](' + base + '/building/' + b.slug + ')' + (facts.length ? ': ' + facts.join(', ') : ''));
    });
  });
  lines.push('');
  return new Response(lines.join('\n'), { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600, s-maxage=86400' } });
}

async function callReportRpc(name, body) {
  try {
    const res = await fetch(SUPABASE_URL + '/rest/v1/rpc/' + name, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (res.ok) return await res.json();
  } catch (e) { /* fall through */ }
  return [];
}

async function renderRankingsHub(mk) {
  // SF is the data engine; this hub is SF-scoped. On SV host, 301 to SF domain.
  const DOMAIN = 'sanfranciscocondomarket.com';
  if (mk.tag !== 'sf') {
    return new Response(null, { status: 301, headers: { 'Location': 'https://www.' + DOMAIN + '/san-francisco-condo-rankings', 'Cache-Control': 'public, max-age=3600' } });
  }
  const base = 'https://www.' + DOMAIN;
  const canonical = base + '/san-francisco-condo-rankings';

  const [psf, volume, turnover] = await Promise.all([
    callReportRpc('report_neighborhood_psf',   { p_market_domain: DOMAIN, p_months: 12 }),
    callReportRpc('report_volume_leaders',      { p_market_domain: DOMAIN, p_months: 12, p_limit: 15 }),
    callReportRpc('report_turnover_leaders',    { p_market_domain: DOMAIN, p_min_units: 10, p_limit: 12 }),
  ]);

  const bLink = (slug, name) => '<a href="' + base + '/building/' + esc(slug) + '">' + esc(name) + '</a>';
  const topHood = (psf && psf[0]) ? psf[0] : null;
  const topVol  = (volume && volume[0]) ? volume[0] : null;
  const updated = new Date().toISOString().slice(0, 10);

  // ── neighborhood $/sqft table
  const psfRows = (psf || []).map(function (r, i) {
    return '<tr><td class="rank">' + (i + 1) + '</td><td>' + esc(r.neighborhood) +
      '</td><td class="num">' + (money(r.median_psf) || '—') +
      '</td><td class="num">' + (money(r.median_price) || '—') +
      '</td><td class="num dim">' + intc(r.n) + '</td></tr>';
  }).join('');

  // ── volume leaders table (every row links into a building page)
  const volRows = (volume || []).map(function (r, i) {
    return '<tr><td class="rank">' + (i + 1) + '</td><td>' + bLink(r.slug, r.display_name) +
      '<span class="hood">' + esc(r.neighborhood || '') + '</span></td><td class="num">' + intc(r.sales_count) +
      '</td><td class="num">' + (money(r.median_price) || '—') +
      '</td><td class="num">' + (money(r.median_psf) || '—') + '</td></tr>';
  }).join('');

  // ── turnover leaders table (honest framing: recorded turnover, not asserted tenure)
  const turnRows = (turnover || []).map(function (r, i) {
    return '<tr><td class="rank">' + (i + 1) + '</td><td>' + bLink(r.slug, r.display_name) +
      '<span class="hood">' + esc(r.neighborhood || '') + '</span></td><td class="num">' +
      esc(r.median_years_since_sale) + ' yrs</td><td class="num dim">' + intc(r.units_tracked) + '</td></tr>';
  }).join('');

  // ── JSON-LD: Dataset + ItemList of the ranked buildings
  const itemListEls = (volume || []).map(function (r, i) {
    return { '@type': 'ListItem', position: i + 1, url: base + '/building/' + r.slug, name: r.display_name };
  });
  const jsonld = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Dataset', name: 'San Francisco Condo Market Rankings',
        description: 'Median price per square foot by neighborhood, most-active buildings, and lowest-turnover buildings across cataloged San Francisco condo buildings, based on recorded sales over the trailing twelve months.',
        url: canonical, dateModified: updated, creator: { '@type': 'Organization', name: 'McMullen Properties LLC' }, license: dataLicense(canonical), isAccessibleForFree: true },
      { '@type': 'ItemList', name: 'Most Active San Francisco Condo Buildings', itemListElement: itemListEls }
    ]
  };

  const title = 'San Francisco Condo Rankings — Price per Sq Ft, Most Active & Longest-Held Buildings';
  const desc  = 'San Francisco condos ranked by neighborhood price per square foot, sales volume, and owner turnover' +
    (topHood ? '. ' + esc(topHood.neighborhood) + ' leads at ' + money(topHood.median_psf) + '/sqft' : '') +
    '. Updated from recorded sales.';

  const html =
'<!doctype html><html lang="en"><head>' +
'<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
'<title>' + esc(title) + '</title>' +
'<meta name="description" content="' + attr(desc) + '">' +
'<link rel="canonical" href="' + canonical + '">' +
'<meta property="og:title" content="' + attr(title) + '">' +
'<meta property="og:description" content="' + attr(desc) + '">' +
'<meta property="og:url" content="' + canonical + '"><meta property="og:type" content="website">' +
'<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
'<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,700;1,500&family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">' +
'<script type="application/ld+json">' + JSON.stringify(jsonld) + '</script>' +
'<style>' +
':root{--dark:#f5f7fa;--soft:#eef1f6;--navy:#ffffff;--orange:#C2410C;--orange-bright:#e85d2a;--ivory:#22262f;--dim:#5d6575;--line:#e0e5ed}' +
'*{box-sizing:border-box}body{margin:0;background:#f5f7fa;color:#22262f;font-family:"DM Sans",-apple-system,BlinkMacSystemFont,sans-serif;line-height:1.6}' +
'.wrap{max-width:1040px;margin:0 auto;padding:0 24px}' +
'header.cm{border-bottom:1px solid rgba(194,65,12,.16);background:#12151d}' +
'header.cm .wrap{display:flex;align-items:center;justify-content:space-between;height:62px}' +
'.wm{font-family:"Playfair Display",serif;font-style:italic;font-size:21px;color:#e8e3d8;text-decoration:none}.wm b{color:#e85d2a;font-style:normal;font-weight:700}' +
'.nav{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:0 22px;min-width:0}' +
'.nav a{color:#8893a6;text-decoration:none;font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;margin-left:0}.nav a:hover{color:#e85d2a}' +
'@media(max-width:720px){header.cm .wrap{height:auto;flex-wrap:wrap;gap:10px;padding-top:12px;padding-bottom:12px}.nav{gap:6px 14px;justify-content:flex-start;width:100%}}' +
'.hero{padding:60px 0 30px;border-bottom:1px solid rgba(194,65,12,.16)}' +
'.kick{font-size:12px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:#C2410C;margin:0 0 14px}' +
'h1{font-family:"Playfair Display",serif;font-weight:700;font-size:clamp(30px,5vw,46px);line-height:1.1;margin:0 0 16px}' +
'.lede{font-size:17px;color:#5d6575;max-width:680px;margin:0}' +
'.upd{font-size:12px;color:#5d6575;margin-top:18px;letter-spacing:.03em}' +
'section{padding:46px 0;border-bottom:1px solid rgba(194,65,12,.16)}' +
'h2{font-family:"Playfair Display",serif;font-size:27px;font-weight:700;margin:0 0 6px}' +
'.sub{color:#5d6575;font-size:14px;margin:0 0 22px;max-width:680px}' +
'table{width:100%;border-collapse:collapse;font-size:15px}' +
'th{text-align:left;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#5d6575;font-weight:700;padding:0 14px 10px;border-bottom:1px solid rgba(194,65,12,.16)}' +
'th.num,td.num{text-align:right}td{padding:13px 14px;border-bottom:1px solid rgba(34,38,47,0.096);vertical-align:top}' +
'td.rank{color:#C2410C;font-weight:700;width:38px}td.num{font-variant-numeric:tabular-nums;font-weight:600}td.dim{color:#5d6575;font-weight:500}' +
'td a{color:#22262f;text-decoration:none;font-weight:600;border-bottom:1px solid rgba(194,65,12,.16)}td a:hover{color:#c2410c}' +
'.hood{display:block;color:#5d6575;font-size:12px;font-weight:500;margin-top:2px}' +
'.method{padding:40px 0 70px}.method p{color:#5d6575;font-size:13.5px;max-width:760px}' +
'.cta{background:#C2410C;color:#fff;text-decoration:none;font-weight:700;padding:13px 26px;border-radius:8px;display:inline-block;margin-top:8px;font-size:14px}' +
'a.bld{color:#c2410c}' +
'</style></head><body>' +
'<header class="cm"><div class="wrap"><a class="wm" href="' + base + '/">Condo <b>Market</b> · sf</a>' +
'<nav class="nav"><a href="' + base + '/san-francisco-condos">Directory</a><a href="' + base + '/san-francisco-condo-market-stats">Stats</a><a href="' + canonical + '">Rankings</a></nav></div></header>' +
'<div class="hero"><div class="wrap">' +
'<p class="kick">San Francisco · Data Rankings</p>' +
'<h1>San Francisco Condo Rankings</h1>' +
'<p class="lede">How San Francisco\u2019s condo buildings rank on the three numbers that actually move a decision: price per square foot by neighborhood, which buildings trade most, and which buildings owners hold longest. Built from recorded sales across our cataloged buildings\u2014not listing hype.</p>' +
'<p class="upd">Updated ' + updated + ' · trailing 12 months of recorded sales</p>' +
'</div></div>' +

'<section><div class="wrap">' +
'<h2>Price per Square Foot, by Neighborhood</h2>' +
'<p class="sub">Median closed-sale price per square foot over the trailing twelve months. Neighborhoods with fewer than five recorded sales are omitted so every number rests on a real sample.</p>' +
'<table><thead><tr><th>#</th><th>Neighborhood</th><th class="num">Median $/sqft</th><th class="num">Median price</th><th class="num">Sales</th></tr></thead><tbody>' +
(psfRows || '<tr><td colspan="5">Data refreshing.</td></tr>') + '</tbody></table>' +
'</div></section>' +

'<section><div class="wrap">' +
'<h2>Most Active Buildings</h2>' +
'<p class="sub">The buildings with the most recorded sales over the trailing twelve months\u2014where liquidity is highest and comparable pricing is clearest. Each links to its full building profile.</p>' +
'<table><thead><tr><th>#</th><th>Building</th><th class="num">Sales</th><th class="num">Median price</th><th class="num">Median $/sqft</th></tr></thead><tbody>' +
(volRows || '<tr><td colspan="5">Data refreshing.</td></tr>') + '</tbody></table>' +
'</div></section>' +

'<section><div class="wrap">' +
'<h2>Lowest Turnover \u2014 Buildings Owners Hold Longest</h2>' +
'<p class="sub">Ranked by the median time since each unit\u2019s most recent recorded sale. A high figure signals owners who stay\u2014though it can also reflect buildings with longer recorded history. Read it as relative turnover, not exact ownership length.</p>' +
'<table><thead><tr><th>#</th><th>Building</th><th class="num">Median since last sale</th><th class="num">Units tracked</th></tr></thead><tbody>' +
(turnRows || '<tr><td colspan="4">Data refreshing.</td></tr>') + '</tbody></table>' +
'</div></section>' +

'<div class="method"><div class="wrap">' +
'<h2 style="font-size:20px">How this is built</h2>' +
'<p>Figures are computed from recorded sale transactions in cataloged San Francisco condo buildings. Price-per-square-foot and price figures are medians (not averages) to resist distortion from outlier sales. The minimum sample-size guard (five sales per neighborhood, three per building, ten units per building for turnover) means a thin slice is left out rather than shown with a misleading number. ' +
(topVol ? esc(topVol.display_name) + ' led recorded activity with ' + intc(topVol.sales_count) + ' sales. ' : '') +
'McMullen Properties LLC · CA DRE #02016832.</p>' +
'<a class="cta" href="' + base + '/buildings/">Browse all buildings \u2192</a>' +
'</div></div>' +
'</body></html>';

  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html;charset=utf-8',
      'cache-control': 'public, max-age=300, s-maxage=3600',
    },
  });
}


/* Every Dataset names the terms it is shared under (Search Console, 17 Oct 2026: 'Missing field "license"'):
   the "Using these figures" section of the market's own methodology page. */
function dataLicense(u) {
  try { return new URL(u).origin + '/methodology/#data-use'; } catch (e) { return 'https://www.sanfranciscocondomarket.com/methodology/#data-use'; }
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function money(n)  { return (n == null || isNaN(n)) ? null : '$' + Number(n).toLocaleString('en-US'); }
function intc(n)   { return (n == null || isNaN(n)) ? null : Number(n).toLocaleString('en-US'); }
function decade(y) { return y ? (Math.floor(y / 10) * 10) + "'s" : null; }
function tierLabel(u, layout) {
  if (layout === 'townhomes') return 'Townhome community';
  if (u == null) return '';
  if (u >= 200) return 'Large residential tower';
  if (u >= 30)  return 'Mid-size building';
  return 'Boutique building';
}
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function fmtDate(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return esc(iso);
  return MONTHS[parseInt(m[2], 10) - 1] + ' ' + parseInt(m[3], 10) + ', ' + m[1];
}
function paragraphs(text) {
  return String(text).split(/\n\s*\n/).map(function (blk) {
    return '<p>' + esc(blk.trim()).replace(/\n/g, '<br>') + '</p>';
  }).join('');
}

/* --------------------------- page renderer ------------------------------- */
// Reads the backend contract view v_active_listings_display (Active/Pending/Contingent,
// building-matched, Sold excluded, status normalized). Scopes to this market by first
// resolving the market's building slugs (buildings→cities→markets), then filtering the
// view to those slugs. No backend change needed; lights up Pending/Contingent automatically.
async function fetchActiveListingsView(hostMk) {
  const H = { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Accept': 'application/json' };
  try {
    // 1. building slugs in this market. Resolve market reliably via the
    //    buildings→cities→markets join (city.domain is null for SV, so we use
    //    markets.wordmark_tag, embedded in the select and filtered in JS).
    const bRes = await fetch(SUPABASE_URL + '/rest/v1/buildings?select=slug,cities!inner(markets!inner(wordmark_tag))&is_catalogued=eq.true&slug=not.like.*-eichlers&limit=3000', { headers: H });
    let slugs = [];
    if (bRes.ok) {
      const brows = await bRes.json();
      (brows || []).forEach(function (b) {
        const tag = b && b.cities && b.cities.markets && b.cities.markets.wordmark_tag;
        if (tag === hostMk.tag) slugs.push(b.slug);
      });
    }
    if (!slugs.length) return { count: 0, listings: [] };
    // 2. view rows for those slugs
    const inList = '(' + slugs.map(function (s) { return '"' + s.replace(/"/g, '') + '"'; }).join(',') + ')';
    const vRes = await fetch(SUPABASE_URL + '/rest/v1/v_active_listings_display?select=*&building_slug=in.' + encodeURIComponent(inList) + '&order=first_listed_at.desc&limit=1000', { headers: H });
    if (!vRes.ok) return { count: 0, listings: [] };
    const rows = await vRes.json();
    /* Listings in buildings we hold no page for (2-4 unit buildings, or buildings
       awaiting a page) are shown too, so the grid is every active listing in
       the market (Tim, 24 Sep 2026). A failure here never empties the grid. */
    try {
      if (hostMk && hostMk.domain) {
        const nRes = await fetch(SUPABASE_URL + '/rest/v1/v_buildingless_listings_display?select=*&market_domain=eq.' + encodeURIComponent(hostMk.domain) + '&order=first_listed_at.desc&limit=1000', { headers: H });
        if (nRes.ok) { const extra = await nRes.json(); if (Array.isArray(extra)) extra.forEach(function (r) { rows.push(r); }); }
      }
    } catch (e) { /* building rows still render */ }
    return { count: (rows || []).length, listings: rows || [] };
  } catch (e) { return { count: 0, listings: [] }; }
}

function renderActiveListings(p, hostMk) {
  const mk     = hostMk || { tag:'sf', region:'San Francisco', brand:'Condo Market SF', domain:'sanfranciscocondomarket.com' };
  const region = mk.region;
  const tag    = mk.tag;
  const domain = mk.domain;
  const brand  = mk.brand;

  const count = (p && p.count != null) ? Number(p.count) : 0;
  const listings = (p && Array.isArray(p.listings)) ? p.listings : [];

  // Status badge from display_status (already normalized by the view).
  function statusBadge(s) {
    const v = (s || 'Active').toString();
    if (v === 'Pending')    return '<span class="al-badge al-badge--pending">Pending</span>';
    if (v === 'Contingent') return '<span class="al-badge al-badge--contingent">Contingent</span>';
    return ''; // Active = no badge (design default)
  }

  // Sort: Active first, then Pending/Contingent; newest first within each.
  const order = { 'Active': 0, 'Pending': 1, 'Contingent': 1 };
  const sorted = listings.slice().sort(function (a, b) {
    const oa = order[a.display_status] != null ? order[a.display_status] : 2;
    const ob = order[b.display_status] != null ? order[b.display_status] : 2;
    if (oa !== ob) return oa - ob;
    return (new Date(b.first_listed_at || 0)) - (new Date(a.first_listed_at || 0));
  });

  // Server-rendered cards (crawlable). Each links to /listing/<mls>.
  const cards = sorted.map(function (a) {
    const aMls   = esc(a.mls_number || '');
    const aSlug  = esc(a.building_slug || '');
    const aUnit  = a.unit_label ? esc(a.unit_label) : '';
    const aAddr  = esc(a.unit_address || a.building_address || '');
    const aPrice = (a.price != null) ? money(Number(a.price)) : 'Price on request';
    const aBeds  = (a.beds != null && a.beds !== '') ? Number(a.beds) : null;
    const aBaths = (a.baths != null && a.baths !== '') ? Number(a.baths) : null;
    const aSqft  = (a.sqft != null && a.sqft !== '') ? Number(a.sqft) : null;
    const badge  = statusBadge(a.display_status);
    // Prefer re-hosted Supabase storage cover over the MLS MediaServer URL in
    // photo_url (hotlink-protected). Cover is always listing-photos/<mls>/00.jpg.
    const aPhoto = aMls
      ? SUPABASE_URL + '/storage/v1/object/public/listing-photos/' + encodeURIComponent(aMls) + '/00.jpg'
      : (a.photo_url || '');
    const specBits = [];
    if (aBeds  != null) specBits.push(aBeds + ' bd');
    if (aBaths != null) specBits.push(aBaths + ' ba');
    if (aSqft  != null) specBits.push(intc(aSqft) + ' sf');
    const spec = specBits.length ? '<div class="al-card-spec">' + specBits.join(' \u00b7 ') + '</div>' : '';
    const media = aPhoto
      ? '<img class="al-card-img" src="' + esc(aPhoto) + '" alt="' + aAddr + '" loading="lazy" onerror="this.classList.add(\'al-card-img--ph\');this.removeAttribute(\'src\');">'
      : '<div class="al-card-img al-card-img--ph" role="img" aria-label="' + aAddr + '"></div>';
    return '<a class="al-card" href="/listing/' + aMls + '" data-mls="' + aMls + '" data-price="' + (a.price != null ? a.price : '') + '">' +
      '<div class="al-card-media">' + media + (badge ? '<div class="al-card-badge-wrap">' + badge + '</div>' : '') + '</div>' +
      '<div class="al-card-body">' +
      '<div class="al-card-price">' + aPrice + '</div>' +
      '<div class="al-card-bldg">' + esc(a.building_address || aSlug) + (aUnit ? ' \u00b7 #' + aUnit : '') + '</div>' +
      (a.city ? '<div class="al-card-hood">' + esc(a.city) + '</div>' : '') +
      spec +
      '</div></a>';
  }).join('');

  const grid = count > 0
    ? '<div class="al-grid" id="al-grid">' + cards + '</div>'
    : '<div class="al-empty"><p>No active listings right now \u2014 the market moves fast. Check back soon, or browse buildings to set up alerts.</p>' +
      '<a class="btn-primary" href="/buildings/">Browse buildings</a></div>';

  const title = 'Active Condo Listings for Sale \u00b7 ' + brand;
  const metaDesc = esc('Every active condo listing in ' + region + ' tracked to its building \u2014 ' + (count > 0 ? count + ' currently for sale. ' : '') + 'Live MLS data, building-matched, with full per-unit detail.');
  const canonical = 'https://www.' + domain + '/active-listings';

  const AL_CSS =
    '.al-wrap-head{padding:36px 0 8px}' +
    '.al-count{font-family:"Playfair Display",Georgia,serif;font-style:italic;color:#C2410C;font-size:15px}' +
    '.al-layout{display:grid;grid-template-columns:1fr;gap:24px;margin-top:8px}' +
    '#al-map{width:100%;height:0;border-radius:16px;overflow:hidden;transition:height .2s;background:rgba(34,38,47,0.036)}' +
    '#al-map.is-on{height:380px;margin-bottom:8px}' +
    '.al-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:22px}' +
    '.al-card{display:block;background:rgba(34,38,47,0.03);border:1px solid rgba(34,38,47,0.084);border-radius:16px;overflow:hidden;text-decoration:none;transition:border-color .15s,transform .15s}' +
    '.al-card:hover{border-color:rgba(34,38,47,0.28);transform:translateY(-2px)}' +
    '.al-card-img{width:100%;height:180px;object-fit:cover;display:block;background:rgba(34,38,47,0.048)}' +
    '.al-card-media{position:relative}' +
    '.al-card-badge-wrap{position:absolute;top:12px;left:12px}' +
    '.al-badge{display:inline-block;font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:5px 11px;border-radius:6px;backdrop-filter:blur(6px)}' +
    '.al-badge--pending{background:rgba(217,119,6,.92);color:#fff}' +
    '.al-badge--contingent{background:rgba(217,119,6,.92);color:#fff}' +
    '.al-card-img--ph{display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,rgba(34,38,47,0.06),rgba(34,38,47,0.02))}' +
    '.al-card-body{padding:15px 17px 17px}' +
    '.al-card-price{font-family:"Playfair Display",Georgia,serif;font-size:22px;color:#22262f;font-weight:700}' +
    '.al-card-bldg{font-size:13px;color:#22262f;margin-top:4px}' +
    '.al-card-hood{font-size:12px;color:#C2410C;margin-top:2px}' +
    '.al-card-spec{font-size:12px;color:#5d6575;margin-top:8px}' +
    '.al-empty{text-align:center;padding:60px 20px;color:#5d6575}' +
    '.al-empty .btn-primary{margin-top:18px}' +
    '.btn-primary{display:inline-block;background:#9fb4d8;color:#ffffff;font-weight:600;font-size:14px;padding:13px 26px;border-radius:999px;text-decoration:none}';

  // Map enhancement: only initializes if listings carry lat/lng (pending CRO5 RPC field).
  // Reads data-lat/data-lng off the server-rendered cards — no extra fetch.
  const mapScript =
    '<script>(function(){' +
    'var cards=[].slice.call(document.querySelectorAll(".al-card[data-lat][data-lng]"));' +
    'if(!cards.length)return;' +              // no coords yet → map stays hidden, grid stands alone
    'var box=document.getElementById("al-map");if(!box)return;' +
    'var css=document.createElement("link");css.rel="stylesheet";css.href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";document.head.appendChild(css);' +
    'var js=document.createElement("script");js.src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";' +
    'js.onload=function(){' +
    'box.classList.add("is-on");' +
    'var map=L.map(box,{scrollWheelZoom:false}).setView([37.78,-122.41],12);' +
    'L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=__CARTO_KEY__",{attribution:"\\u00a9 OpenStreetMap, \\u00a9 CARTO",maxZoom:19}).addTo(map);' +
    'var pts=[];' +
    'cards.forEach(function(c){var la=parseFloat(c.getAttribute("data-lat")),ln=parseFloat(c.getAttribute("data-lng"));if(isNaN(la)||isNaN(ln))return;' +
    'var pr=c.getAttribute("data-price"),href=c.getAttribute("href");' +
    'var m=L.circleMarker([la,ln],{radius:8,fillColor:"#9fb4d8",color:"#0a0d12",weight:2,fillOpacity:.9}).addTo(map);' +
    'm.on("click",function(){window.location.href=href;});' +
    'pts.push([la,ln]);});' +
    'if(pts.length)map.fitBounds(pts,{padding:[40,40],maxZoom:14});' +
    '};document.head.appendChild(js);' +
    '})();</script>';

  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
    '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + esc(title) + '</title>\n' +
    '<meta name="description" content="' + metaDesc + '">\n' +
    '<link rel="canonical" href="' + canonical + '">\n' +
    '<meta property="og:type" content="website">\n' +
    '<meta property="og:title" content="' + esc(title) + '">\n' +
    '<meta property="og:description" content="' + metaDesc + '">\n' +
    '<meta property="og:url" content="' + canonical + '">\n' +
    '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400;1,700&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600;9..40,700&display=swap" rel="stylesheet">\n' +
    '<style>' + CSS + '</style>\n<style>' + EXTRA_CSS + '</style>\n<style>' + AL_CSS + '</style>\n' +
    '</head>\n<body>\n' +
    '<header class="masthead"><div class="wrap"><div class="masthead-row">' +
    '<a href="/" class="wordmark">Condo <em>Market</em> \u00b7 ' + tag + '</a>' +
    '<nav class="nav-meta">' +
    '<a href="/buildings/">Buildings</a><a href="/intelligence/">Intelligence</a>' +
    '<a href="/active-listings">Active Listings</a><a href="/how-it-works/">How it works</a>' +
    '<a href="/news/">Local News</a>' +
    '<a href="#signin" data-cm-auth="login" class="signin-btn">Sign in</a>' +
    '</nav></div></div></header>\n\n' +
    '<div class="wrap"><div class="crumb">' +
    '<a href="/">Condo Market</a><span class="sep">/</span>Active Listings' +
    '</div></div>\n\n' +
    '<main><div class="wrap">' +
    '<div class="al-wrap-head">' +
    '<div class="section-kicker">For sale now</div>' +
    '<h1 style="font-family:\'Playfair Display\',Georgia,serif;font-size:40px;color:#22262f;margin:6px 0 0;">Active <em style="color:#C2410C;font-style:italic;">Listings</em></h1>' +
    '<p class="al-count">' + (count > 0 ? count + ' active in ' + region + ', tracked to their buildings.' : 'Live MLS, building-matched.') + '</p>' +
    '</div>' +
    '<div class="al-layout"><div id="al-map"></div>' + grid + '</div>' +
    '</div></main>\n\n' +
    leadToolsSection('', null, mk) +
    CM_FOOTER(p.footerData) +
    mapScript + '\n' +
    '</body>\n</html>';
}


function renderListing(d, footerData) {
  // Reads the listing_detail(p_mls) RPC payload. SF defaults; applyMarketSwaps()
  // recolors/renames for SV at serve time.
  const mlsBrand = 'Condo Market SF';
  const region   = 'San Francisco';
  const tag      = 'sf';
  const domain   = 'sanfranciscocondomarket.com';

  const mls       = esc(d.mls);
  const bSlug     = esc(d.building_slug || '');
  const bName     = esc(d.building_name || 'Building');
  const hood      = d.neighborhood ? esc(d.neighborhood) : '';
  const unitAddr  = esc(d.address || '');
  const unitLabel = d.unit ? esc(d.unit) : '';
  const city      = esc(d.city || region);
  const zip       = esc(d.zip || '');
  const priceNum  = (d.price != null) ? Number(d.price) : null;
  const beds      = (d.beds != null && d.beds !== '') ? Number(d.beds) : null;
  const baths     = (d.baths != null && d.baths !== '') ? Number(d.baths) : null;
  const sqft      = (d.sqft != null && d.sqft !== '') ? Number(d.sqft) : null;
  const yearBuilt = (d.year_built != null) ? d.year_built : null;
  const lat       = (d.lat != null) ? Number(d.lat) : null;
  const lng       = (d.lng != null) ? Number(d.lng) : null;
  const descriptor = d.descriptor ? esc(d.descriptor) : '';
  const bStats    = d.building_stats || {};
  const buildingUrl = '/building/' + bSlug;
  const ppsf      = (priceNum != null && sqft) ? Math.round(priceNum / sqft) : null;
  const priceDisp = (priceNum != null) ? money(priceNum) : 'Price on request';

  // Photos: photos[] is 1..N. Single photo → hero only; many → gallery grid.
  const photos = Array.isArray(d.photos) ? d.photos.map(function (p) { return p && p.url; }).filter(Boolean) : [];
  const heroSrc = photos.length ? photos[0] : '';
  const heroMedia = heroSrc
    ? '<img class="hero-img" src="' + esc(heroSrc) + '" alt="' + unitAddr + '" loading="eager" ' +
      'onerror="this.classList.add(\'hero-img--ph\');this.removeAttribute(\'src\');">'
    : '<div class="hero-img hero-img--ph" role="img" aria-label="' + unitAddr + '"></div>';

  let gallerySection = '';
  if (photos.length > 1) {
    const items = photos.map(function (u, i) {
      return '<div class="lg-item' + (i === 0 ? ' lg-item--lead' : '') + '">' +
        '<img src="' + esc(u) + '" alt="' + unitAddr + ' \u2014 photo ' + (i + 1) + '" loading="' + (i < 2 ? 'eager' : 'lazy') + '" ' +
        'onerror="this.parentNode.style.display=\'none\';"></div>';
    }).join('');
    gallerySection =
      '<section class="section" id="gallery"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">Photography</div>' +
      '<h2 class="section-title">' + photos.length + ' <em>photos</em></h2></div>' +
      '<div class="lg-grid">' + items + '</div>' +
      '</div></section>\n';
  }

  // Hero stat tiles (hide nulls).
  const hstats = [];
  if (beds  != null) hstats.push('<div><div class="hstat-label">Beds</div><div class="hstat-val">' + beds + '</div></div>');
  if (baths != null) hstats.push('<div><div class="hstat-label">Baths</div><div class="hstat-val">' + baths + '</div></div>');
  if (sqft  != null) hstats.push('<div><div class="hstat-label">Sq Ft</div><div class="hstat-val">' + intc(sqft) + '</div></div>');
  if (ppsf  != null) hstats.push('<div><div class="hstat-label">$/sf</div><div class="hstat-val"><span class="peri">' + money(ppsf) + '</span></div></div>');
  const heroStats = hstats.length ? '<div class="hero-stats">' + hstats.join('') + '</div>' : '';

  // Facts block.
  const facts = [];
  if (bSlug) facts.push(['Building', '<a href="' + buildingUrl + '" style="color:inherit;text-decoration:underline;">' + bName + '</a>']);
  if (hood)      facts.push(['Neighborhood', hood]);
  if (unitLabel) facts.push(['Unit', unitLabel]);
  facts.push(['Address', unitAddr]);
  if (city)      facts.push(['City', city + (zip ? ' ' + zip : '')]);
  if (priceNum != null) facts.push(['List price', money(priceNum)]);
  if (beds  != null) facts.push(['Bedrooms', String(beds)]);
  if (baths != null) facts.push(['Bathrooms', String(baths)]);
  if (sqft  != null) facts.push(['Interior', intc(sqft) + ' sq ft']);
  if (ppsf  != null) facts.push(['Price / sq ft', money(ppsf)]);
  if (yearBuilt != null) facts.push(['Year built', String(yearBuilt)]);
  facts.push(['Status', 'Active']);
  facts.push(['MLS #', mls]);
  const factsBlock =
    '<div class="dossier-card"><div class="facts">' +
    facts.map(function (f) { return '<div class="fact"><div class="fact-label">' + f[0] + '</div><div class="fact-val">' + f[1] + '</div></div>'; }).join('') +
    '</div></div>';

  // About this home — generated factual descriptor (always present; our own prose).
  const aboutSection = descriptor
    ? '<section class="section" id="about"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">About this home</div>' +
      '<h2 class="section-title">The <em>residence</em></h2></div>' +
      '<div class="prose"><p>' + descriptor + '</p></div>' +
      '</div></section>\n'
    : '';

  // Building intelligence panel — the differentiator. From building_stats.
  let intelSection = '';
  const bPsf  = (bStats.median_psf_12mo   != null) ? Number(bStats.median_psf_12mo)   : null;
  const bMed  = (bStats.median_price_12mo != null) ? Number(bStats.median_price_12mo) : null;
  const bSold = (bStats.sold_12mo         != null) ? Number(bStats.sold_12mo)         : null;
  if (bPsf != null || bMed != null || bSold != null) {
    const tiles = [];
    if (bSold != null) tiles.push('<div class="bi-tile"><div class="bi-val">' + intc(bSold) + '</div><div class="bi-lab">Sales, last 12 mo</div></div>');
    if (bPsf  != null) tiles.push('<div class="bi-tile"><div class="bi-val">' + money(bPsf) + '</div><div class="bi-lab">Median $/sq ft</div></div>');
    if (bMed  != null) tiles.push('<div class="bi-tile"><div class="bi-val">' + money(bMed) + '</div><div class="bi-lab">Median sale price</div></div>');
    intelSection =
      '<section class="section" id="intel"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">Building intelligence</div>' +
      '<h2 class="section-title">' + bName + ' <em>by the numbers</em></h2>' +
      '<p class="section-sub">Our proprietary read on the building behind this listing \u2014 ten years of sales, tenure, and trend.</p></div>' +
      '<div class="bi-grid">' + tiles.join('') + '</div>' +
      '<a class="bi-link" href="' + buildingUrl + '">See all sales &amp; trends at ' + bName + ' \u2192</a>' +
      '</div></section>\n';
  }

  // Map (single marker).
  let mapSection = '';
  if (lat != null && lng != null) {
    mapSection =
      '<section class="section" id="map"><div class="wrap">' +
      '<div id="cm-listing-map" data-lat="' + lat + '" data-lng="' + lng + '"></div>' +
      '</div></section>\n';
  }

  // Tools: Schedule Showing + Create Offer (hooks for the offer workflow).
  const toolsSection =
    '<section class="section" id="tools"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">Make a move</div>' +
    '<h2 class="section-title">Interested in <em>' + (unitLabel ? ('Unit ' + unitLabel) : 'this home') + '</em>?</h2>' +
    '<p class="section-sub">Schedule a showing, or start an offer. Every offer is personally reviewed by Tim on a short video call before drafting.</p></div>' +
    '<div class="cta-row">' +
    '<a class="btn-primary" href="#" data-cm-offer data-mls="' + mls + '" data-building="' + bSlug + '" data-unit="' + unitLabel + '" data-price="' + (priceNum != null ? priceNum : '') + '">Create an offer</a>' +
    '<a class="btn-ghost" href="#" data-cm-showing data-mls="' + mls + '" data-building="' + bSlug + '">Schedule a showing</a>' +
    '</div>' +
    '<p class="tools-fineprint">A valid offer requires lender pre-approval and proof of funds, uploaded securely during the offer flow.</p>' +
    '</div></section>';

  // MLS attribution (building-level; per-listing agent attribution arrives with API access).
  const attribution =
    '<section class="section" id="attribution"><div class="wrap">' +
    '<p class="mls-attribution">Listing data deemed reliable but not guaranteed. ' +
    'Active-listing information is displayed as a courtesy; the listing agent and brokerage of record represent the seller. ' +
    (bSlug ? bName + ' \u00b7 ' : '') + mls + '.</p>' +
    '</div></section>';

  // JSON-LD.
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'RealEstateListing',
    'name': (unitAddr || bName) + (unitLabel && unitAddr.indexOf('#') === -1 ? ' #' + unitLabel : ''),
    'url': 'https://www.' + domain + '/listing/' + mls,
    'description': d.descriptor || undefined,
    'address': { '@type': 'PostalAddress', 'streetAddress': unitAddr, 'addressLocality': city, 'postalCode': zip, 'addressRegion': 'CA', 'addressCountry': 'US' },
    'geo': (lat != null && lng != null) ? { '@type': 'GeoCoordinates', 'latitude': lat, 'longitude': lng } : undefined,
    'offers': (priceNum != null) ? { '@type': 'Offer', 'price': priceNum, 'priceCurrency': 'USD', 'availability': 'https://schema.org/InStock' } : undefined,
  };
  const jsonLdScript = '<script type="application/ld+json">' + JSON.stringify(jsonLd).replace(/</g, '\\u003c') + '</script>';

  const title = (unitAddr || bName) + (unitLabel && unitAddr.indexOf('#') === -1 ? ' #' + unitLabel : '') + ' \u00b7 For Sale \u00b7 ' + mlsBrand;
  const metaDesc = esc(
    (unitAddr || bName) + ' is for sale' +
    (priceNum != null ? ' at ' + money(priceNum) : '') +
    (beds != null ? ' \u2014 ' + beds + ' bed' : '') +
    (baths != null ? ', ' + baths + ' bath' : '') +
    (sqft != null ? ', ' + intc(sqft) + ' sq ft' : '') +
    (bSlug ? ' in ' + bName + (hood ? ', ' + hood : '') : (hood ? ' in ' + hood : '')) + ', ' + region + '.'
  );
  const canonical = 'https://www.' + domain + '/listing/' + mls;

  const LISTING_CSS =
    '.cta-row{display:flex;gap:14px;flex-wrap:wrap;margin-top:8px}' +
    '.btn-primary{display:inline-block;background:#9fb4d8;color:#ffffff;font-weight:600;font-size:14px;padding:14px 28px;border-radius:999px;text-decoration:none;transition:filter .15s}' +
    '.btn-primary:hover{filter:brightness(1.08)}' +
    '.btn-ghost{display:inline-block;border:1px solid rgba(34,38,47,0.28);color:#22262f;font-weight:600;font-size:14px;padding:14px 28px;border-radius:999px;text-decoration:none;transition:border-color .15s}' +
    '.btn-ghost:hover{border-color:#C2410C}' +
    '.tools-fineprint{font-size:12px;color:#5d6575;margin-top:16px}' +
    '.mls-attribution{font-size:11px;line-height:1.6;color:#5d6575}' +
    '.listing-price{font-family:"Playfair Display",Georgia,serif;font-size:34px;color:#22262f;margin:8px 0 0}' +
    '.lg-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}' +
    '.lg-item{border-radius:12px;overflow:hidden;background:rgba(34,38,47,0.036);aspect-ratio:4/3}' +
    '.lg-item--lead{grid-column:1 / -1;aspect-ratio:16/9}' +
    '.lg-item img{width:100%;height:100%;object-fit:cover;display:block}' +
    '@media(min-width:760px){.lg-grid{grid-template-columns:repeat(3,1fr)}.lg-item--lead{grid-column:1 / -1;aspect-ratio:21/9}}' +
    '.bi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px}' +
    '.bi-tile{background:rgba(34,38,47,0.036);border:1px solid rgba(34,38,47,0.098);border-radius:14px;padding:22px 20px;text-align:center}' +
    '.bi-val{font-family:"Playfair Display",Georgia,serif;font-size:30px;color:#22262f;font-weight:700}' +
    '.bi-lab{font-size:12px;color:#5d6575;margin-top:6px;letter-spacing:.04em}' +
    '.bi-link{display:inline-block;margin-top:20px;color:#C2410C;font-weight:600;font-size:14px;text-decoration:none}' +
    '.bi-link:hover{text-decoration:underline}' +
    '#cm-listing-map{width:100%;height:340px;border-radius:16px;overflow:hidden;background:rgba(34,38,47,0.036)}';

  const mapScript = (lat != null && lng != null)
    ? '<script>(function(){var box=document.getElementById("cm-listing-map");if(!box)return;' +
      'var la=parseFloat(box.getAttribute("data-lat")),ln=parseFloat(box.getAttribute("data-lng"));if(isNaN(la)||isNaN(ln))return;' +
      'var css=document.createElement("link");css.rel="stylesheet";css.href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";document.head.appendChild(css);' +
      'var js=document.createElement("script");js.src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";' +
      'js.onload=function(){var map=L.map(box,{scrollWheelZoom:false,zoomControl:true}).setView([la,ln],15);' +
      'L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=__CARTO_KEY__",{attribution:"\\u00a9 OpenStreetMap, \\u00a9 CARTO",maxZoom:19}).addTo(map);' +
      'L.circleMarker([la,ln],{radius:9,fillColor:"#9fb4d8",color:"#0a0d12",weight:2,fillOpacity:.95}).addTo(map);};document.head.appendChild(js);' +
      '})();</script>'
    : '';

  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + esc(title) + '</title>\n' +
    '<meta name="description" content="' + metaDesc + '">\n' +
    '<link rel="canonical" href="' + canonical + '">\n' +
    '<meta property="og:type" content="website">\n' +
    '<meta property="og:title" content="' + esc(title) + '">\n' +
    '<meta property="og:description" content="' + metaDesc + '">\n' +
    '<meta property="og:url" content="' + canonical + '">\n' +
    (heroSrc ? '<meta property="og:image" content="' + esc(heroSrc) + '">\n' : '') +
    '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400;1,700&family=DM+Sans:opsz,wght@9..40,400;9..40,500;9..40,600;9..40,700&display=swap" rel="stylesheet">\n' +
    jsonLdScript + '\n' +
    '<style>' + CSS + '</style>\n' +
    '<style>' + EXTRA_CSS + '</style>\n' +
    '<style>' + LISTING_CSS + '</style>\n' +
    '</head>\n<body>\n' +
    '<header class="masthead"><div class="wrap"><div class="masthead-row">' +
    '<a href="/" class="wordmark">Condo <em>Market</em> \u00b7 ' + tag + '</a>' +
    '<nav class="nav-meta">' +
    '<a href="/buildings/">Buildings</a><a href="/intelligence/">Intelligence</a>' +
    '<a href="/active-listings">Active Listings</a><a href="/how-it-works/">How it works</a>' +
    '<a href="/news/">Local News</a>' +
    '<a href="#signin" data-cm-auth="login" class="signin-btn">Sign in</a>' +
    '</nav></div></div></header>\n\n' +
    '<div class="wrap"><div class="crumb">' +
    '<a href="/">Condo Market</a><span class="sep">/</span>' +
    '<a href="/active-listings">Active Listings</a><span class="sep">/</span>' +
    (bSlug ? '<a href="' + buildingUrl + '">' + bName + '</a><span class="sep">/</span>' : '') + (unitLabel || mls) +
    '</div></div>\n\n' +
    '<main>\n' +
    '<section class="hero"><div class="wrap"><div class="hero-head"><div>' +
    (hood ? '<div class="hero-kicker">' + hood + ' \u00b7 For Sale</div>' : '<div class="hero-kicker">For Sale</div>') +
    '<h1>' + (unitAddr || bName) + '<em>.</em></h1>' +
    '<div class="listing-price">' + priceDisp + '</div>' +
    heroStats +
    '</div><div class="hero-img-wrap">' +
    (hood ? '<span class="hero-badge">' + hood + '</span>' : '') +
    heroMedia +
    '</div></div></div></section>\n' +
    gallerySection +
    aboutSection +
    '<section class="section"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">The unit</div>' +
    '<h2 class="section-title">Details <em>&amp; facts</em></h2></div>' +
    factsBlock +
    '</div></section>\n' +
    intelSection +
    mapSection +
    toolsSection +
    attribution +
    '</main>\n\n' +
    CM_FOOTER(footerData) +
    '<script src="/assets/cm-supabase.js" defer></script>\n' +
    '<script src="/assets/cm-actions.js" defer></script>\n' +
    mapScript + '\n' +
    '</body>\n</html>';
}

// ── Lead-capture tools section: HOA cheat-sheet, video market review, and a
// funnel-aware "talk to Tim" capture + Google Calendar scheduler. Rendered on
// building pages and active-listing pages. Submits to capture_lead / hoa-doc-request.
function leadToolsSection(slug, buildingName, mk) {
  var hasBuilding = !!(slug && String(slug).length);
  var nm = esc(buildingName || (mk && mk.region ? mk.region : 'this market'));
  var s  = esc(slug || '');
  var market = (mk && mk.tag === 'sv') ? 'sv' : 'sf';
  var calUrl = 'https://calendar.google.com/calendar/appointments/schedules/AcZssZ3Ro-mJuYsbPWaLPZXUTo6gEa9qxdTVMpdX1E88E529PAUTuDC2CXdwNgjQrDsOJGo8IZRD8og5?gv=true';
  var heading = hasBuilding ? ('Get the inside view on <em>' + nm + '</em>') : ('Get the inside view on the <em>' + nm + '</em> market');
  var videoCopy = hasBuilding
    ? ('A short video walkthrough of recent sales in ' + nm + ' and the buildings around it \u2014 what\u2019s moving, and what it means for value.')
    : ('A short video walkthrough of what\u2019s selling across ' + nm + ' right now \u2014 the buildings to watch and what it means for value.');
  return ''
  + '<section class="section" id="resources"><div class="wrap">'
  + '<div class="section-head"><div class="section-kicker">Go deeper</div>'
  + '<h2 class="section-title">' + heading + '</h2>'
  + '<p class="section-sub">' + (hasBuilding ? 'Three ways' : 'A couple of ways') + ' to learn more \u2014 no account required. Tell us where to send it and it\u2019s on its way.</p></div>'
  + '<div class="lt-grid' + (hasBuilding ? '' : ' lt-grid--2') + '">'
  // Tool 1: Video market review
  + '<div class="lt-card" data-lt-tool="video_review">'
  + '<div class="lt-ic">\u25B6</div>'
  + '<h3>Watch the market review</h3>'
  + '<p>' + videoCopy + '</p>'
  + '<form class="lt-form" data-lt-form="video_review"><input type="email" required placeholder="you@email.com" aria-label="Your email"><button type="submit">Send me the video \u2192</button></form>'
  + '<div class="lt-done" hidden>\u2713 On its way \u2014 check your inbox shortly.</div>'
  + '</div>'
  // Tool 2: HOA / CC&R cheat sheet (building pages only \u2014 needs a specific building)
  + (hasBuilding ? (
      '<div class="lt-card" data-lt-tool="hoa_docs">'
    + '<div class="lt-ic">\u25A4</div>'
    + '<h3>HOA &amp; CC&amp;R cheat sheet</h3>'
    + '<p>A plain-English summary of ' + nm + '\u2019s rules, fees, rental policy, and the fine print that actually matters \u2014 delivered within 24 hours.</p>'
    + '<form class="lt-form" data-lt-form="hoa_docs"><input type="email" required placeholder="you@email.com" aria-label="Your email"><button type="submit">Email me the summary \u2192</button></form>'
    + '<div class="lt-done" hidden>\u2713 Got it \u2014 your summary arrives within 24 hours.</div>'
    + '</div>'
    ) : '')
  // Tool 3: Talk to Tim (funnel-aware: high intent)
  + '<div class="lt-card lt-card--cal" data-lt-tool="tour_request">'
  + '<div class="lt-ic">\u25C9</div>'
  + '<h3>Talk it through with Tim</h3>'
  + '<p>Ready to go deeper? Grab a time directly \u2014 or leave your email and Tim will reach out.</p>'
  + '<button type="button" class="lt-cal-open" data-cal-open>Book a time \u2192</button>'
  + '<form class="lt-form lt-form--inline" data-lt-form="tour_request"><input type="email" required placeholder="\u2026or leave your email" aria-label="Your email"><button type="submit">Send</button></form>'
  + '<div class="lt-done" hidden>\u2713 Thanks \u2014 Tim will be in touch.</div>'
  + '</div>'
  + '</div>'
  // Calendar drawer (hidden until opened)
  + '<div class="lt-cal-wrap" id="lt-cal-wrap" hidden><iframe src="' + calUrl + '" style="border:0" width="100%" height="600" frameborder="0" title="Schedule with Tim"></iframe></div>'
  + '</div>'
  + '<style>'
  + '.lt-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:8px}'
  + '.lt-grid--2{grid-template-columns:repeat(2,1fr);max-width:720px}'
  + '.lt-card{background:#ffffff;border:1px solid rgba(34,38,47,0.112);border-radius:16px;padding:26px 24px;display:flex;flex-direction:column}'
  + '.lt-ic{width:42px;height:42px;border-radius:11px;background:rgba(34,38,47,0.084);color:#C2410C;display:flex;align-items:center;justify-content:center;font-size:18px;margin-bottom:16px}'
  + '.lt-card h3{font-family:inherit;font-size:18px;margin:0 0 8px;color:#22262f}'
  + '.lt-card p{font-size:14px;line-height:1.55;color:#5d6575;margin:0 0 18px;flex:1}'
  + '.lt-form{display:flex;flex-direction:column;gap:8px}'
  + '.lt-form--inline{margin-top:10px}'
  + '.lt-form input{background:rgba(34,38,47,0.077);border:1px solid rgba(34,38,47,0.154);border-radius:9px;padding:11px 13px;color:#22262f;font-family:inherit;font-size:14px}'
  + '.lt-form input:focus{outline:none;border-color:#C2410C}'
  + '.lt-form button,.lt-cal-open{background:#9fb4d8;color:#ffffff;border:none;border-radius:9px;padding:11px 16px;font-family:inherit;font-size:14px;font-weight:600;cursor:pointer;transition:filter .15s}'
  + '.lt-form button:hover,.lt-cal-open:hover{filter:brightness(1.06)}'
  + '.lt-cal-open{width:100%;margin-bottom:4px}'
  + '.lt-done{font-size:13px;color:#C2410C;font-weight:600;padding-top:6px}'
  + '.lt-cal-wrap{margin-top:22px;background:#fff;border-radius:14px;overflow:hidden}'
  + '@media(max-width:760px){.lt-grid{grid-template-columns:1fr}}'
  + '</style>'
  + '<script>(function(){'
  + 'var SB="' + SUPABASE_URL + '",AK="' + SUPABASE_ANON_KEY + '",SLUG="' + s + '",NM="' + nm.replace(/"/g,'\\"') + '",MK="' + market + '";'
  + 'function track(t,m){try{if(window.cmTrack)window.cmTrack(t,m);}catch(e){}}'
  + 'var capIntent={video_review:"video_review",tour_request:"tour_request"};'
  + 'document.querySelectorAll("[data-lt-form]").forEach(function(f){'
  + 'f.addEventListener("submit",function(e){e.preventDefault();'
  + 'var tool=f.getAttribute("data-lt-form");var email=(f.querySelector("input")||{}).value;'
  + 'if(!email)return;var btn=f.querySelector("button");if(btn){btn.disabled=true;btn.textContent="Sending\u2026";}'
  + 'var done=function(){var d=f.parentNode.querySelector(".lt-done");if(d){f.style.display="none";d.hidden=false;}track("cta_click",{tool:tool,action:"lead_captured",building:SLUG});};'
  + 'var fail=function(){if(btn){btn.disabled=false;btn.textContent="Try again";}};'
  + 'if(tool==="hoa_docs"){'
  + 'fetch(SB+"/functions/v1/hoa-doc-request",{method:"POST",headers:{"Content-Type":"application/json","apikey":AK,"Authorization":"Bearer "+AK},body:JSON.stringify({email:email,building_slug:SLUG,building_name:NM,market:MK})}).then(function(r){return r.json();}).then(function(j){if(j&&j.ok)done();else fail();}).catch(fail);'
  + '}else{'
  + 'fetch(SB+"/rest/v1/rpc/capture_lead",{method:"POST",headers:{"Content-Type":"application/json","apikey":AK,"Authorization":"Bearer "+AK},body:JSON.stringify({p_email:email,p_building_slug:SLUG,p_intent:capIntent[tool]||"interest",p_source:tool+"_form",p_message:tool+" request for "+NM})}).then(function(r){if(r.ok)done();else fail();}).catch(fail);'
  + '}});});'
  + 'var co=document.querySelector("[data-cal-open]");if(co){co.addEventListener("click",function(){var w=document.getElementById("lt-cal-wrap");if(w){w.hidden=false;w.scrollIntoView({behavior:"smooth",block:"center"});track("cta_click",{tool:"calendar",action:"opened",building:SLUG});}});}'
  + '})();</script>'
  + '</section>';
}


/* ============================================================================
   SEO AUDIT 15 OCT 2026: recorded sales on building pages (S22), unit pages
   (S23), expired-listing redirects (S24). Facts only: recorded sales with their
   dates and samples. Never estimated_value, owner names, corporate flags, Make
   Me Move prices, or any statement of what a specific home is worth.
   ========================================================================== */
function fmtDay(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? MONTHS[parseInt(m[2], 10) - 1] + ' ' + parseInt(m[3], 10) + ', ' + m[1] : '';
}
function fmtMonth(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})/);
  return m ? MONTHS[parseInt(m[2], 10) - 1] + ' ' + m[1] : '';
}
function mkConf(tag) { return MARKETS[tag] || {}; }
function unitHref(slug, key) { return '/building/' + slug + '/unit/' + encodeURIComponent(key); }

/* "Lumina at 201 Folsom St has 673 recorded sales since 2015. In the 12 months to Oct 15, 2026,
   42 sold at a median of $1,329 per square foot." One sentence a reader or an engine can quote,
   with its sample and window. */
function buildingSalesSentence(p) {
  const st = p.stats || {};
  const name = p.name || '';
  const street = p.street && String(p.street).replace(/[^a-z0-9]/gi, '').toLowerCase() !== String(name).replace(/[^a-z0-9]/gi, '').toLowerCase() ? p.street : '';
  const n = Number(p.recorded_sales_n || 0);
  const since = p.recorded_sales_since ? String(p.recorded_sales_since).slice(0, 4) : '';
  const asOf = fmtDay(st.as_of);
  const sold = Number(st.sold_12mo || 0);
  const parts = [];
  if (n > 0) parts.push(name + (street ? ' at ' + street : '') + ' has ' + intc(n) + ' recorded sale' + (n === 1 ? '' : 's') + (since ? ' since ' + since : '') + '.');
  if (asOf) {
    if (st.median_psf_12mo != null && sold >= 5) parts.push('In the 12 months to ' + asOf + ', ' + intc(sold) + ' sold at a median of ' + money(st.median_psf_12mo) + ' per square foot.');
    else if (sold > 0) parts.push('In the 12 months to ' + asOf + ', ' + intc(sold) + ' sold, too few for a median.');
    else if (n > 0) parts.push('None sold in the 12 months to ' + asOf + '.');
  }
  if (st.dom_median_12mo != null && Number(st.dom_n_12mo) >= 5) parts.push('Median time on market: ' + intc(st.dom_median_12mo) + ' days (' + intc(st.dom_n_12mo) + ' MLS sales, same 12 months).');
  return parts.join(' ');
}

function salesTableHtml(rows, opts) {
  opts = opts || {};
  const head = '<tr><th>Date</th>' + (opts.unitCol ? '<th>Unit</th>' : '') + '<th class="num">Price</th><th class="num">Sq ft</th><th class="num">$/sq ft</th></tr>';
  const body = rows.map(function (r) {
    // A building with several street addresses names the street: its "4F"s are different homes.
    const lab = String(r.u || '').replace(/^(#|unit\s*|apt\.?\s*)/i, '').toUpperCase();
    const unitTxt = lab ? (r.st ? r.st + ' #' + lab : lab) : '—';
    const unitCell = opts.unitCol
      ? '<td>' + (r.k && opts.slug ? '<a href="' + unitHref(opts.slug, r.k) + '">' + esc(unitTxt) + '</a>' : esc(unitTxt)) + '</td>' : '';
    return '<tr><td>' + esc(fmtDay(r.d)) + '</td>' + unitCell +
      '<td class="num">' + (money(r.p) || '—') + (r.bmr ? ' <span class="bmr" title="Below-market-rate sale: listed, left out of every figure">BMR</span>' : '') + '</td>' +
      '<td class="num">' + (r.s ? intc(r.s) : '—') + '</td>' +
      '<td class="num">' + (r.psf != null ? money(r.psf) : '—') + '</td></tr>';
  }).join('');
  return '<div class="rs-scroll"><table class="rs-table"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
}

const RS_CSS = '<style>' +
  '.rs-section .rs-lede{font-size:17px;line-height:1.6;max-width:780px;margin:0 0 18px;color:#22262f}' +
  '.rs-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}' +
  '.rs-table{width:100%;border-collapse:collapse;font-size:15px;min-width:420px}' +
  '.rs-table th{text-align:left;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#5d6575;font-weight:700;padding:0 10px 10px;border-bottom:1px solid rgba(194,65,12,.18)}' +
  '.rs-table td{padding:10px;border-bottom:1px solid rgba(34,38,47,.09);font-variant-numeric:tabular-nums}' +
  '.rs-table .num{text-align:right}.rs-table a{color:#22262f;font-weight:600;text-decoration:none;border-bottom:1px solid rgba(194,65,12,.3)}.rs-table a:hover{color:#C2410C}' +
  '.rs-note{font-size:13px;color:#5d6575;margin-top:12px;max-width:780px}' +
  '.bmr{display:inline-block;font-size:10px;font-weight:700;letter-spacing:.06em;color:#9A3412;background:rgba(194,65,12,.1);border-radius:4px;padding:1px 5px;margin-left:4px}' +
  '.ux-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px 14px;margin-top:14px}' +
  '.ux-grid a{display:block;font-size:14px;color:#22262f;text-decoration:none;padding:6px 0;border-bottom:1px solid rgba(34,38,47,.08)}' +
  '.ux-grid a span{display:block;font-size:12px;color:#5d6575}.ux-grid a:hover{color:#C2410C}' +
  '.ux-more summary{cursor:pointer;color:#C2410C;font-weight:600;margin-top:12px}' +
  '.bc{font-size:13px;color:#5d6575;padding:14px 0 0}.bc a{color:#5d6575;text-decoration:none}.bc a:hover{color:#C2410C}.bc .sep{margin:0 8px;opacity:.6}' +
  '.more-links{display:flex;flex-wrap:wrap;gap:10px 22px;margin:22px 0 0;font-size:14px}.more-links a{color:#C2410C;font-weight:600;text-decoration:none;border-bottom:1px solid rgba(194,65,12,.25)}' +
  '</style>';

function recordedSalesSection(p) {
  const rows = Array.isArray(p.recorded_sales) ? p.recorded_sales : [];
  const n = Number(p.recorded_sales_n || 0);
  if (!rows.length) return '';
  const unitsOn = !!mkConf((p.market || {}).tag || 'sf').unitPages;
  const sentence = buildingSalesSentence(p);
  return '<section class="section rs-section" id="sales"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">Recorded sales</div>' +
    '<h2 class="section-title">Every recorded sale at <em>' + esc(p.name) + '</em></h2></div>' +
    '<p class="rs-lede">' + esc(sentence) + '</p>' +
    salesTableHtml(rows, { unitCol: true, slug: unitsOn ? p.slug : null }) +
    '<p class="rs-note">The ' + intc(rows.length) + ' most recent of ' + intc(n) + ' recorded sales, from county records and the MLS, one row per sale. ' +
    'Transfers under $100,000 are left out. BMR marks a below-market-rate sale: it is listed here and left out of every figure on this site.</p>' +
    '</div></section>\n';
}

/* FLOOR PLANS & UNIT MIX (27 Nov 2026, SEO; Tim: "Complete 1-4"). "<building> floor plans" is one of this site's biggest
   searches ("crescent nob hill floor plans", 228 impressions in 90 days). No floor-plan drawings are on file, so the
   section says what the record shows: each unit's recorded beds, baths and size, grouped by bedroom count and, in a
   tower, by stack. The $/sq ft is a five-year median of market-rate sales with its count, shown only with 3+ sales;
   nothing here is a value for any one unit. building_floorplans() returns null under 5 sized units. */
function floorPlansSection(p) {
  const f = p.floorplans;
  if (!f || !Array.isArray(f.by_beds) || !f.by_beds.length) return '';
  const bedName = (b) => b === 0 ? 'Studio' : b + '-bedroom';
  const baths = (x) => x == null ? '' : String(Number(x)).replace(/\.0+$/, '') + ' ba';
  const range = (a, b) => a === b ? intc(a) : intc(a) + '–' + intc(b);
  const rows = f.by_beds.map(function (r) {
    return '<tr><td>' + esc(bedName(r.beds)) + '</td><td class="num">' + intc(r.n) + '</td><td class="num">' + range(r.sf_min, r.sf_max) + ' sq ft</td>' +
      '<td class="num">' + intc(r.sf_med) + '</td><td>' + esc(baths(r.baths)) + '</td>' +
      '<td class="num">' + (r.psf5 != null ? money(r.psf5) + ' <span style="color:#5d6575;font-size:12px">(' + intc(r.n5) + ' sales)</span>' : '—') + '</td></tr>';
  }).join('');
  const stacks = Array.isArray(f.stacks) && f.stacks.length ? f.stacks : null;
  const stackRows = stacks ? stacks.map(function (s) {
    return '<tr><td>' + esc(s.stack) + '</td><td>' + esc(bedName(s.beds)) + (s.baths != null ? ', ' + esc(baths(s.baths)) : '') + '</td><td class="num">' + intc(s.sf) + ' sq ft</td>' +
      '<td class="num">' + (s.fl_lo === s.fl_hi ? 'Floor ' + s.fl_lo : 'Floors ' + s.fl_lo + '–' + s.fl_hi) + '</td><td class="num">' + intc(s.n) + '</td></tr>';
  }).join('') : '';
  const mix = f.by_beds.map(function (r) { return intc(r.n) + ' ' + bedName(r.beds).toLowerCase(); }).join(', ');
  return '<section class="section rs-section" id="floor-plans"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">Floor plans</div>' +
    '<h2 class="section-title">' + esc(p.slug === 'the-crescent' ? BUILDING_FACTS['the-crescent'].aka : p.name) + ' floor plans <em>&amp; unit mix</em></h2></div>' +
    '<p class="rs-lede">' + intc(f.units) + ' units at ' + esc(p.name) + ' have a recorded size: ' + esc(mix) + '.' +
    (stacks ? ' Units sharing the last two digits of their number stack one above another and usually share a layout.' : '') + '</p>' +
    '<div class="rs-scroll"><table class="rs-table"><thead><tr><th>Layout</th><th class="num">Units</th><th class="num">Size range</th><th class="num">Median sq ft</th><th>Typical baths</th><th class="num">$/sq ft, 5 yr</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    (stacks ? '<h3 style="margin:28px 0 10px;font-size:18px">By stack</h3><div class="rs-scroll"><table class="rs-table"><thead><tr><th>Stack</th><th>Layout</th><th class="num">Typical size</th><th class="num">On record</th><th class="num">Units</th></tr></thead><tbody>' + stackRows + '</tbody></table></div>' : '') +
    '<p class="rs-note">From recorded sales: each unit’s most recent recorded beds, baths and square feet. The $/sq ft is the median of market-rate sales in the last five years, shown with three or more. No floor-plan drawings are on file; nothing here is an estimate of any unit’s value.</p>' +
    '</div></section>\n';
}

function unitsIndexSection(p) {
  const conf = mkConf((p.market || {}).tag || 'sf');
  const list = Array.isArray(p.units_index) ? p.units_index : [];
  if (!conf.unitPages || !list.length) return '';
  const link = function (u) {
    const label = u[2] || String(u[0]).toUpperCase();
    return '<a href="' + unitHref(p.slug, u[0]) + '">' + (/^\d/.test(label) && label.indexOf('#') === -1 ? 'Unit ' : '') + esc(label) + '<span>Last sale ' + esc(fmtMonth(u[1])) + '</span></a>';
  };
  const first = list.slice(0, 48).map(link).join('');
  const rest = list.length > 48 ? '<details class="ux-more"><summary>All ' + intc(list.length) + ' units with a recorded sale since 2016</summary><div class="ux-grid">' + list.slice(48).map(link).join('') + '</div></details>' : '';
  return '<section class="section" id="units"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">Unit by unit</div>' +
    '<h2 class="section-title">Sale history <em>by unit</em></h2>' +
    '<p class="section-sub">' + intc(list.length) + ' units at ' + esc(p.name) + ' have a recorded sale since 2016. Each page lists that unit’s recorded sales and the units directly above and below it.</p></div>' +
    '<div class="ux-grid">' + first + '</div>' + rest +
    '</div></section>\n';
}

/* ---------------------------------------------------------------- unit page */
async function handleUnitRoute(request, env, hostMk, url, unitM) {
  if (!hostMk.unitPages) return wrapStaticWithSwaps(request, env, hostMk);
  const rawSlug = decodeURIComponent(unitM[1]).trim();
  const rawUnit = decodeURIComponent(unitM[2]).trim();
  let u = null, failed = false;
  try {
    const r = await fetchT(SUPABASE_URL + '/rest/v1/rpc/unit_page_payload', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_slug: rawSlug.toLowerCase(), p_unit: rawUnit }),
    }, 3000);
    if (r.ok) u = await r.json(); else failed = r.status >= 500;
  } catch (e) { failed = true; }
  if (failed) {
    return new Response('<!doctype html><meta charset="utf-8"><title>Temporarily unavailable</title><p>This page is temporarily unavailable. Please try again in a moment.</p>',
      { status: 503, headers: { 'content-type': 'text/html;charset=utf-8', 'retry-after': '30', 'cache-control': 'no-store' } });
  }
  if (!u) return wrapStaticWithSwaps(request, env, hostMk);
  const hostKnown = Object.prototype.hasOwnProperty.call(MARKET_BY_HOST, url.hostname.toLowerCase());
  const dom = u.domain || (u.market && u.market.domain) || hostMk.domain;
  const origin = hostKnown ? 'https://www.' + dom : 'https://' + url.host;
  // No such unit in the record: the building page is the closest true page.
  if (u.ok !== true) {
    return new Response(null, { status: 301, headers: { 'Location': origin + '/building/' + u.slug, 'Cache-Control': 'public, max-age=3600' } });
  }
  const canonPath = '/building/' + u.slug + '/unit/' + u.unit_key;
  if (url.pathname !== canonPath || (hostKnown && dom !== hostMk.domain)) {
    return new Response(null, { status: 301, headers: { 'Location': origin + canonPath + url.search, 'Cache-Control': 'public, max-age=3600' } });
  }
  const footerData = await fetchFooterData(hostMk);
  const html = applyMarketSwaps(renderUnitPage(u, footerData), hostMk);
  const headers = { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=300, s-maxage=3600' };
  if (u.tier_a !== true) headers['x-robots-tag'] = 'noindex, follow';
  return new Response(html, { status: 200, headers: headers });
}

function renderUnitPage(u, footerData) {
  const B = u.building || {};
  const M = u.market || {};
  const base = 'https://www.' + (M.domain || 'sanfranciscocondomarket.com');
  const city = M.city || 'San Francisco';
  const label = u.unit_label || String(u.unit_key || '').toUpperCase();
  const street = u.street || B.street || '';
  const addr = (street ? street + ' #' : 'Unit ') + label;
  const sales = Array.isArray(u.sales) ? u.sales : [];
  const facts = u.facts || {};
  const last = sales[0] || null;
  const canonical = u.canonical_url || (base + '/building/' + u.slug + '/unit/' + u.unit_key);
  const bUrl = '/building/' + u.slug;
  const hoodUrl = (B.neighborhood && B.hood_slug && mkConf(M.tag || 'sf').hubPages) ? '/neighborhood/' + B.hood_slug : '';

  /* Address first, no building name (10 Dec 2026): "<Building> condo sale history" made 343 unit pages compete with
     their own building page for "<Building> condos for sale", for 0 clicks. Address searches still match. */
  let title = addr + ', ' + city + ' · Unit sale history';
  if (title.length > 70) title = addr + ', ' + city;
  const forSaleWord = (B.layout_kind === 'townhomes' ? 'townhomes' : 'condos') + ' for sale';
  const spec = [facts.beds != null ? facts.beds + ' bd' : '', facts.baths != null ? Number(facts.baths) + ' ba' : '', facts.sqft ? intc(facts.sqft) + ' sq ft' : ''].filter(Boolean).join(', ');
  const bedBath = [facts.beds != null ? facts.beds + ' bd' : '', facts.baths != null ? Number(facts.baths) + ' ba' : ''].filter(Boolean).join(', ');
  const desc = 'Unit ' + label + ' at ' + (B.name || street) + (B.name && street && B.name !== street ? ', ' + street : '') + ', ' + city + ': ' +
    intc(sales.length) + ' recorded sale' + (sales.length === 1 ? '' : 's') +
    (last ? ', most recently ' + money(last.p) + ' on ' + fmtDay(last.d) + (last.s ? ' (' + intc(last.s) + ' sq ft)' : '') : '') + '.' +
    (bedBath ? ' ' + bedBath + '.' : '') + ' Recorded sales only.';

  const fact = function (k, v) { return v == null || v === '' ? '' : '<div class="stat"><div class="stat-label">' + k + '</div><div class="stat-val" style="font-size:26px">' + v + '</div></div>'; };
  const factGrid = '<div class="grid">' +
    fact('Size', facts.sqft ? intc(facts.sqft) + ' <span style="font-size:15px">sq ft</span>' : null) +
    fact('Beds / baths', (facts.beds != null || facts.baths != null) ? (facts.beds != null ? facts.beds : '—') + ' / ' + (facts.baths != null ? Number(facts.baths) : '—') : null) +
    fact('Floor', u.floor != null ? String(u.floor) : null) +
    fact('Recorded sales', intc(sales.length)) +
    fact('Last recorded sale', last ? esc(fmtMonth(last.d)) : null) +
    fact('Stack', u.stack ? esc(u.stack) : null) +
    '</div>';

  const bm = u.building_median || {};
  const bmLine = (bm.psf != null && Number(bm.n) >= 5)
    ? esc(B.name) + '’s median over the 12 months to ' + esc(fmtDay(bm.as_of)) + ': ' + money(bm.psf) + ' per square foot across ' + intc(bm.n) + ' recorded sales in the building.'
    : esc(B.name) + ' recorded ' + intc(bm.n || 0) + ' sale' + (Number(bm.n) === 1 ? '' : 's') + ' in the 12 months to ' + esc(fmtDay(bm.as_of)) + (Number(bm.n) > 0 ? ', too few for a median' : '') + '.';

  const salesBlock = '<section><h2>Recorded sales of unit ' + esc(label) + '</h2>' +
    salesTableHtml(sales.map(function (s) { return { d: s.d, p: s.p, s: s.s, psf: s.psf, bmr: s.bmr }; }), {}) +
    '<p class="rs-note">From county records and the MLS, one row per sale. BMR marks a below-market-rate sale, left out of every figure on this site.</p></section>';

  const adj = Array.isArray(u.adjacent) ? u.adjacent : [];
  const adjBlock = adj.length ? '<section><h2>Same stack, one floor up and one floor down</h2>' +
    '<p class="rs-note" style="margin-top:0">Units in the same stack on the floors directly above and below unit ' + esc(label) + '. Recorded sales only.</p>' +
    adj.map(function (a) {
      const ttl = 'Unit ' + esc(a.label) + ' · ' + (a.rel === 'above' ? 'one floor up' : 'one floor down');
      return '<h3 style="font-size:17px;margin:18px 0 8px">' + (a.tier_a ? '<a href="' + unitHref(u.slug, a.unit_key) + '" style="color:#22262f">' + ttl + ' →</a>' : ttl) + '</h3>' +
        salesTableHtml((a.sales || []).slice(0, 5), {});
    }).join('') + '</section>' : '';

  const L = u.listing;
  const listingBlock = L && L.mls ? '<div class="thinnote" style="border-color:#C2410C"><strong>For sale now.</strong> Unit ' + esc(label) + ' is listed' +
    (L.price ? ' at ' + money(L.price) : '') + '. <a href="/listing/' + esc(L.mls) + '" style="color:#C2410C;font-weight:600">See the listing →</a></div>' : '';

  const multiNote = '';
  const cta = '<section><h2>Own this unit, or want to buy it?</h2>' +
    '<p class="links" style="padding-top:4px">' +
    '<a href="/owner-signup/?address=' + encodeURIComponent(addr + ', ' + city) + '" data-cta="unit:owner">Own this unit? Name your price privately →</a>' +
    '<a href="' + bUrl + '#offer" data-cta="unit:offer">Make an offer on unit ' + esc(label) + ' →</a>' +
    '<a href="/owner-signup/?address=' + encodeURIComponent(addr + ', ' + city) + '" data-cta="unit:comp_report">Ask Tim what it is worth →</a></p>' +
    '<p class="rs-note">Any unit here is open to an offer, listed or not. Tim McMullen, a licensed California real estate broker (DRE #02016832), presents it to the owner of record.</p></section>';

  const crumb = '<nav class="kick" aria-label="Breadcrumb"><a href="' + base + '/" style="color:inherit;text-decoration:none">' + esc(M.brand || 'Condo Market SF') + '</a> › ' +
    (hoodUrl ? '<a href="' + hoodUrl + '" style="color:inherit;text-decoration:none">' + esc(B.neighborhood) + '</a> › ' : '') +
    '<a href="' + bUrl + '" style="color:inherit;text-decoration:none">' + esc(B.name) + '</a> › Unit ' + esc(label) + '</nav>';

  const body =
    '<div class="hero"><div class="wrap">' + crumb +
    '<h1>' + esc(addr) + '</h1>' +
    '<p class="lede">Unit ' + esc(label) + ' at <a href="' + bUrl + '" style="color:#C2410C;text-decoration:none;font-weight:600">' + esc(B.name) + '</a>' +
    (B.neighborhood ? ', ' + esc(B.neighborhood) : '') + ', ' + esc(city) + (spec ? '. ' + esc(spec) : '') + '. ' +
    'Every recorded sale of this unit, and of the units directly above and below it.</p></div></div>' +
    '<div class="wrap">' + listingBlock + factGrid + multiNote + salesBlock +
    '<section><h2>The building</h2><p style="max-width:760px">' + bmLine + ' ' +
    (B.unit_count ? esc(B.name) + ' has ' + intc(B.unit_count) + ' units' + (B.year_built ? ' and was built in ' + B.year_built : '') + '. ' : '') + '</p>' +
    '<p class="links"><a href="' + bUrl + '">' + esc(B.name) + ' ' + forSaleWord + ' →</a>' +
    (hoodUrl ? '<a href="' + hoodUrl + '">' + esc(B.neighborhood) + ' condos →</a>' : '') + '</p></section>' +
    adjBlock + cta +
    '<p class="method">Recorded sales only, from county records and the MLS. For a Comp Report on this unit, ask Tim McMullen. ' +
    'Figures exclude below-market-rate sales; a building median is shown only from five or more sales.</p>' +
    '<div style="height:40px"></div></div>';

  const jsonld = { '@context': 'https://schema.org', '@graph': [
    { '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: M.brand || 'Condo Market SF', item: base + '/' }]
      .concat(hoodUrl ? [{ '@type': 'ListItem', position: 2, name: B.neighborhood, item: base + hoodUrl }] : [])
      .concat([{ '@type': 'ListItem', position: hoodUrl ? 3 : 2, name: B.name, item: base + bUrl },
               { '@type': 'ListItem', position: hoodUrl ? 4 : 3, name: 'Unit ' + label, item: canonical }]) },
    { '@type': 'Apartment', name: addr, url: canonical,
      address: { '@type': 'PostalAddress', streetAddress: addr, addressLocality: city, addressRegion: 'CA', addressCountry: 'US' },
      floorSize: facts.sqft ? { '@type': 'QuantitativeValue', value: facts.sqft, unitCode: 'FTK' } : undefined,
      numberOfBedrooms: facts.beds != null ? Number(facts.beds) : undefined,
      containedInPlace: { '@type': 'ApartmentComplex', name: B.name, url: base + bUrl } } ] };

  return nbChrome(title, desc, canonical, jsonld, base, RS_CSS + body,
    { robots: u.tier_a === true ? '' : 'noindex, follow', footer: CM_FOOTER(footerData) });
}

/* S24: an expired listing URL keeps its address signal: 301 to the unit page when the unit
   resolves, else to the building; 410 when the listing never had a building here. */
async function listingRedirect(url, hostMk, mls) {
  let t = null;
  try {
    const r = await fetchT(SUPABASE_URL + '/rest/v1/rpc/listing_redirect_target', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_mls: mls }),
    }, 2500);
    if (r.ok) t = await r.json();
  } catch (e) { t = null; }
  if (!t || !t.mls || t.is_live === true) return null;
  const hostKnown = Object.prototype.hasOwnProperty.call(MARKET_BY_HOST, url.hostname.toLowerCase());
  if (t.building_slug) {
    const dom = t.domain || hostMk.domain;
    const origin = hostKnown ? 'https://www.' + dom : 'https://' + url.host;
    const tm = MARKETS[MARKET_BY_HOST[dom]] || hostMk;
    const path = (t.unit_key && tm.unitPages) ? unitHref(t.building_slug, t.unit_key) : '/building/' + t.building_slug;
    return new Response(null, { status: 301, headers: { 'Location': origin + path, 'Cache-Control': 'public, max-age=86400' } });
  }
  return new Response('<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Listing no longer available</title>' +
    '<p>This listing is no longer on the market. <a href="/active-listings/">See every condo for sale</a>.</p>',
    { status: 410, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-robots-tag': 'noindex' } });
}

/* S21: the static unit maps carried their own all-time "Median PSF" with no window. They now show
   the building page's figure: the 12-month median with its sample, or the count when under 5. */
async function handleUnitMap(request, env, hostMk, slug) {
  const res = await wrapStaticWithSwaps(request, env, hostMk);
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.ok || !ct.includes('text/html')) return res;
  let html = await res.text();
  let st = null;
  try {
    const r = await fetchT(SUPABASE_URL + '/rest/v1/rpc/building_page_payload', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_slug: slug }),
    }, 2500);
    if (r.ok) { const p = await r.json(); st = p && p.stats ? p.stats : null; }
  } catch (e) { st = null; }
  const cell = st
    ? ((st.median_psf_12mo != null && Number(st.sold_12mo) >= 5)
        ? '<div class="cm-statcell-label">Median $/sq ft · 12 mo</div><div class="cm-statcell-value">' + money(st.median_psf_12mo) + '<small>/sf</small></div>' +
          '<div style="font-size:11px;opacity:.7;margin-top:4px">' + intc(st.sold_12mo) + ' sales to ' + esc(fmtDay(st.as_of)) + '</div>'
        : '<div class="cm-statcell-label">Sales · 12 mo</div><div class="cm-statcell-value">' + intc(st.sold_12mo || 0) + '</div>' +
          '<div style="font-size:11px;opacity:.7;margin-top:4px">Too few for a median</div>')
    : '<div class="cm-statcell-label">Median $/sq ft</div><div class="cm-statcell-value">—</div>';
  html = html.replace(/<div class="cm-statcell-label">Median PSF<\/div>\s*<div class="cm-statcell-value">[\s\S]*?<\/div>/, cell);
  const h = new Headers(res.headers); h.delete('content-length');
  return new Response(html, { status: res.status, headers: h });
}

/* S23 + S42: /sitemap.xml is an index of per-type children so Search Console reports each type,
   and no child is capped (news paged until exhausted). */
function sitemapXml(urls) {
  return new Response('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls.join('\n') + '\n</urlset>\n',
    { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600, s-maxage=86400' } });
}
async function renderSitemapIndex(mk) {
  const base = 'https://www.' + mk.domain;
  const kids = ['/sitemap-pages.xml', '/sitemap-news.xml'];
  if (mk.unitPages) kids.push('/sitemap-units.xml');
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    kids.map(function (k) { return '<sitemap><loc>' + base + k + '</loc></sitemap>'; }).join('\n') + '\n</sitemapindex>\n';
  return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600, s-maxage=86400' } });
}
async function renderSitemapNews(mk) {
  const base = 'https://www.' + mk.domain;
  const marketId = A_MARKET_ID_BY_TAG[mk.tag] || 5;
  const arts = [];
  for (let off = 0; off < 5000; off += 100) {
    const idx = await aNewsRpc('get_news_index', { p_market_id: marketId, p_limit: 100, p_offset: off });
    const page = (idx && idx.ok && Array.isArray(idx.articles)) ? idx.articles : [];
    arts.push.apply(arts, page);
    if (page.length < 100) break;
  }
  const urls = [];
  const latest = arts.reduce(function (m, a) { return (a.published_at && String(a.published_at) > m) ? String(a.published_at) : m; }, '');
  const latestRep = arts.filter(function (a) { return a.kind === 'market_review' || a.kind === 'building_review'; })
    .reduce(function (m, a) { return (a.published_at && String(a.published_at) > m) ? String(a.published_at) : m; }, '');
  urls.push('<url><loc>' + base + '/news/</loc>' + (latest ? '<lastmod>' + latest.slice(0, 10) + '</lastmod>' : '') + '<changefreq>daily</changefreq><priority>0.8</priority></url>');
  urls.push('<url><loc>' + base + '/market-reports/</loc>' + (latestRep ? '<lastmod>' + latestRep.slice(0, 10) + '</lastmod>' : '') + '<changefreq>weekly</changefreq><priority>0.8</priority></url>');
  arts.forEach(function (n) {
    urls.push('<url><loc>' + cmNewsHref(base, n) + '</loc>' + (n.published_at ? '<lastmod>' + String(n.published_at).slice(0, 10) + '</lastmod>' : '') +
      '<changefreq>monthly</changefreq><priority>' + (n.kind === 'market_review' || n.kind === 'building_review' ? '0.8' : '0.7') + '</priority></url>');
  });
  return sitemapXml(urls);
}
async function renderSitemapUnits(mk) {
  const base = 'https://www.' + mk.domain;
  if (!mk.unitPages) return sitemapXml([]);
  /* PostgREST returns at most 1,000 rows per call: page until a short page. */
  let rows = [], failed = false;
  for (let off = 0; off < 100000; off += 1000) {
    let page = null;
    try {
      const r = await fetchT(SUPABASE_URL + '/rest/v1/rpc/sitemap_units?limit=1000&offset=' + off, {
        method: 'POST',
        headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ p_market_tag: mk.tag }),
      }, 8000);
      if (r.ok) page = await r.json();
    } catch (e) { page = null; }
    if (!Array.isArray(page)) { failed = true; break; }
    rows.push.apply(rows, page);
    if (page.length < 1000) break;
  }
  if (failed) rows = [];
  if (!Array.isArray(rows) || !rows.length) {
    // never publish an empty child: a failed read must not drop every unit URL
    return new Response('Sitemap temporarily unavailable', { status: 503, headers: { 'retry-after': '300', 'cache-control': 'no-store' } });
  }
  return sitemapXml(rows.map(function (r) {
    return '<url><loc>' + base + unitHref(r.slug, r.unit_key) + '</loc>' + (r.last_sale ? '<lastmod>' + String(r.last_sale).slice(0, 10) + '</lastmod>' : '') + '</url>';
  }));
}


/* ---------------- news <-> buildings (SEO audit S25) ----------------
   Catalogue names and street addresses, cached per market for 10 minutes, matched against an
   article's text. A name matches case-sensitively as a whole phrase; an address matches with
   Street/Avenue/... normalised. */
const DIR_CACHE = {};
async function catalogueCached(mk) {
  const hit = DIR_CACHE[mk.tag];
  if (hit && Date.now() - hit.t < 600000) return hit.v;
  let v = [];
  try {
    const r = await fetchT(SUPABASE_URL + '/rest/v1/rpc/llms_directory', {
      method: 'POST',
      headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ p_market_tag: mk.tag }),
    }, 2500);
    if (r.ok) { const d = await r.json(); v = (d && Array.isArray(d.buildings)) ? d.buildings : []; }
  } catch (e) { v = []; }
  if (v.length) DIR_CACHE[mk.tag] = { t: Date.now(), v: v };
  return v;
}
function streetKey(s) {
  return String(s || '').split(',')[0].toLowerCase().replace(/[.']/g, '')
    .replace(/\bstreet\b/g, 'st').replace(/\bavenue\b/g, 'ave').replace(/\bboulevard\b/g, 'blvd')
    .replace(/\bplace\b/g, 'pl').replace(/\bcourt\b/g, 'ct').replace(/\bdrive\b/g, 'dr').replace(/\s+/g, ' ').trim();
}
function reEsc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function buildingsInText(text, dir, max) {
  const raw = String(text || '');
  const norm = ' ' + streetKey(raw.replace(/\n/g, ' ').replace(/,/g, ' , ')) + ' ';
  const normAll = ' ' + raw.toLowerCase().replace(/[.']/g, '').replace(/\bstreet\b/g, 'st').replace(/\bavenue\b/g, 'ave')
    .replace(/\bboulevard\b/g, 'blvd').replace(/\bplace\b/g, 'pl').replace(/\bcourt\b/g, 'ct').replace(/\s+/g, ' ') + ' ';
  const out = [];
  (dir || []).forEach(function (b) {
    if (out.length >= (max || 12)) return;
    const name = String(b.name || '');
    const st = streetKey(b.address || '');
    let hit = false;
    if (name && !/^\d/.test(name) && name.length >= 4 && new RegExp('(^|[^A-Za-z0-9])' + reEsc(name) + '(?![A-Za-z0-9])').test(raw)) hit = true;
    if (!hit && st && /^\d+\s+\S/.test(st) && new RegExp('[^a-z0-9]' + reEsc(st) + '(?![a-z0-9])').test(normAll)) hit = true;
    if (hit) out.push(b);
  });
  void norm;
  return out;
}
const NEWS_CACHE = {};
async function newsIndexCached(mk) {
  const hit = NEWS_CACHE[mk.tag];
  if (hit && Date.now() - hit.t < 600000) return hit.v;
  const idx = await aNewsRpc('get_news_index', { p_market_id: A_MARKET_ID_BY_TAG[mk.tag] || 5, p_limit: 400, p_offset: 0 });   // every building review (163+), not a page of them
  const v = (idx && idx.ok && Array.isArray(idx.articles)) ? idx.articles : [];
  if (v.length) NEWS_CACHE[mk.tag] = { t: Date.now(), v: v };
  return v;
}
function newsAbout(arts, name, street, slug, max) {
  const st = streetKey(street || '');
  return (arts || []).filter(function (a) {
    if (a.report_area && a.report_area === slug) return true;
    const t = [a.headline, a.dek, a.subhead, (a.tags || []).join(' ')].join(' ');
    if (name && !/^\d/.test(name) && new RegExp('(^|[^A-Za-z0-9])' + reEsc(name) + '(?![A-Za-z0-9])').test(t)) return true;
    if (st && /^\d+\s/.test(st) && (' ' + streetKey(t) + ' ').indexOf(' ' + st + ' ') !== -1) return true;
    return false;
  }).slice(0, max || 3);
}

/* SV buildings that are also Campbell city-market communities (S79): link the pair. */
const CROSS_MARKET_LINKS = {
  'campbell-apricot-manor': 'apricot-manor', 'campbell-campbell-orchard-oaks': 'campbell-orchard-oaks',
  'campbell-cottage-place': 'cottage-place', 'campbell-heritage-place': 'heritage-place',
  'campbell-madison-townhomes': 'madison-townhomes-of-campbell', 'campbell-onyx': 'onyx',
  'campbell-orchard-grove': 'orchard-grove-at-campbell', 'campbell-park-town-place': 'park-town-place',
  'campbell-rose-villas-ii': 'rose-villas-ii', 'campbell-sandalwood': 'sandalwood', 'campbell-sonata': 'sonata',
  'campbell-town-38': 'town-38', 'campbell-union-91': 'union-91', 'campbell-winchester-ii': 'winchester-ii',
};

/* Organization, WebSite and the broker behind the site (S39). Facts only: no address we have
   not verified, no ratings. */
function siteEntityLd(mk) {
  const www = 'https://www.' + mk.domain;
  return { '@context': 'https://schema.org', '@graph': [
    { '@type': 'Organization', '@id': www + '/#org', name: mk.brand, url: www + '/',
      logo: www + '/og-' + mk.tag + '.png',
      description: 'A public record of the ' + mk.region + ' condominium market: every catalogued building, its recorded sales and current listings.',
      parentOrganization: { '@type': 'Organization', name: 'McMullen Properties LLC' },
      founder: { '@id': www + '/#broker' },
      contactPoint: { '@type': 'ContactPoint', telephone: '+1-415-691-9272', contactType: 'sales', areaServed: mk.region, availableLanguage: 'en' } },
    { '@type': 'WebSite', '@id': www + '/#website', url: www + '/', name: mk.brand, publisher: { '@id': www + '/#org' }, inLanguage: 'en-US' },
    { '@type': 'Person', '@id': www + '/#broker', name: 'Tim McMullen', jobTitle: 'Real Estate Broker',
      telephone: '+1-415-691-9272', url: 'https://mcmullenresidential.com/meet-tim',
      sameAs: ['https://mcmullenresidential.com'],
      hasCredential: { '@type': 'EducationalOccupationalCredential', credentialCategory: 'license',
        name: 'California real estate broker license', identifier: '02016832',
        recognizedBy: { '@type': 'GovernmentOrganization', name: 'California Department of Real Estate' } } } ] };
}

/* SV is dormant but indexable (Tim, 15 Oct 2026): its how-it-works page must not carry San
   Francisco's buildings, counts or sales as if they were Silicon Valley's (S26). */
function localizeHowItWorks(html, mk) {
  if (!mk || mk.tag === 'sf') return html;
  return html
    .replace(/Of the 12,183 units we index, <strong>471 traded last year<\/strong>\. The other 96% weren't unavailable\. /g, '')
    .replace(/<div class="big-number">12,183<\/div>\s*<div class="big-label">[^<]*<\/div>/, '<div class="big-number">Every unit</div><div class="big-label">In every catalogued building, open to an EOI today</div>')
    .replace(/<h3>Recent sales · 650 2nd St<\/h3>/, '<h3>Recent sales · every building page has this table</h3>')
    .replace(/const COMPS = \[[\s\S]*?\];/, 'const COMPS = [];')
    .replace(/(<div class="building-strip[^"]*">)[\s\S]*?(<a href="\/buildings\/" class="building-mini">)/, '$1$2')
    .replace(/\$1,395,000 on Unit 504 at 650 2nd St — /, 'Your price on any unit — ')
    .replace(/<a href="\/building\/madrone" class="toolkit-card">/, '<a href="/" class="toolkit-card">')
    .replace(/See Madrone's dossier →/, 'Open any building →');
}


/* ---------------- neighbourhood pages (SEO audit S51) ---------------- */
const OM_CACHE = {}, AL_CACHE = {};
async function offmarketCached(mk) {
  const hit = OM_CACHE[mk.tag];
  if (hit && Date.now() - hit.t < 600000) return hit.v;
  const p = await callReportRpc('offmarket_page_payload', { p_market_domain: mk.domain });
  const v = (p && Array.isArray(p.buildings)) ? p.buildings : [];
  if (v.length) OM_CACHE[mk.tag] = { t: Date.now(), v: v };
  return v;
}
/* A home relisted at a new price can leave its old listing live beside the new one (24 Dec 2026: 10 homes, 11 stale rows).
   Keep the most recently listed row for each address that carries a unit; anything without a unit is left alone. */
function newestPerHome(rows) {
  const key = function (l) { return l && l.unit && l.unit_address ? String(l.unit_address).toLowerCase().replace(/[^a-z0-9]+/g, '') : ''; };
  const best = {};
  rows.forEach(function (l) { const k = key(l); if (k && (!best[k] || String(l.listed_at || '') > String(best[k].listed_at || ''))) best[k] = l; });
  return rows.filter(function (l) { const k = key(l); return !k || best[k] === l; });
}
async function activeListingsCached(mk) {
  const hit = AL_CACHE[mk.tag];
  if (hit && Date.now() - hit.t < 600000) return hit.v;
  const p = await callReportRpc('active_listings_page', { p_market_slug: mk.slug });
  const v = newestPerHome((p && Array.isArray(p.listings)) ? p.listings : []);
  if (v.length) AL_CACHE[mk.tag] = { t: Date.now(), v: v };
  return v;
}
function nearbyHoods(blds, hood, n) {
  const c = {};
  (blds || []).forEach(function (b) {
    if (!b || !b.h || b.la == null || b.lo == null) return;
    const k = c[b.h] || (c[b.h] = { la: 0, lo: 0, n: 0 });
    k.la += Number(b.la); k.lo += Number(b.lo); k.n++;
  });
  const me = c[hood]; if (!me) return [];
  const mla = me.la / me.n, mlo = me.lo / me.n;
  return Object.keys(c).filter(function (h) { return h !== hood; })
    .map(function (h) { const k = c[h]; const dla = k.la / k.n - mla, dlo = (k.lo / k.n - mlo) * 0.79; return { h: h, d: dla * dla + dlo * dlo }; })
    .sort(function (a, b) { return a.d - b.d; }).slice(0, n || 5).map(function (x) { return x.h; });
}

/* The building page's off-market section (Tim, 17 Oct 2026): "this section on the building page should be a
   display of the Coming Soon/Off Market properties available in the building. If no coming soon listings in
   the building, design a sleek ui section CTA: Create an account to see off-market properties", and members
   also see the building's Investor Exchange and Make Me Move listings here.
   Nothing gated is in the HTML: a visitor's cards carry size and date only (coming soon), size and the cover
   photo (Exchange), or the fact that an owner here named a number (Make Me Move). cm-offmarket.js replaces
   them with the member's cards: unit, price, photos and the request sheet. */
function buildingOffMarketSection(p, slug, name) {
  const cs = Array.isArray(p.coming_soon) ? p.coming_soon : [];
  const ex = (p.exchange && Array.isArray(p.exchange.listings)) ? p.exchange.listings : [];
  const pub = p.omPub || {};
  const mm = Math.max(0, Number(pub.mmm || 0));
  const n = cs.length + ex.length + mm;
  const hero = p.hero_url || (Array.isArray(p.images) && p.images[0] && p.images[0].url) || '';
  const bg = hero ? ' style="background-image:url(\'' + esc(hero).replace(/'/g, '%27') + '\')"' : '';
  const blur = '<span class="obm-blur" aria-hidden="true">$&#9608;,&#9608;&#9608;&#9608;,&#9608;&#9608;&#9608;</span>';
  const CSS = '<style>' +
    '.obm{scroll-margin-top:80px}.obm-head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px 40px;flex-wrap:wrap;margin:0 0 24px}' +
    '.obm-k{font:500 11px/1.4 "JetBrains Mono",monospace;letter-spacing:.16em;text-transform:uppercase;color:#C2410C}' +
    '.obm-h{font-family:"Playfair Display",Georgia,serif;font-weight:600;font-size:clamp(28px,3.4vw,40px);line-height:1.1;margin:10px 0 0;color:#1a1f2e}.obm-h em{color:#C2410C}' +
    '.obm-sub{color:#5d6575;font-size:15px;line-height:1.55;max-width:60ch;margin:12px 0 0}' +
    '.obm-chips{display:flex;gap:8px;flex-wrap:wrap}.obm-chip{display:inline-flex;align-items:center;gap:8px;background:#fff;border:1px solid rgba(26,31,46,.12);border-radius:999px;padding:8px 13px;font:600 13px "DM Sans",system-ui,sans-serif;color:#1a1f2e}' +
    '.obm-chip b{font:500 12px "JetBrains Mono",monospace;background:#f1f3f6;border-radius:999px;padding:2px 8px}.obm-chip i{width:9px;height:9px;border-radius:50%;background:#C2410C}.obm-chip i.ex{background:#12151d}.obm-chip i.mm{background:#fff;border:2px solid #12151d}' +
    '.obm-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:18px}' +
    '.obm-card{background:#fff;border:1px solid rgba(26,31,46,.1);border-radius:16px;overflow:hidden;display:flex;flex-direction:column;scroll-margin-top:90px}' +
    '.obm-ph{position:relative;height:178px;background:#e8ebf1 center/cover no-repeat}.obm-ph:after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(18,21,29,0) 45%,rgba(18,21,29,.55))}' +
    '.obm-tag{position:absolute;z-index:1;left:10px;top:10px;color:#fff;background:#C2410C;font:500 10px/1 "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;padding:6px 9px;border-radius:999px}' +
    '.obm-tag.ex{background:#12151d}.obm-tag.mm{background:#fff;color:#12151d}' +
    '.obm-lock{position:absolute;z-index:1;left:12px;bottom:10px;color:#fff;font:500 10px "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;opacity:.9}' +
    '.obm-b{padding:16px 18px 18px;display:flex;flex-direction:column;gap:3px;flex:1}' +
    '.obm-plab{font:500 10px/1.4 "JetBrains Mono",monospace;letter-spacing:.12em;text-transform:uppercase;color:#5d6575}' +
    '.obm-price{font-family:"Playfair Display",Georgia,serif;font-size:1.45rem;font-weight:600;line-height:1.15;color:#1a1f2e}.obm-blur{filter:blur(5px);color:#8a92a0;user-select:none}' +
    '.obm-t{font-weight:600;font-size:1rem;line-height:1.35;margin-top:4px;color:#1a1f2e}.obm-s{font-size:.86rem;color:#5d6575;line-height:1.45}' +
    '.obm-go{margin-top:auto;align-self:flex-start;appearance:none;border:0;background:#C2410C;color:#fff;font:600 13px "DM Sans",system-ui,sans-serif;padding:10px 15px;border-radius:999px;cursor:pointer}.obm-go:hover{background:#9a360c}' +
    '.obm-b .obm-go{margin-top:14px}' +
    '.obm-bar{margin-top:20px;display:flex;align-items:center;justify-content:space-between;gap:12px 24px;flex-wrap:wrap;background:#12151d;color:#e9ebf0;border-radius:16px;padding:16px 20px}' +
    '.obm-bar p{margin:0;font-size:14.5px;line-height:1.5}.obm-bar b{color:#fff}.obm-bar .obm-acts{margin:0}' +
    '.obm-acts{display:flex;gap:10px 18px;flex-wrap:wrap;align-items:center;margin-top:22px}' +
    '.obm-pri{appearance:none;border:0;background:#C2410C;color:#fff;font:600 15px "DM Sans",system-ui,sans-serif;padding:13px 22px;border-radius:999px;cursor:pointer;text-decoration:none}.obm-pri:hover{background:#9a360c}' +
    '.obm-sec{color:inherit;font:600 14.5px "DM Sans",system-ui,sans-serif;text-decoration:none;border-bottom:1px solid currentColor;padding-bottom:1px;opacity:.85}.obm-sec:hover{opacity:1}' +
    '.obm-up{margin:16px 0 0;font-size:14.5px;color:#5d6575}.obm-up a{color:#C2410C;font-weight:600;text-decoration:none}.obm-up a:hover{text-decoration:underline}' +
    '.obm-cta{position:relative;overflow:hidden;display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:28px 44px;align-items:center;background:#12151d;color:#e9ebf0;border-radius:22px;padding:clamp(28px,4.5vw,52px)}' +
    '.obm-cta:before{content:"";position:absolute;right:-120px;top:-140px;width:420px;height:420px;border-radius:50%;background:radial-gradient(circle,rgba(194,65,12,.38),rgba(194,65,12,0) 68%);pointer-events:none}' +
    '.obm-cta>*{position:relative}.obm-cta .obm-k{color:#f08a5d}.obm-cta h2{font-family:"Playfair Display",Georgia,serif;font-weight:600;font-size:clamp(28px,3.6vw,42px);line-height:1.08;margin:12px 0 0;color:#fff}.obm-cta h2 em{color:#f08a5d}' +
    '.obm-cta p{margin:14px 0 0;color:#b8bfcc;font-size:15.5px;line-height:1.6;max-width:52ch}.obm-cta .obm-sec{color:#fff}' +
    '.obm-stats{display:grid;gap:10px}.obm-stat{display:flex;align-items:center;gap:16px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:14px 16px}' +
    '.obm-stat b{font-family:"Playfair Display",Georgia,serif;font-size:30px;line-height:1;color:#fff;min-width:2.2ch}.obm-stat span{font-size:13.5px;line-height:1.4;color:#b8bfcc}.obm-stat span strong{display:block;color:#fff;font-size:14.5px;font-weight:600}' +
    '.obm-none{background:#fff;border:1px solid rgba(26,31,46,.1);border-radius:18px;padding:22px 24px;display:flex;justify-content:space-between;align-items:center;gap:12px 28px;flex-wrap:wrap}' +
    '.obm-none h3{font-family:"Playfair Display",Georgia,serif;font-size:22px;margin:0;color:#1a1f2e}.obm-none p{margin:4px 0 0;color:#5d6575;font-size:14.5px}.obm-none .obm-acts{margin:0}.obm-none .obm-sec{color:#C2410C}' +
    '@media(max-width:820px){.obm-cta{grid-template-columns:1fr}.obm-head{align-items:flex-start}.obm-chips{width:100%}}@media(max-width:640px){.obm-chips{display:none}}' +
    '</style>';
  const nf = (x) => Number(x || 0).toLocaleString('en-US');
  const exCover = '<script>(function(){var U="' + SB_A_URL + '",K="' + SB_A_KEY + '";' +
    'document.querySelectorAll("[data-obm-cover]").forEach(function(el){' +
    'fetch(U+"/storage/v1/object/sign/exchange-photos/"+encodeURI(el.getAttribute("data-obm-cover")),{method:"POST",' +
    'headers:{"apikey":K,"Authorization":"Bearer "+K,"Content-Type":"application/json"},body:JSON.stringify({expiresIn:3600})})' +
    '.then(function(r){return r.ok?r.json():null}).then(function(x){if(x&&x.signedURL)el.style.backgroundImage="url("+U+"/storage/v1"+x.signedURL+")"})' +
    '.catch(function(){})})})();</script>\n';
  /* the member's version when nothing is here today (cm-offmarket shows it, and hides the visitor's) */
  const memberNone = '<div class="obm-none" data-om-bnone hidden style="display:none"><div><h3>Nothing off market in ' + name + ' today.</h3>' +
    '<p>Your full off-market list has every Exclusive Deal, owner’s number and Exchange listing in San Francisco.</p></div>' +
    '<div class="obm-acts"><a class="obm-pri" href="/account/off-market/" data-cta="building:om-account">Your off-market list &rarr;</a>' +
    '<a class="obm-sec" href="#dossier" data-cta="building:om-any-unit">Write an offer on any unit here</a></div></div>';

  if (!n) {
    const stats = [
      pub.market_cs ? [nf(pub.market_cs), Number(pub.market_cs) === 1 ? 'Exclusive Deal' : 'Exclusive Deals', 'shown only to members, not yet on the listing sites' + (pub.market_cs_buildings ? ', ' + nf(pub.market_cs_buildings) + ' in catalogued buildings' : '')] : null,
      pub.market_ex ? [nf(pub.market_ex), 'On The Exchange', Number(pub.market_ex) === 1 ? 'a rented unit offered by its owner' : 'rented units offered by their owners'] : null,
      pub.market_mmm ? [nf(pub.market_mmm), (Number(pub.market_mmm) === 1 ? 'Owner’s number' : 'Owners’ numbers'), 'the price that would make them move, no listing'] : null,
    ].filter(Boolean);
    return '<section class="section obm" id="off-market" data-om-bcs="' + slug + '"' + omCfgAttrs(p.om) + '><div class="wrap">' + CSS +
      '<div class="obm-cta" data-om-anon><div>' +
        '<div class="obm-k">Off-market condos at ' + name + '</div>' +
        '<h2>See condos <em>before</em> they reach the listing sites.</h2>' +
        '<p>Exclusive Deals, owners’ private numbers and The Exchange, with the unit, price and photos of each. Nothing in ' + name + ' is off market today; a free account shows you everything that is.</p>' +
        '<div class="obm-acts"><button type="button" class="obm-pri" data-om-signup="" data-cta="building:om-signup-empty">Create an account to see off-market properties &rarr;</button>' +
        '<a class="obm-sec" href="/off-market/" data-cta="building:om-browse">Browse the off-market map</a></div></div>' +
        (stats.length ? '<div class="obm-stats">' + stats.map(function (x) { return '<div class="obm-stat"><b>' + x[0] + '</b><span><strong>' + x[1] + '</strong>' + x[2] + '</span></div>'; }).join('') + '</div>' : '') +
      '</div>' + memberNone +
      '<div class="obm-grid" data-om-bcs-grid hidden></div>' +
      '</div></section>\n';
  }

  const csCards = cs.map(function (c) {
    return '<div class="obm-card" id="cs-' + esc(c.t) + '"><div class="obm-ph"' + bg + '><span class="obm-tag">Exclusive Deal</span><span class="obm-lock">Unit and photos for members</span></div>' +
      '<div class="obm-b"><div class="obm-plab">Price</div><div class="obm-price">' + blur + '</div>' +
      '<div class="obm-t">' + esc(omSpec(c) || 'A home in ' + p.name) + '</div>' +
      '<div class="obm-s">Exclusive Deal' + (c.since ? ' since ' + omDay(c.since) : '') + ', not yet on the listing sites</div>' +
      '<button type="button" class="obm-go" data-om-signup="' + esc(c.t) + '" data-cta="building:coming-soon">Create account to view &rarr;</button></div></div>';
  }).join('');
  const exCards = ex.map(function (l) {
    const facts = [];
    if (l.beds != null) facts.push(l.beds + ' bd');
    if (l.baths) facts.push(l.baths + ' ba');
    if (l.sqft) facts.push(intc(l.sqft) + ' sq ft');
    return '<div class="obm-card"><div class="obm-ph"' + (l.cover ? ' data-obm-cover="' + esc(l.cover) + '"' : bg) + '><span class="obm-tag ex">The Exchange</span>' +
      '<span class="obm-lock">' + (l.photo_count ? nf(l.photo_count) + ' photos for members' : 'Photos for members') + '</span></div>' +
      '<div class="obm-b"><div class="obm-plab">Asking</div><div class="obm-price">' + blur + '</div>' +
      '<div class="obm-t">' + esc(facts.join(' · ') || 'A unit in ' + p.name) + '</div>' +
      '<div class="obm-s">A rented unit offered by its owner. Unit, price and rent for members</div>' +
      '<button type="button" class="obm-go" data-om-signup="" data-cta="building:exchange">Create account to view &rarr;</button></div></div>';
  }).join('');
  const mmCards = Array.from({ length: Math.min(mm, 6) }, function () {
    return '<div class="obm-card"><div class="obm-ph"' + bg + '><span class="obm-tag mm">Make Me Move</span><span class="obm-lock">Not listed anywhere</span></div>' +
      '<div class="obm-b"><div class="obm-plab">Owner’s number</div><div class="obm-price">' + blur + '</div>' +
      '<div class="obm-t">An owner here named their price</div>' +
      '<div class="obm-s">The number that would make them move, with no listing. Unit and number for members</div>' +
      '<button type="button" class="obm-go" data-om-signup="" data-cta="building:mmm">Create account to view &rarr;</button></div></div>';
  }).join('');
  const parts = [cs.length ? cs.length + (cs.length === 1 ? ' Exclusive Deal' : ' Exclusive Deals') : '', ex.length ? ex.length + ' on The Exchange' : '',
    mm ? mm + (mm === 1 ? ' owner’s private number' : ' owners’ private numbers') : ''].filter(Boolean);
  const chip = (cls, label, k) => k ? '<span class="obm-chip"><i' + (cls ? ' class="' + cls + '"' : '') + '></i>' + label + ' <b>' + k + '</b></span>' : '';
  return '<section class="section obm" id="off-market" data-om-bcs="' + slug + '"' + omCfgAttrs(p.om) + '><div class="wrap">' + CSS +
    '<div class="obm-head"><div><div class="obm-k">Off-market condos at ' + name + '</div>' +
    '<h2 class="obm-h">' + (n === 1 ? 'A home off market in' : n + ' homes off market in') + ' <em>this building</em></h2>' +
    '<p class="obm-sub">' + esc(parts.join(', ')) + ' in ' + name + '.<span data-om-anon> The unit, price and photos open with a free account, with disclosures, a Comp Report and a tour a click away.</span></p></div>' +
    '<div class="obm-chips">' + chip('', 'Exclusive Deals', cs.length) + chip('ex', 'The Exchange', ex.length) + chip('mm', 'Make Me Move', mm) + '</div></div>' +
    '<div class="obm-grid" data-om-bcs-grid>' + csCards + exCards + mmCards + '</div>' + memberNone +
    '<div class="obm-bar" data-om-anon><p><b>Members see the unit, price and photos</b> of every off-market home in San Francisco. Free, and it takes a minute.</p>' +
      '<div class="obm-acts"><button type="button" class="obm-pri" data-om-signup="" data-cta="building:om-signup">Create a free account &rarr;</button>' +
      '<a class="obm-sec" href="/off-market/" style="color:#fff">How off market works</a></div></div>' +
    '<p class="obm-up">Not the one you want? <a href="#dossier" data-cta="building:cs-any-unit">Write an offer on any unit in ' + name + ' &rarr;</a></p>' +
    '</div></section>\n' + (ex.some(function (l) { return l.cover; }) ? exCover : '');
}

/* Building page section menu (Tim, 17 Oct 2026: "create a horizontal interactive page menu
   to scroll to content on the page, similar to how we've done on the CMA pages"). The same
   shape as the strategy pages' menu on the city markets: a dark bar under the masthead,
   numbered stops, the section you are reading lit as a pill, sticky once the masthead
   scrolls away. It replaces the grey link row that used to sit mid-page under the
   listings, which had no "you are here" and arrived after the first two folds.

   Built from the finished page, so a stop exists only when its section rendered: a
   building with no report, no listings or no recorded sales gets a shorter menu, never
   a link to nothing. Each stop can name fallbacks ("gallery|about"): the first section
   that rendered is the target, and the sections between two stops belong to the earlier
   one (units and news light Sales; compare lights Market).

   A click scrolls without writing the hash: /building/<slug>/#offer opens the offer form
   on arrival (cm-offer-modal.js), so a reload after tapping "Make an offer" must not.
   Clicks are counted as cta_click "building-nav:<section>" through cm-track's data-cm-cta
   wiring; a new event name would be dropped by track_event's allowlist and the
   site_events CHECK. */
const BNAV_STOPS = [
  ['report', 'Report'],
  ['off-market', 'Off market'],
  ['active', 'For sale'],
  ['gallery|about', 'The building'],
  ['dossier', 'Dossier'],
  ['floor-plans', 'Floor plans'],
  ['sales|units', 'Sales'],
  ['market|compare', 'Market'],
  ['mortgage', 'Mortgage'],
  ['offer', 'Make an offer'],
];
const BNAV_CSS =
  '.bnav{position:sticky;top:0;z-index:60;background:#161a24;border-bottom:1px solid rgba(232,227,216,.12);transition:box-shadow .2s ease}' +
  '.bnav.stuck{box-shadow:0 10px 26px rgba(10,13,18,.28)}' +
  '.bnav-in{position:relative;max-width:var(--page-max,1280px);margin:0 auto;padding:8px var(--gutter,20px);display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}' +
  '.bnav-in::-webkit-scrollbar{display:none}' +
  /* centred when it fits, scrollable from the first stop when it does not (justify-content:center clips the start) */
  '.bnav-in>a:first-child{margin-left:auto}.bnav-in>a:last-of-type{margin-right:auto}' +
  '.bnav.ovf .bnav-in{-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 18px,#000 calc(100% - 28px),transparent);mask-image:linear-gradient(90deg,transparent 0,#000 18px,#000 calc(100% - 28px),transparent)}' +
  '.bnav a{display:inline-flex;align-items:center;gap:8px;flex:0 0 auto;white-space:nowrap;border-radius:999px;padding:8px 15px;' +
    'font-family:var(--ff-body);font-size:14px;font-weight:400;letter-spacing:0;text-transform:none;color:rgba(232,227,216,.68);text-decoration:none;transition:background .15s,color .15s}' +
  '.bnav a b{font-family:var(--ff-mono);font-size:10.5px;font-weight:500;letter-spacing:.02em;color:rgba(232,227,216,.38);transition:color .15s}' +
  '.bnav a:hover{color:#fff;background:rgba(255,255,255,.06)}' +
  '.bnav a:focus-visible{outline:2px solid #e85d2a;outline-offset:1px}' +
  '.bnav a.on{background:rgba(232,227,216,.11);color:#fff}.bnav a.on b{color:#f28c63}' +
  '.bnav a[hidden]{display:none}' +
  'main section[id]{scroll-margin-top:66px}' +
  '@media(max-width:720px){.bnav-in{padding:7px 14px;gap:2px}.bnav a{padding:7px 12px;font-size:13px;gap:6px}.bnav a b{font-size:10px}main section[id]{scroll-margin-top:60px}}' +
  '@media print{.bnav{display:none}}';
const BNAV_JS = '<script>(function(){' +
  'var nav=document.querySelector(".bnav");if(!nav)return;var bar=nav.querySelector(".bnav-in");' +
  'var L=[].slice.call(nav.querySelectorAll("a[data-t]"));' +
  'var S=[];var calm=window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches;' +
  /* The menu is parsed before the sections it points at, so they are looked up when the
     page is ready, not here. A stop whose section is missing or hidden drops out. */
  'function live(){S=L.map(function(a){return document.getElementById(a.getAttribute("data-t"));});' +
  'L.forEach(function(a,i){var s=S[i];a.hidden=!s||getComputedStyle(s).display==="none";});' +
  'nav.classList.toggle("ovf",bar.scrollWidth>bar.clientWidth+2);}' +
  'var raf=0;function spy(){raf=0;var line=nav.getBoundingClientRect().bottom+90,k=-1;' +
  'S.forEach(function(s,i){if(s&&!L[i].hidden&&s.getBoundingClientRect().top<=line)k=i;});' +
  'L.forEach(function(a,i){var on=i===k,was=a.classList.contains("on");a.classList.toggle("on",on);' +
  'if(on)a.setAttribute("aria-current","location");else a.removeAttribute("aria-current");' +
  'if(on&&!was&&bar.scrollWidth>bar.clientWidth){var x=a.offsetLeft-(bar.clientWidth-a.offsetWidth)/2;' +
  'try{bar.scrollTo({left:x,behavior:calm?"auto":"smooth"});}catch(e){bar.scrollLeft=x;}}});' +
  'nav.classList.toggle("stuck",nav.getBoundingClientRect().top<=0.5&&window.scrollY>0);}' +
  'function req(){if(!raf)raf=requestAnimationFrame(spy);}' +
  'L.forEach(function(a,i){a.addEventListener("click",function(e){var s=S[i]||document.getElementById(a.getAttribute("data-t"));if(!s)return;e.preventDefault();' +
  's.scrollIntoView({behavior:calm?"auto":"smooth",block:"start"});});});' +
  'window.addEventListener("scroll",req,{passive:true});window.addEventListener("resize",function(){live();req();});' +
  'function go(){live();spy();}if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",go);else go();' +
  'window.addEventListener("load",go);' +
  '})();<\/script>';
function buildingPageNav(html) {
  const has = (id) => new RegExp('<section\\b[^>]*\\sid="' + id.replace(/[-]/g, '\\-') + '"').test(html);
  const stops = [];
  BNAV_STOPS.forEach(([ids, label]) => {
    const id = ids.split('|').find(has);
    if (id) stops.push([id, label]);
  });
  if (stops.length < 3) return '';
  return '<style>' + BNAV_CSS + '</style>' +
    '<nav class="bnav" aria-label="On this page"><div class="bnav-in">' +
    stops.map(([id, label], i) => '<a href="#' + id + '" data-t="' + id + '" data-cm-cta="building-nav:' + id + '"><b>' + String(i + 1).padStart(2, '0') + '</b>' + label + '</a>').join('') +
    '</div></nav>' + BNAV_JS;
}

/* BUILDING FACTS (24 Dec 2026). None of the 232 catalogued buildings named an architect, a developer or an amenity, and the
   pages that outrank ours for "<building> condos for sale" all do. Every line here was checked against the source named
   beside it (developer, architect, builder or an established building database); nothing is inferred. Where sources
   disagree (Crescent's storeys, One Rincon's floor numbering) the fact is left out or carries its source.
   aka    = the name people search ("crescent nob hill": 1,080 impressions in 90 days, a name the page never used)
   sister = the same building's other catalogue page, linked until the two are merged */
function buildingFacts() { return {
  'the-crescent': {
    aka: 'Crescent Nob Hill', architect: 'Robert A.M. Stern Architects', developer: 'Grosvenor',
    text: 'Crescent Nob Hill stands at California and Powell, where two cable car lines cross. Its 44 homes run from studios to three bedrooms, with four penthouses on the top floor. The curved front frames the small 1888 signal tower that still directs the cable cars.',
    amenities: ['24-hour concierge', 'Library', 'Landscaped garden', 'Rooftop terrace', 'Designed to LEED Gold'],
    sources: [['Grosvenor, the developer', 'https://grosvenor.com/property/property-america/crescent'], ['LX Collection', 'https://lxcollection.com/property/crescent-nob-hill']] },
  '170-off-third': {
    architect: 'GGLO', stories: '11',
    text: '170 Off Third is one 198-home community with two addresses, 170 King St and 177 Townsend St. This page covers the homes recorded at 170 King.',
    amenities: ['Outdoor lap pool', 'Hot tub', 'Fitness center', 'Clubhouse', 'Private theater', 'Courtyard'],
    sister: ['177-townsend-st', 'Homes and sales at 177 Townsend St'],
    sources: [['SF Highrises', 'https://sfhighrises.com/building/170-off-third/'], ['Apartments.com', 'https://www.apartments.com/building/170-off-third-san-francisco-ca/p1v4bhv']] },
  '177-townsend-st': {
    aka: '170 Off Third', architect: 'GGLO', stories: '11',
    text: '177 Townsend St is the second address of 170 Off Third, a 198-home community that is also at 170 King St. This page covers the homes recorded at 177 Townsend.',
    amenities: ['Outdoor lap pool', 'Hot tub', 'Fitness center', 'Clubhouse', 'Private theater', 'Courtyard'],
    sister: ['170-off-third', '170 Off Third homes and sales at 170 King St'],
    sources: [['SF Highrises', 'https://sfhighrises.com/building/170-off-third/'], ['Compass', 'https://www.compass.com/building/170-off-third-san-francisco-ca/776486271607588237']] },
  'one-rincon-hill': {
    architect: 'Solomon Cordwell Buenz', developer: 'Urban West Associates',
    text: 'One Rincon Hill is the south tower of a two-tower address at the top of Rincon Hill, finished in 2008. The north tower followed in 2014 and is sold today as The Harrison, at 401 Harrison St. Townhomes share the base.',
    amenities: ['24-hour concierge', 'Attended lobby', 'Valet parking'],
    sister: ['the-harrison', 'The Harrison, the north tower'],
    sources: [['Wikipedia', 'https://en.wikipedia.org/wiki/One_Rincon_Hill'], ['Homes.com', 'https://www.homes.com/building/one-rincon-hill-san-francisco-ca/9kr6z8pln8f4j']] },
  'lumina': {
    architect: 'Arquitectonica, with Heller Manus Architects', developer: 'Tishman Speyer, with China Vanke', stories: '42 and 37',
    text: 'Lumina is two towers of 42 and 37 stories and two eight-story buildings around a plaza on Folsom between Beale and Main. Its homes carry four addresses: 201 Folsom, 318 Main, 338 Main and 333 Beale. Tishman Speyer also built The Infinity, a block away.',
    amenities: ['75-foot lap pool', 'Fitness center with climbing wall', 'Exercise studios', 'Spa and treatment room', 'Concierge'],
    sister: ['the-infinity', 'The Infinity, Lumina\u2019s older sibling'],
    sources: [['Vanke US, a developer', 'https://mail.vanke.us/portfolio/san-francisco/lumina'], ['Wikipedia', 'https://en.wikipedia.org/wiki/LUMINA']] },
  'the-harrison': {
    architect: 'Solomon Cordwell Buenz', interiors: 'Ken Fulk', developer: 'Maximus Real Estate Partners', stories: '49',
    text: 'The Harrison was finished in 2014 as the north tower of One Rincon Hill and began selling as condominiums in 2016, with interiors by Ken Fulk. Residents share Uncle Harry\u2019s, a private lounge on the 49th floor.',
    amenities: ['Uncle Harry\u2019s lounge on the 49th floor', 'Outdoor pool and spa', 'Fitness center', '24-hour valet', 'Concierge', 'Coffee pantry', 'Two-story lobby salon'],
    sister: ['one-rincon-hill', 'One Rincon Hill, the south tower'],
    sources: [['Bisnow', 'https://www.bisnow.com/san-francisco/news/multifamily/the-harrisons-new-luxury-lounge-68129'], ['LX Collection', 'https://lxcollection.com/property/the-harrison']] },
  '200-brannan': {
    aka: '200 Brannan Lofts', architect: 'McCluskey & Associates Architects',
    text: '200 Brannan is a full-service loft building in South Beach, about four minutes on foot from South Park. Many homes are two-level lofts, some with more than 1,500 square feet.',
    amenities: ['Concierge', 'Fitness center', 'Meeting room'],
    sources: [['Homes.com', 'https://homes.com/building/200-brannan-st-san-francisco-ca/b-1mvw4gfcxwt5x']] },
  'mira': {
    architect: 'Studio Gang', developer: 'Tishman Speyer', stories: '39',
    text: 'MIRA is the twisting white tower at Folsom and Spear, near the Embarcadero. Studio Gang designed it for Tishman Speyer, whose Infinity and Lumina towers stand across the street. It was finished in 2020 and is LEED Gold certified. Part of the building is below-market-rate housing, and those sales are left out of every figure here.',
    amenities: ['Rooftop deck', 'Fitness center', 'Children\u2019s playroom', 'Attended lobby', 'Conference room', 'Valet parking'],
    sister: ['lumina', 'Lumina, by the same developer'],
    sources: [['Studio Gang, the architect', 'https://studiogang.com/?p=114'], ['Dezeen', 'https://dezeen.com/2020/07/22/mira-tower-studio-gang-san-francisco/']] },
  'millennium-tower': {
    architect: 'Handel Architects', developer: 'Millennium Partners', stories: '58',
    text: 'Millennium Tower is 419 homes in two buildings at 301 Mission St, a 58-story tower and a shorter one beside it, joined by a glass atrium. It opened in 2009. The tower settled and tilted after it opened, and a foundation retrofit ran from 2020 to 2022. Ask for the association\u2019s documents on that work before you write an offer.',
    amenities: ['Pool', 'Fitness center', 'Residents\u2019 lounge', 'Conference room', 'Valet parking'],
    sources: [['Skyscraper Center', 'https://www.skyscrapercenter.com/pdf/complex/1801'], ['Wikipedia', 'https://en.wikipedia.org/wiki/Millennium_Tower_(San_Francisco)']] },
  'the-metropolitan': {
    architect: 'HKS and Heller Manus Architects', developer: 'Crescent Heights', stories: '26 and 20',
    text: 'The Metropolitan is 342 homes in two towers over a shared three-story base, with addresses at 333 and 355 1st St. This page covers the homes recorded at 355 1st.',
    amenities: ['Indoor heated pool', 'Fitness center', 'Recreation room', 'Business room', 'Garden terrace'],
    sister: ['333-1st-st', 'Homes and sales at 333 1st St'],
    sources: [['Crescent Heights, the developer', 'https://www.crescentheights.com/portfolio/metropolitan'], ['Clark Pacific, a builder', 'https://www.clarkpacific.com/project/the-metropolitan/']] },
  '333-1st-st': {
    aka: 'The Metropolitan', architect: 'HKS and Heller Manus Architects', developer: 'Crescent Heights', stories: '26 and 20',
    text: '333 1st St is part of The Metropolitan, 342 homes in two towers over a shared three-story base, with a second address at 355 1st St. This page covers the homes recorded at 333 1st.',
    amenities: ['Indoor heated pool', 'Fitness center', 'Recreation room', 'Business room', 'Garden terrace'],
    sister: ['the-metropolitan', 'The Metropolitan at 355 1st St'],
    sources: [['Crescent Heights, the developer', 'https://www.crescentheights.com/portfolio/metropolitan'], ['Clark Pacific, a builder', 'https://www.clarkpacific.com/project/the-metropolitan/']] },
}; }
const BUILDING_FACTS = buildingFacts();

function renderBuilding(p) {
  const bf = BUILDING_FACTS[p.slug] || null;
  const name = esc(p.name);
  const slug = esc(p.slug);
  const hood = p.neighborhood ? esc(p.neighborhood) : '';
  const addr = p.address ? esc(p.address) : '';
  const st   = p.stats || {};
  const mk       = p.market || {};
  const mkBrand  = mk.brand  || 'Condo Market SF';
  const mkRegion = mk.region || 'San Francisco';
  const mkTag    = mk.tag    || 'sf';
  const mkEmail  = mk.email  || 'tim@sanfranciscocondomarket.com';
  const mkDomain = mk.domain || 'sanfranciscocondomarket.com';
  const psf  = (st.median_psf_12mo != null) ? Number(st.median_psf_12mo) : null;
  const medPrice = (st.median_price_12mo != null) ? Number(st.median_price_12mo) : null;

  const layout     = p.layout_kind || 'tower';
  const isTownhomes = layout === 'townhomes';
  const countWord  = isTownhomes ? 'home' : 'unit';
  const countWordPl = isTownhomes ? 'Homes' : 'Units';
  const countCardLabel = isTownhomes ? 'Home count' : 'Unit count';
  const dossierTitleSuffix = isTownhomes ? 'home by <em>home</em>' : 'by the <em>numbers</em>';
  const enhancedCtaCopy = isTownhomes
    ? 'Owner tenure patterns, price trajectories, sale-to-list ratios and off-market activity signals \u2014 available to members. Free to sign up.'
    : 'Owner tenure patterns, price trajectories, sale-to-list ratios and off-market activity signals \u2014 available to members. Free to sign up.';
  const propertyKind = isTownhomes ? 'townhome community' : 'condominium building';

  /* HERO */
  const hstats = [];
  if (p.unit_count != null) hstats.push('<div><div class="hstat-label">' + countWordPl + '</div><div class="hstat-val">' + intc(p.unit_count) + '</div></div>');
  if (p.year_built != null) hstats.push('<div><div class="hstat-label">Built</div><div class="hstat-val">' + p.year_built + '</div></div>');
  if (p.floors != null)     hstats.push('<div><div class="hstat-label">Floors</div><div class="hstat-val">' + p.floors + '</div></div>');
  if (psf != null)          hstats.push('<div><div class="hstat-label">Median $/sq ft \u00b7 ' + intc(st.sold_12mo) + ' sales, 12 mo</div><div class="hstat-val"><span class="peri">' + money(psf) + '</span></div></div>');
  const heroStats = hstats.length ? '<div class="hero-stats">' + hstats.join('') + '</div>' : '';

  const heroMedia = p.hero_url
    ? '<img class="hero-img" src="' + esc(p.hero_url) + '" alt="' + name + '" loading="eager" fetchpriority="high" decoding="async">'
    : '<div class="hero-img hero-img--ph" role="img" aria-label="' + name + '"></div>';

  /* HERO ASK (T8)
   * Every offer CTA on this page sat below the fold, and only ~15% of visitors
   * scroll past 50% - so for most traffic the page never made an ask at all.
   * Platform-wide that produced 5 CTA clicks from 5,269 humans.
   * This ask is bound to the building being viewed and quotes its median $/sf
   * where known, so the question is concrete rather than generic.
   * data-cta drives cta_click tracking without touching the modal handler. */
  const heroAskLine = (psf != null)
    ? 'Units here trade around ' + money(psf) + '/sq ft. What would yours sell for?'
    : 'Every unit here is open to an offer \u2014 listed or not.';
  /* DISCLOSURE CTA (T9)
   * The strongest reason to open an account on a building page: we have read
   * this association's HOA documents and written them up.
   *
   * Two rules hold this together.
   *
   * 1. NO REVIEW, NO CLAIM. `p.disclosure` is null unless Platform A returned
   *    has_review, so the block cannot render a promise we cannot keep. There
   *    is deliberately no "request a review" variant — inviting a signup for
   *    documents nobody has read is the fabrication the platform forbids.
   *
   * 2. THE DATE IS ALWAYS SHOWN. Reviews never expire and are never hidden, so
   *    an archival review is offered on the same terms as a current one, with
   *    its age stated plainly. A member deciding whether a 2024 budget is
   *    useful is better served than a member shown nothing at all.
   */
  let disclosureCta = '';
  if (p.disclosure && p.disclosure.has_review) {
    const d = p.disclosure;
    const docs = Array.isArray(d.doc_types) ? d.doc_types.filter(Boolean) : [];
    const asOf = d.latest_as_of
      ? new Date(String(d.latest_as_of) + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
      : null;
    const ageNote = (d.age_label === 'current')
      ? 'The most recent documents we hold'
      : (d.age_label === 'dated')
        ? 'The most recent documents we hold \u2014 read them with their date in mind'
        : 'An older record, kept because it is the last one anyone outside the board has seen';
    const docLine = docs.length
      ? 'Covering ' + esc(docs.slice(0, 4).join(', ')) + (docs.length > 4 ? ' and more' : '') + '.'
      : '';
    const heldLine = (Number(d.review_count) > 1)
      ? '<p class="disc-cta-held">' + Number(d.review_count) + ' reviews on file for this building \u2014 the archive shows how the dues, the reserve and the litigation moved.</p>'
      : '';
    disclosureCta =
      '<div class="disc-cta">'
      + '<div class="disc-cta-kicker">HOA documents \u2014 reviewed</div>'
      + '<p class="disc-cta-line">We have read this association\u2019s HOA documents and written up what is in them'
      +   (asOf ? ', as of ' + esc(asOf) : '') + '. ' + docLine + '</p>'
      + heldLine
      + (d.has_pdf
          /* DOWNLOAD (9 Oct 2026). When the review has a PDF, the button downloads it for a
           * signed-in account. The PDF sits in a private bucket on Platform A; the
           * building-review-pdf function checks this site's session and returns a 5-minute
           * signed link. Signed out, the same button opens signup and resumes afterwards. */
          ? '<a class="disc-cta-btn" href="#signup" data-bdr-dl="' + esc(d.tract_slug || '') + '" data-bdr-mk="' + Number(d.market_id || 0) + '" data-cta="building-disclosure-download">'
            +   'Create a free account to download the review (PDF) \u2192</a>'
            + '<p class="disc-cta-msg" data-bdr-msg role="status" hidden></p>'
          : '<a class="disc-cta-btn" data-cm-auth="signup" data-cta="building-disclosure-signup" href="#signup">'
            +   'Create a free account to read the review \u2192</a>')
      + '<p class="disc-cta-note">' + esc(ageNote) + '. Prepared by a licensed agent from the disclosure package of a listing in this building. '
      +   'It describes the association, not any one unit.</p>'
      + '</div>'
      + (d.has_pdf
          ? '<script>(function(){var b=document.querySelector("[data-bdr-dl]");if(!b)return;'
            + 'var FN="' + SB_A_URL + '/functions/v1/building-review-pdf",m=document.querySelector("[data-bdr-msg]"),pend=false,busy=false;'
            + 'function say(t){if(m){m.hidden=false;m.textContent=t;}}'
            + 'function lab(s){b.textContent=s?"Download the review (PDF) \u2192":"Create a free account to download the review (PDF) \u2192";}'
            + 'function ses(){try{if(window.CM&&window.CM.getSession)return window.CM.getSession().catch(function(){return null;});}catch(e){}return Promise.resolve(null);}'
            + 'function auth(mode){pend=true;window.dispatchEvent(new CustomEvent("openAuthModal",{detail:{mode:mode}}));}'
            + 'function go(){if(busy)return;ses().then(function(s){if(!s||!s.access_token){auth("signup");return;}busy=true;say("Preparing your download\u2026");'
            + 'return fetch(FN,{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+s.access_token},'
            + 'body:JSON.stringify({market_id:+b.getAttribute("data-bdr-mk"),tract_slug:b.getAttribute("data-bdr-dl")})})'
            + '.then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j};},function(){return {ok:false,j:{}};});})'
            + '.then(function(x){busy=false;if(x.ok&&x.j.url){say("Your download has started.");window.location.href=x.j.url;}'
            + 'else if(x.j.error==="account_required"){say("");auth("login");}'
            + 'else{say("The download is not available right now. Please try again in a few minutes.");}});})'
            + '.catch(function(){busy=false;say("The download could not start. Please try again.");});}'
            + 'b.addEventListener("click",function(e){e.preventDefault();go();});'
            + 'window.addEventListener("cm-auth-change",function(e){var ev=e&&e.detail&&e.detail.event;'
            + 'if((ev==="SIGNED_IN"||ev==="INITIAL_SESSION")&&e.detail.session){lab(true);if(pend){pend=false;go();}}else if(ev==="SIGNED_OUT"){lab(false);}});'
            + 'function init(){ses().then(function(s){lab(!!(s&&s.access_token));});}'
            + 'if(window.CM)init();else window.addEventListener("cm-ready",init);'
            + '})();</script>'
          : '');
  }


  /* ON THE INVESTOR EXCHANGE. A unit in this building is for sale to investors.
   * Shown: that it exists, its size, the cover photo. Held back behind a free
   * account: which unit, the asking price, the rent and the cap rate. The
   * blurred values are placeholders; the real ones are never sent to this page
   * (building_exchange_teaser does not return them). */
  /* MARKET REPORT BAND — the building's latest review, sitting directly under
     the hero so it is the first thing after the address. Opens the full report
     on Local News. Only renders when a published building_review exists. */
  let reportBand = '';
  if (p.review && p.review.ok === true && p.review.slug) {
    const rv = p.review;
    const pe = rv.period_end ? new Date(rv.period_end + 'T12:00:00Z') : null;
    const ps = rv.period_start ? new Date(rv.period_start + 'T12:00:00Z') : null;
    const MON = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    let periodLabel = 'Market report';
    if (pe && ps) {
      const ytd = ps.getUTCMonth() === 0 && ps.getUTCDate() === 1 && !(pe.getUTCMonth() === 11 && pe.getUTCDate() === 31);
      periodLabel = ytd
        ? pe.getUTCFullYear() + ' market report · year to date through ' + MON[pe.getUTCMonth()] + ' ' + pe.getUTCDate()
        : MON[ps.getUTCMonth()] + ' ' + ps.getUTCFullYear() + ' – ' + MON[pe.getUTCMonth()] + ' ' + pe.getUTCFullYear() + ' market report';
    }
    /* The report in miniature (Tim, 15 Oct 2026): a cream paper beside the copy,
       like the Comp Report preview on a listing, carrying the report's own
       headline numbers from its first table. The whole paper is the link. */
    const st = rv.stats || {};
    const num = (s) => { const n = parseInt(String(s || '').replace(/[^0-9]/g, ''), 10); return isNaN(n) ? null : n; };
    const short$ = (s) => { const n = num(s); if (n == null) return null;
      return n >= 1e6 ? '$' + (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M' : n >= 1e3 ? '$' + Math.round(n / 1e3) + 'K' : '$' + n; };
    const c26 = num(st.closings_26), c25 = num(st.closings_25), f26 = num(st.ppsf_26), f25 = num(st.ppsf_25);
    const href = '/news/' + esc(rv.slug) + '/';
    const yr = pe ? pe.getUTCFullYear() : new Date().getUTCFullYear();
    const tiles = [];
    if (c26 != null) tiles.push(['Closings', String(c26)]);
    if (st.median_26) tiles.push(['Median', short$(st.median_26) || esc(st.median_26)]);
    if (st.ppsf_26) tiles.push(['Per sq ft', esc(st.ppsf_26)]);
    if (st.dom_26) tiles.push(['Days', esc(st.dom_26)]);
    else if (st.volume_26) tiles.push(['Volume', short$(st.volume_26) || esc(st.volume_26)]);
    const bar = (label, a, b, fmt) => {
      if (a == null && b == null) return '';
      const mx = Math.max(a || 0, b || 0, 1);
      const w = (v) => Math.max(6, Math.round((v || 0) / mx * 100));
      return '<div class="rbp-cmp"><span class="rbp-lbl">' + label + '</span>'
        + '<div class="rbp-bar"><i style="width:' + w(a) + '%"></i><b>' + (yr - 1) + ' · ' + (a == null ? '—' : fmt(a)) + '</b></div>'
        + '<div class="rbp-bar now"><i style="width:' + w(b) + '%"></i><b>' + yr + ' · ' + (b == null ? '—' : fmt(b)) + '</b></div></div>';
    };
    const paper =
      '<a class="rbp" href="' + href + '" data-cm-cta="building-report-paper" aria-label="Open the ' + name + ' market report">'
      + '<div class="rbp-head"><span class="rbp-kind">Building market report</span><span class="rbp-ok">Published</span></div>'
      + '<div class="rbp-name">' + name + '</div>'
      + '<div class="rbp-by">' + esc(periodLabel.replace(/ market report.*$/i, '')) + ' · Prepared by Tim McMullen · DRE #02016832</div>'
      + (tiles.length ? '<div class="rbp-tiles">' + tiles.map((t) => '<div><span>' + t[0] + '</span><b>' + t[1] + '</b></div>').join('') + '</div>' : '')
      + bar('Closings, same window', c25, c26, (v) => String(v))
      + bar('Median per sq ft', f25, f26, (v) => '$' + v.toLocaleString('en-US'))
      + '<div class="rbp-veil">' + [78, 64].map((w) => '<div class="rbp-row"><i style="width:' + w + '%"></i><b></b></div>').join('') + '</div>'
      + '<span class="rbp-open">Read the full report →</span>'
      + '</a>';
    reportBand =
      '<section class="section xb-section rb-section" id="report"><div class="wrap rb-grid">'
      + '<div class="rb-copy">'
      + '<div class="xb-kicker">' + esc(periodLabel) + '</div>'
      + '<h2 class="xb-title">' + esc(rv.headline) + '</h2>'
      + (rv.dek ? '<p class="xb-line">' + esc(rv.dek) + '</p>' : '')
      + '<div class="rb-actions">'
      + '<a class="xb-btn" href="' + href + '" data-cm-cta="building-report">Read the full report on Local News →</a>'
      + '<a class="rb-more" href="/market-reports/" data-cm-cta="building-report-index">All building reports</a>'
      + '</div></div>'
      + '<div class="rb-vis">' + paper + '</div>'
      + '</div></section>\n'
      + '<script>(function(){var p=document.querySelector(".rbp");if(!p||matchMedia("(prefers-reduced-motion: reduce)").matches)return;'
      + 'p.addEventListener("pointermove",function(e){var r=p.getBoundingClientRect(),x=(e.clientX-r.left)/r.width-.5,y=(e.clientY-r.top)/r.height-.5;'
      + 'p.style.setProperty("--ry",(x*8)+"deg");p.style.setProperty("--rx",(-y*8)+"deg");p.style.setProperty("--cx",(x+.5)*100+"%");p.style.setProperty("--cy",(y+.5)*100+"%")});'
      + 'p.addEventListener("pointerleave",function(){p.style.removeProperty("--ry");p.style.removeProperty("--rx")})})();</script>\n';
  }

  const heroCta =
    '<div class="hero-ask">'
    + '<p class="hero-ask-line">' + heroAskLine + '</p>'
    + '<a class="hero-ask-btn" data-cm-offer-trigger data-building-slug="' + slug + '"'
    +   ' data-cta="building-hero-offer" href="#offer">Make an offer on any unit \u2192</a>'
    + '<a class="hero-ask-alt" data-cm-auth="signup" data-cta="building-hero-signup" href="#signup">'
    +   'See every sale in this building \u2014 free</a>'
    + '</div>'
    /* ── Watch this building ────────────────────────────────────────────
       An email address, one press, no account.

       The existing watchlist needs a user_id, which is why it holds one row
       against 6,776 monthly building-page visitors. It is also the only
       browsing signal honest enough to describe to an owner later: 6,758 of
       those visitors never came back, so a page view is traffic, whereas
       somebody who types an address to be notified has said so in writing.

       Placed after the hero rather than in a popup. The intent popup was
       shown to 6,033 visitors last month and 24 chose a door; interrupting
       someone mid-read is not the moment to ask. */
    + '<div class="watch-wrap" id="watchBox" data-slug="' + esc(slug) + '">'
    +   '<div class="watch-head">Tell me when something happens here</div>'
    +   '<p class="watch-sub">A unit lists, a sale records, the HOA figures change. '
    +     'No account, and one click to stop.</p>'
    +   '<div class="watch-row">'
    +     '<input id="watchEmail" type="email" autocomplete="email" '
    +       'placeholder="you@example.com" aria-label="Email address">'
    +     '<button id="watchGo" type="button">Watch this building</button>'
    +   '</div>'
    +   '<p class="watch-msg" id="watchMsg" role="status"></p>'
    + '</div>'
    + disclosureCta;

  /* GALLERY */
  const imgs = Array.isArray(p.images) ? p.images.filter(function (i) { return i && i.url && i.role !== 'og'; }) : [];
  /* ACTIVE LISTINGS in this building (from building_page_payload: active_count, active_listings) */
  let activeSection = '';
  /* A listing on the coming-soon list shows once, in the Coming soon section above (Tim, 16 Oct 2026: the
     coming-soon portals also carry listings the active feeds have). building_coming_soon_public names only
     those that are live here already. */
  const csMls = {};
  (Array.isArray(p.coming_soon) ? p.coming_soon : []).forEach(function (c) { if (c && c.m) csMls[String(c.m).toUpperCase()] = 1; });
  const activeAll = Array.isArray(p.active_listings) ? p.active_listings : [];
  const activeArr = activeAll.filter(function (a) { return !csMls[String(a.mls || '').toUpperCase()]; });
  const activeCount = Math.max(0, ((p.active_count != null) ? Number(p.active_count) : 0) - (activeAll.length - activeArr.length));
  if (activeCount > 0 && activeArr.length) {
    const cards = activeArr.map(function (a) {
      const aMls   = esc(a.mls || '');
      const aUnit  = a.unit ? esc(a.unit) : '';
      const aAddr  = esc(a.address || '');
      const aPrice = (a.price != null) ? money(Number(a.price)) : 'Price on request';
      const aBeds  = (a.beds != null && a.beds !== '') ? Number(a.beds) : null;
      const aBaths = (a.baths != null && a.baths !== '') ? Number(a.baths) : null;
      const aSqft  = (a.sqft != null && a.sqft !== '') ? Number(a.sqft) : null;
      const specBits = [];
      if (aBeds  != null) specBits.push(aBeds + ' bd');
      if (aBaths != null) specBits.push(aBaths + ' ba');
      if (aSqft  != null) specBits.push(intc(aSqft) + ' sf');
      const spec = specBits.length ? '<div class="al-card-spec">' + specBits.join(' \u00b7 ') + '</div>' : '';
      // Photo: prefer the re-hosted Supabase storage cover (stable, no hotlink
      // protection) over the raw MLS MediaServer URL in a.photo, which the MLS
      // host blocks when hotlinked. Cover is always listing-photos/<mls>/00.jpg.
      const aPhoto = aMls
        ? SUPABASE_URL + '/storage/v1/object/public/listing-photos/' + encodeURIComponent(aMls) + '/00.jpg'
        : (a.photo || '');
      const media = aPhoto
        ? '<img class="al-card-img" src="' + esc(aPhoto) + '" alt="' + aAddr + '" loading="lazy" onerror="this.classList.add(\'al-card-img--ph\');this.removeAttribute(\'src\');">'
        : '<div class="al-card-img al-card-img--ph" role="img" aria-label="' + aAddr + '"></div>';
      return '<a class="al-card" href="/listing/' + aMls + '">' +
        media +
        '<div class="al-card-body">' +
        '<div class="al-card-price">' + aPrice + '</div>' +
        (aUnit ? '<div class="al-card-unit">Unit ' + aUnit + '</div>' : '') +
        spec +
        '</div></a>';
    }).join('');
    const plural = activeCount === 1 ? 'listing' : 'listings';
    activeSection =
      '<section class="section" id="active"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">For sale now</div>' +
      '<h2 class="section-title">' + activeCount + ' active ' + plural + ' in <em>this building</em></h2>' +
      '<p class="section-sub">Currently on the market. Tap any unit for full detail \u2014 or make an offer.</p></div>' +
      '<div class="al-grid">' + cards + '</div>' +
      '</div></section>\n';
  }

  /* OFF MARKET IN THIS BUILDING (Tim, 17 Oct 2026): the second fold. Coming soon, the Investor Exchange and
     owners' private numbers in this building, gated for visitors and live for members (cm-offmarket.js); a
     sign-up call to action when there are none. Replaces the coming-soon section, the Exchange band and the
     old "Private marketplace" widget (cm-featured.js). */
  const offMarketSection = buildingOffMarketSection(p, slug, name);

  let gallerySection = '';
  if (imgs.length === 1) {
    gallerySection =
      '<section class="section" id="gallery"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">Photography</div>' +
      '<h2 class="section-title">The <em>building</em></h2></div>' +
      '<div class="gallery" style="grid-template-columns:1fr;">' +
      '<div class="gallery-item" style="aspect-ratio:16/9;"><img src="' + esc(imgs[0].url) + '" alt="' + esc(imgs[0].alt || imgs[0].caption || p.name) + '" loading="lazy"></div>' +
      '</div></div></section>';
  } else if (imgs.length > 1) {
    const items = imgs.map(function (im, i) {
      return '<div class="gallery-item' + (i === 0 ? ' main' : '') + '"><img src="' + esc(im.url) + '" alt="' + esc(im.alt || im.caption || p.name) + '" loading="lazy"></div>';
    }).join('');
    gallerySection =
      '<section class="section" id="gallery"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">Photography</div>' +
      '<h2 class="section-title">The <em>building</em></h2>' +
      '<p class="section-sub">A visual survey of ' + name + '.</p></div>' +
      '<div class="gallery">' + items + '</div></div></section>';
  }

  /* ABOUT */
  let aboutBody;
  if (p.description && String(p.description).trim()) {
    aboutBody = '<div class="prose">' + paragraphs(p.description) + '</div>';
  } else {
    const bits = [];
    bits.push(p.name +
      ' is a ' + (p.unit_count != null ? intc(p.unit_count) + '-' + countWord + ' ' : '') +
      propertyKind +
      (hood ? ' in ' + p.neighborhood + ', ' + mkRegion : ' in ' + mkRegion) +
      (p.year_built != null ? ', built in ' + p.year_built : '') + '.');
    if (psf != null) bits.push('In the 12 months to ' + fmtDay(st.as_of) + ', ' + countWord + 's here traded at a median of ' + money(psf) + ' per square foot across ' + intc(st.sold_12mo) + ' recorded sales.');
    else if (st.sold_12mo != null && st.as_of) bits.push(intc(st.sold_12mo) + ' recorded sale' + (Number(st.sold_12mo) === 1 ? '' : 's') + ' in the 12 months to ' + fmtDay(st.as_of) + (Number(st.sold_12mo) > 0 ? ', too few for a median' : '') + '.');
    aboutBody = '<div class="prose">' + (bf ? '<p>' + esc(bf.text) + '</p>' : '') + '<p>' + esc(bits.join(' ')) + '</p>' +
      (bf && bf.sister ? '<p><a href="/building/' + bf.sister[0] + '">' + esc(bf.sister[1]) + ' \u2192</a></p>' : '') + '</div>';
  }
  const facts = [];
  if (bf && bf.aka) facts.push(['Also called', esc(bf.aka)]);
  if (hood)                 facts.push(['Neighborhood', hood]);
  facts.push(['Property type', isTownhomes ? 'Townhome' : 'Condo']);
  if (p.year_built != null) facts.push(['Built', String(p.year_built)]);
  if (p.unit_count != null) facts.push([countWordPl, intc(p.unit_count)]);
  if (bf) [['Stories', bf.stories], ['Architect', bf.architect], ['Developer', bf.developer], ['Interiors', bf.interiors]]
    .forEach(function (f) { if (f[1]) facts.push([f[0], esc(f[1])]); });
  const factSources = bf ? '<p class="rs-note" style="margin-top:18px">Building details from ' + bf.sources.map(function (s) {
    return '<a href="' + esc(s[1]) + '" rel="noopener" target="_blank" style="color:#C2410C">' + esc(s[0]) + '</a>'; }).join(' and ') + '. Unit counts and sales are from our own record.</p>' : '';
  const factGrid ='<div class="fact-grid" style="margin-top:40px;">' +
    facts.map(function (f) { return '<div class="fact"><div class="fact-label">' + f[0] + '</div><div class="fact-val">' + f[1] + '</div></div>'; }).join('') +
    '</div>';
  const aboutSection =
    '<section class="section" id="about"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">About</div>' +
    '<h2 class="section-title">About <em>' + name + '</em></h2></div>' +
    aboutBody + factGrid + factSources + '</div></section>';

  /* AMENITIES */
  let feats = Array.isArray(p.features) ? p.features.filter(Boolean) : [];
  if (!feats.length && bf) feats = bf.amenities;
  let amenitiesSection = '';
  if (feats.length) {
    const chips = feats.map(function (f) { return '<span class="amenity-chip">' + esc(f) + '</span>'; }).join('');
    amenitiesSection =
      '<section class="section" id="amenities"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">What\u2019s inside</div>' +
      '<h2 class="section-title">Interior &amp; <em>amenities</em></h2></div>' +
      '<div class="amenity-chips">' + chips + '</div></div></section>';
  }

  /* DOSSIER */
  function card(label, val, sub, peri) {
    return '<div class="dossier-card">' +
      '<div class="dossier-metric-label">' + label + '</div>' +
      '<div class="dossier-metric-val' + (peri ? ' peri' : '') + '">' + val + '</div>' +
      '<div class="dossier-metric-sub">' + sub + '</div></div>';
  }
  const dcards = [];
  const win12 = st.as_of ? '12 months to ' + fmtDay(st.as_of) : 'last 12 months';
  if (psf != null)      dcards.push(card('Median $/sf', money(psf), 'Per square foot \u00b7 ' + intc(st.sold_12mo) + ' sales, ' + win12, true));
  if (medPrice != null) dcards.push(card('Median price', money(medPrice), intc(st.sold_12mo) + ' sales, ' + win12));
  if (st.sold_12mo != null) dcards.push(card('Sold (12\u202fmo)', intc(st.sold_12mo), 'Recorded sales, ' + win12 + (psf == null && Number(st.sold_12mo) > 0 ? ' \u00b7 too few for a median' : '')));
  const ls = st.last_sale;
  if (ls && ls.price != null) dcards.push(card('Last sale', money(ls.price), (ls.unit ? 'Unit ' + esc(ls.unit) + ' \u00b7 ' : '') + fmtDate(ls.date)));
  if (p.unit_count != null) dcards.push(card(countCardLabel, intc(p.unit_count), tierLabel(p.unit_count, layout)));
  if (p.year_built != null) dcards.push(card('Built', String(p.year_built), (p.floors ? p.floors + ' floors \u00b7 ' : '') + (decade(p.year_built) || '')));
  const cmpRows = [];
  if (hood && st.psf_vs_hood_pct != null && st.median_psf_hood != null) {
    const dH = Number(st.psf_vs_hood_pct);
    cmpRows.push('<div class="psf-compare-row"><span>vs ' + hood + ' median (' + money(st.median_psf_hood) + '/sf)</span><span class="' + (dH >= 0 ? 'up' : 'dn') + '">' + (dH >= 0 ? '+' : '') + dH + '%</span></div>');
  }
  if (st.psf_vs_city_pct != null && st.median_psf_city != null) {
    const dC = Number(st.psf_vs_city_pct);
    cmpRows.push('<div class="psf-compare-row"><span>vs ' + mkRegion + ' median (' + money(st.median_psf_city) + '/sf)</span><span class="' + (dC >= 0 ? 'up' : 'dn') + '">' + (dC >= 0 ? '+' : '') + dC + '%</span></div>');
  }
  const psfCompare = cmpRows.length ? '<div class="psf-compare">' + cmpRows.join('') + '</div>' : '';

  let dossierSection = '';
  if (dcards.length) {
    dossierSection =
      '<section class="dossier-section" id="dossier"><div class="wrap">' +
      '<div class="dossier-head"><div class="dossier-kicker">The Dossier</div>' +
      '<h2 class="dossier-title">' + name + ', ' + dossierTitleSuffix + '</h2></div>' +
      '<div class="dossier-grid">' + dcards.join('') + '</div>' +
      psfCompare +
      '<div class="dossier-enhanced-cta">' +
      '<h4>Sign in to see the <em style="color:#C2410C;">full dossier</em></h4>' +
      '<p>' + enhancedCtaCopy + '</p>' +
      '<a class="btn-primary" href="#signup" data-cm-auth="signup" data-cm-cta="unlock-enhanced-data">Unlock enhanced data \u2192</a></div>' +
      '<div class="cm-inline-cta" style="margin-top:32px;text-align:center;">' +
      '<a href="#offer" data-cm-offer-trigger data-building-slug="' + slug + '" class="cm-inline-cta-link" style="display:inline-flex;align-items:center;gap:8px;color:#8f5d1c;font-family:var(--cm-ff-mono, \'JetBrains Mono\', monospace);font-size:12px;letter-spacing:0.06em;text-transform:uppercase;text-decoration:none;padding:10px 20px;border:1px solid rgba(212, 165, 116, 0.4);border-radius:999px;transition:all 150ms ease;">See a number worth acting on? Make an offer \u2192</a></div>' +
      '</div></section>';
  }

  /* MARKET (new — placeholder hydrated by cm-market.js) */
  const marketSection =
    '<section class="section" id="market"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">Market analysis</div>' +
    '<h2 class="section-title">How <em>' + name + '</em> compares</h2>' +
    '<p class="section-sub">Trailing-12-month performance against the half-mile surroundings and the broader market, plus quarter-by-quarter $/ft\u00b2 history.</p>' +
    (p.review && p.review.slug ? '<p class="section-sub" style="margin-top:10px"><a href="/news/' + esc(p.review.slug) + '/" data-cm-cta="building-review" style="color:#C2410C;font-weight:600;text-decoration:none;border-bottom:1px solid rgba(194,65,12,.3)">Read the full ' + esc(name) + ' market report on Local News \u2192</a></p>' : '') +
    '</div>' +
    '<div id="cm-market-root"></div>' +
    '</div></section>';

  /* COMPARE (peer ranking, unchanged) */
  const peers = Array.isArray(p.peers) ? p.peers.filter(function (x) { return x && x.median_psf != null; }) : [];
  let compareSection = '';
  if (peers.length) {
    const crows = peers.map(function (pe) {
      return { slug: pe.slug, name: pe.name, psf: Number(pe.median_psf), units: pe.unit_count, year: pe.year_built, self: false };
    });
    if (psf != null) crows.push({ slug: p.slug, name: p.name, psf: psf, units: p.unit_count, year: p.year_built, self: true });
    crows.sort(function (a, b) { return b.psf - a.psf; });
    const crowHtml = crows.map(function (r) {
      const meta = (r.units != null ? intc(r.units) + ' units' : '') + (r.year != null ? ((r.units != null ? ' \u00b7 ' : '') + r.year) : '');
      const nameCell = '<div class="nb-name">' + esc(r.name) + (r.self ? '<span class="nb-badge">This building</span>' : '') + '</div>';
      const metaCell = '<div class="nb-meta" style="font-size:13px;color:#5d6575;font-family:var(--ff-mono);letter-spacing:0.02em;">' + meta + '</div>';
      const psfCell  = '<div class="nb-psf">' + money(r.psf) + ' <span class="nb-unit">/sf</span></div>';
      return r.self
        ? '<div class="nb-row nb-row--self">' + nameCell + metaCell + psfCell + '</div>'
        : '<a class="nb-row" href="/building/' + esc(r.slug) + '">' + nameCell + metaCell + psfCell + '</a>';
    }).join('');
    compareSection =
      '<section class="section" id="compare"><div class="wrap">' +
      '<div class="section-head"><div class="section-kicker">How it compares</div>' +
      '<h2 class="section-title">' + (hood ? hood : 'The neighborhood') + ', by <em>$/sf</em></h2>' +
      '<p class="section-sub">Median price per square foot across ' + (hood ? hood : 'nearby') + ' buildings \u2014 last 12 months of closed sales. ' + name + ' is highlighted.</p></div>' +
      '<div class="nb-grid">' + crowHtml + '</div></div></section>';
  }

  /* MORTGAGE */
  const defPrice = (medPrice != null) ? medPrice : 950000;
  const defPriceFmt = Number(defPrice).toLocaleString('en-US');
  const sliderVal = Math.min(Math.max(defPrice, 500000), 10000000);
  const mortgageSection =
    '<section class="section" id="mortgage"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">Run the numbers</div>' +
    '<h2 class="section-title">Mortgage <em>calculator</em></h2>' +
    '<p class="section-sub">Back-of-envelope monthly cost for a purchase at ' + name + '. Defaults use the building\u2019s recent median price and conservative market assumptions.</p></div>' +
    '<div class="mortgage-grid"><div class="mortgage-inputs">' +
    '<div class="mort-field full"><div class="mort-field-label">Purchase price</div>' +
    '<div class="mort-field-val"><span class="prefix">$</span><input id="m-price" type="text" value="' + defPriceFmt + '" inputmode="numeric"></div>' +
    '<input type="range" class="mort-slider" id="m-price-slider" min="500000" max="10000000" step="50000" value="' + sliderVal + '"></div>' +
    '<div class="mort-field"><div class="mort-field-label">Down payment</div><div class="mort-field-val"><input id="m-down" type="text" value="20" inputmode="decimal"><span class="suffix">%</span></div></div>' +
    '<div class="mort-field"><div class="mort-field-label">Interest rate</div><div class="mort-field-val"><input id="m-rate" type="text" value="7.1" inputmode="decimal"><span class="suffix">%</span></div></div>' +
    '<div class="mort-field"><div class="mort-field-label">Term</div><div class="mort-field-val"><input id="m-term" type="text" value="30" inputmode="numeric"><span class="suffix">yrs</span></div></div>' +
    '<div class="mort-field"><div class="mort-field-label">Est. HOA</div><div class="mort-field-val"><span class="prefix">$</span><input id="m-hoa" type="text" value="1,400" inputmode="numeric"><span class="suffix">/mo</span></div></div>' +
    '</div><div class="mort-result"><div class="mort-result-label">Est. monthly</div>' +
    '<div class="mort-result-val" id="m-total">$\u2014</div><div class="mort-result-sub">Principal + interest + HOA</div>' +
    '<div class="mort-breakdown">' +
    '<div class="mort-breakdown-row"><span>Principal &amp; interest</span><span class="v" id="m-pi">$\u2014</span></div>' +
    '<div class="mort-breakdown-row"><span>Est. property tax</span><span class="v" id="m-tax">$\u2014</span></div>' +
    '<div class="mort-breakdown-row"><span>HOA</span><span class="v" id="m-hoa-out">$\u2014</span></div>' +
    '<div class="mort-breakdown-row"><span>Down payment</span><span class="v" id="m-down-out">$\u2014</span></div>' +
    '<div class="mort-breakdown-row"><span>Loan amount</span><span class="v" id="m-loan">$\u2014</span></div>' +
    '</div></div></div>' +
    '<div style="margin-top:32px;text-align:center;padding-top:28px;border-top:1px solid var(--cm-rule, rgba(34,38,47,0.112));">' +
    '<p style="color:var(--cm-ivory-dim, #5d6575);font-size:14px;margin-bottom:14px;">Numbers add up?</p>' +
    '<a href="#offer" id="mortgage-offer-cta" data-cm-offer-trigger data-building-slug="' + slug + '" data-suggested-price="' + defPrice + '" style="display:inline-flex;align-items:center;gap:8px;background:#c2410c;color:#ffffff;padding:13px 26px;border-radius:999px;font-family:inherit;font-size:14px;font-weight:500;text-decoration:none;transition:transform 150ms ease;">Make this offer \u00b7 <span id="mortgage-offer-amt">$' + defPriceFmt + '</span> \u2192</a></div>' +
    '<script>' + MORT_SYNC + '</script>' +
    '</div></section>';

  /* OFFER */
  const offerSection =
    '<section class="section" id="offer"><div class="wrap">' +
    '<div class="section-head"><div class="section-kicker">Every unit is for sale</div>' +
    '<h2 class="section-title">Buy at or sell at <em>' + name + '</em></h2>' +
    '<p class="section-sub">You don\u2019t need a unit to be listed to make a move. Submit an offer on any unit in the building, or name a price your own unit would sell for.</p></div>' +
    '<div class="offer-panel">' +
    '<div class="offer-option"><h3>Buy \u2014 submit an offer</h3>' +
    '<p>Name the unit, the price, and your terms. We route it to the owner through standard channels and track the response in your dashboard.</p>' +
    '<a class="btn-primary" data-cm-offer-trigger data-building-slug="' + slug + '" style="cursor:pointer;">Make an offer \u2192</a></div>' +
    '<div class="offer-option"><h3>Sell \u2014 name your price</h3>' +
    '<p>Set a Make-Me-Move number, not a listing. Keep living in your unit. We notify you only when a buyer\u2019s offer matches your number.</p>' +
    '<a class="btn-ghost" data-cm-cta="set-your-price" href="/owner-signup/?address=' + encodeURIComponent(p.address || '') + '">Set your price \u2192</a></div></div>' +
    '<p style="margin-top:24px;font-size:13px;color:#5d6575;">All offers require a free account. <a href="#signin" data-cm-auth="login" style="color:#C2410C;">Already have one? Sign in.</a></p>' +
    '</div></section>';

  /* The section menu lives under the masthead now (buildingPageNav, below): it is built from
     the sections that actually rendered, so it needs the finished page. */

  /* SEO */
  const seo = p.seo || {};
  /* "off market <building>" (Tim, 20 Nov 2026: a buyer found us searching off-market in The Crescent; "complete building
     by building version"). Every building's title, description, an FAQ with its FAQPage markup, and the off-market
     section's kicker carry "off-market condos at <Building>". Counts only when there is one; never a zero. */
  const omN = (Array.isArray(p.coming_soon) ? p.coming_soon.length : 0) +
    ((p.exchange && Array.isArray(p.exchange.listings)) ? p.exchange.listings.length : 0) + Math.max(0, Number((p.omPub || {}).mmm || 0));
  /* "<Building> condos for sale" belongs to this page (10 Dec 2026). Search Console showed 2,383 of 2,390 buildings
     falling back to "<Building> \u00b7 <brand> \u00b7 Off-Market Condos" (no "for sale" at all) while their own unit pages,
     titled "<Building> condo sale history", took 1,239 impressions and 0 clicks for those searches. The building page
     now leads with the phrase and unit pages lead with their address. buildings.seo_title is no longer used here:
     the 7 rows that set one were "<address> | <brand>", which drops the phrase. */
  const forSale = (isTownhomes ? ' Townhomes' : ' Condos') + ' for Sale';
  /* The Crescent is searched as "Crescent Nob Hill" (24 Dec 2026): that one title leads with it. The other titles changed on
     10 Dec and are left alone while Search Console measures them. */
  const titleName = p.slug === 'the-crescent' ? BUILDING_FACTS['the-crescent'].aka : p.name;
  let seoTitle0 = titleName + forSale + ' & Off-Market \u00b7 ' + mkBrand;
  if (seoTitle0.length > 70) seoTitle0 = titleName + forSale + ' & Off-Market';
  if (seoTitle0.length > 70) seoTitle0 = titleName + forSale;
  const title = esc(seoTitle0);
  const descPlain = (seo.description ? seo.description.replace(/\s*$/, '') + ' Off-market units at ' + p.name + ' for members of The ' + mkRegion + ' List.' : '') ||
    (p.name + ' \u2014 ' + (p.unit_count != null ? intc(p.unit_count) + ' ' + countWord + 's' : (isTownhomes ? 'townhomes' : 'condominiums')) +
      (hood ? ' in ' + p.neighborhood + ', ' + mkRegion : ' in ' + mkRegion) +
      (p.year_built != null ? ', built ' + p.year_built : '') +
      '. Sales, $/ft, owner tenure, and live offer activity.');
  /* floor plans (27 Nov 2026): named in the description when the section renders */
  const desc = esc(descPlain + ((p.floorplans && Array.isArray(p.floorplans.by_beds) && p.floorplans.by_beds.length) ? ' Floor plans and unit mix from recorded sales.' : ''));
  const ogImg = seo.og_image ? '<meta property="og:image" content="' + esc(seo.og_image) + '">' : '';
  const canonical = esc(p.canonical_url || ('https://www.' + mkDomain + '/building/' + p.slug));
  /* Visible breadcrumb matching the BreadcrumbList (S25): brand > Neighborhoods > hood > building
     where the market has neighbourhood pages; brand > building where it does not. */
  const conf = mkConf(mkTag);
  const hoodHref = (conf.hubPages && p.neighborhood) ? '/neighborhood/' + hoodSlug(p.neighborhood) : '';
  const crumbHtml = '<nav class="bc" aria-label="Breadcrumb"><a href="/">' + esc(mkBrand) + '</a>' +
    (hoodHref ? '<span class="sep">\u203a</span><a href="/neighborhoods">Neighborhoods</a><span class="sep">\u203a</span><a href="' + hoodHref + '">' + hood + '</a>' : '') +
    '<span class="sep">\u203a</span><span aria-current="page">' + name + '</span></nav>';
  const newsArr = Array.isArray(p.news) ? p.news : [];
  const pair = CROSS_MARKET_LINKS[p.slug];
  const newsAndPairs = (newsArr.length || pair)
    ? '<section class="section" id="news"><div class="wrap"><div class="section-head"><div class="section-kicker">Elsewhere</div>' +
      '<h2 class="section-title">More on <em>' + name + '</em></h2></div><ul class="rs-note" style="font-size:15px;line-height:1.9;padding-left:18px">' +
      newsArr.map(function (a) { return '<li><a href="/news/' + esc(a.slug) + '/" style="color:#C2410C;font-weight:600;text-decoration:none">' + esc(a.headline) + '</a> \u00b7 ' + esc(fmtDay(a.published_at)) + '</li>'; }).join('') +
      (pair ? '<li><a href="https://campbellrealestatemarket.com/community/' + pair + '/" style="color:#C2410C;font-weight:600;text-decoration:none">' + name + ' on the Campbell Real Estate Market \u2192</a> every home and recorded sale in the community</li>' : '') +
      '</ul></div></section>\n'
    : '';
  const moreLinks = conf.hubPages
    ? '<div class="wrap"><p class="more-links">' + (hoodHref ? '<a href="' + hoodHref + '">More condos in ' + hood + ' \u2192</a>' : '') +
      '<a href="/san-francisco-condo-rankings">Building rankings</a><a href="/san-francisco-condo-market-stats">Market stats</a><a href="/market-reports/">Market reports</a><a href="/san-francisco-condos">All buildings</a></p></div>\n'
    : '';
  let ldObj = p.json_ld ? JSON.parse(JSON.stringify(p.json_ld)) : null;
  if (ldObj && Array.isArray(ldObj['@graph'])) {
    if (bf) ldObj['@graph'].forEach(function (g) {
      if (!g || g['@type'] !== 'ApartmentComplex') return;
      if (bf.aka && !bf.sister) g.alternateName = bf.aka;
      g.amenityFeature = bf.amenities.map(function (x) { return { '@type': 'LocationFeatureSpecification', name: x, value: true }; });
    });
    if (!conf.hubPages) {
      ldObj['@graph'].forEach(function (g) {
        if (g && g['@type'] === 'BreadcrumbList') g.itemListElement = [
          { '@type': 'ListItem', position: 1, name: mkBrand, item: 'https://www.' + mkDomain + '/' },
          { '@type': 'ListItem', position: 2, name: p.name, item: 'https://www.' + mkDomain + '/building/' + p.slug }];
      });
    }
    /* The recorded-sales table as a Dataset whose description is the sentence on the page (S22). */
    if (Array.isArray(p.recorded_sales) && p.recorded_sales.length && p.recorded_sales_since) {
      const cUrl = p.canonical_url || ('https://www.' + mkDomain + '/building/' + p.slug);
      ldObj['@graph'].push({ '@type': 'Dataset', '@id': cUrl + '#sales', url: cUrl + '#sales',
        name: 'Recorded condo sales at ' + p.name + ', ' + (p.city || mkRegion),
        description: buildingSalesSentence(p) + ' One row per recorded sale (date, unit, price, square feet, price per square foot), from county records and the MLS; below-market-rate sales are listed and left out of every figure.',
        temporalCoverage: String(p.recorded_sales_since).slice(0, 10) + '/' + String(p.recorded_sales_last || (p.stats || {}).as_of || '').slice(0, 10),
        variableMeasured: ['Sale price', 'Price per square foot', 'Days on market'],
        spatialCoverage: { '@type': 'Place', name: p.name, address: { '@type': 'PostalAddress', streetAddress: p.street || p.address, addressLocality: p.city || mkRegion, addressRegion: 'CA', addressCountry: 'US' } },
        creator: { '@type': 'Organization', name: 'McMullen Properties LLC' },
        isAccessibleForFree: true, license: dataLicense(cUrl),
        dateModified: String(p.recorded_sales_last || (p.stats || {}).as_of || '').slice(0, 10) });
    }
  }
  /* Off-market questions about this building, answered on the page and marked up as FAQPage (20 Nov 2026). */
  const omList = 'The ' + mkRegion + ' List';
  const omParts = [];
  { const csN = Array.isArray(p.coming_soon) ? p.coming_soon.length : 0, exN = (p.exchange && Array.isArray(p.exchange.listings)) ? p.exchange.listings.length : 0, mmN = Math.max(0, Number((p.omPub || {}).mmm || 0));
    if (csN) omParts.push(csN === 1 ? 'one Exclusive Deal' : intc(csN) + ' Exclusive Deals');
    if (exN) omParts.push(exN === 1 ? 'one rented unit on The Exchange' : intc(exN) + ' rented units on The Exchange');
    if (mmN) omParts.push(mmN === 1 ? 'one owner\u2019s private price' : intc(mmN) + ' owners\u2019 private prices'); }
  const omJoin = (xs) => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
  const unitsTxt = p.unit_count != null && Number(p.unit_count) > 0 ? intc(p.unit_count) + ' ' + countWord + 's' : countWord + 's';
  const salesTxt = buildingSalesSentence(p).replace(/\s*Median time on market:[\s\S]*$/, '').trim();
  const revAsOf = (p.disclosure && p.disclosure.has_review && p.disclosure.latest_as_of)
    ? new Date(String(p.disclosure.latest_as_of) + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
  const omFaq = [
    ['Are there off-market condos at ' + p.name + '?', omN
      ? 'Yes. Today ' + p.name + ' has ' + omJoin(omParts) + '. Members of ' + omList + ' see the unit, price and photos of each. Membership is free and needs only an email.'
      : 'Off-market ' + countWord + 's at ' + p.name + ' appear on ' + omList + ' when an owner names a private price, offers a rented ' + countWord + ' on The Exchange, or a ' + countWord + ' comes to market privately. Members of ' + omList + ' who watch ' + p.name + ' from their account hear when one does. Membership is free.'],
    ['How do I buy an off-market condo at ' + p.name + '?', 'Join ' + omList + ' and watch ' + p.name + '. You can also write an offer on any of its ' + unitsTxt + ', listed or not: Tim McMullen, a licensed broker, delivers it to the owner of record, and nothing is sent until you have read it.'],
    ['Can I sell a condo at ' + p.name + ' off-market?', 'Yes. Name the price that would make you move, privately: no listing, no open house, and your name is never shown. Members of ' + omList + ' who watch ' + p.name + ' can be told, and can send you a written offer through Tim.'],
    salesTxt ? ['What have condos at ' + p.name + ' sold for?', salesTxt + ' Every recorded sale is listed on this page, unit by unit.'] : null,
    revAsOf ? ['Are the HOA documents for ' + p.name + ' on file?', 'Yes. A review of the association\u2019s documents, as of ' + revAsOf + ', is on file. Members can read it before making an offer.'] : null,
    /* floor plans (27 Nov 2026): the unit mix from recorded sales, as the floor-plans section shows it */
    (p.floorplans && Array.isArray(p.floorplans.by_beds) && p.floorplans.by_beds.length)
      ? ['What floor plans does ' + p.name + ' have?', 'From recorded sales, ' + p.floorplans.by_beds.map(function (r) {
          return intc(r.n) + ' ' + (r.beds === 0 ? 'studio' : r.beds + '-bedroom') + ' unit' + (r.n === 1 ? '' : 's') + ' of ' + (r.sf_min === r.sf_max ? intc(r.sf_min) : intc(r.sf_min) + '\u2013' + intc(r.sf_max)) + ' sq ft';
        }).join(', ') + '. The floor plans section on this page breaks them down' + (p.floorplans.stacks ? ' by stack.' : ' by bedroom count.')] : null,
  ].filter(Boolean);
  const omFaqSection = '<section class="section" id="off-market-faq"><div class="wrap"><div class="section-head"><div class="section-kicker">Off-market</div>' +
    '<h2 class="section-title">Off-market condos at <em>' + name + '</em></h2></div>' +
    '<dl class="omfaq">' + omFaq.map(function (q) { return '<dt>' + esc(q[0]) + '</dt><dd>' + esc(q[1]) + '</dd>'; }).join('') + '</dl>' +
    '<p class="omfaq-more"><a href="/off-market/buy/">How to buy an off-market condo in ' + esc(mkRegion) + ' &rarr;</a><a href="/off-market/sell/">How to sell your condo off-market &rarr;</a><a href="/off-market/">' + esc(omList) + '</a></p>' +
    '<style>.omfaq{margin:8px 0 0;max-width:760px}.omfaq dt{font-weight:600;margin:20px 0 4px;color:#1a1f2e;font-size:16px}.omfaq dd{margin:0;color:#5d6575;line-height:1.6;font-size:15px}' +
    '.omfaq-more{display:flex;flex-wrap:wrap;gap:8px 22px;margin-top:22px;font-size:14px}.omfaq-more a{color:#C2410C;font-weight:600;text-decoration:none}</style>' +
    '</div></section>\n';
  const omFaqLd = { '@type': 'FAQPage', mainEntity: omFaq.map(function (q) { return { '@type': 'Question', name: q[0], acceptedAnswer: { '@type': 'Answer', text: q[1] } }; }) };
  if (ldObj && Array.isArray(ldObj['@graph'])) ldObj['@graph'].push(omFaqLd);
  else if (!ldObj) ldObj = { '@context': 'https://schema.org', '@graph': [omFaqLd] };
  const jsonLd = ldObj
    ? '<script type="application/ld+json">' + JSON.stringify(ldObj).replace(/</g, '\\u003c') + '</script>'
    : '';

  /* assemble */
  const pageHtml = '<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
    '<meta charset="UTF-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + title + '</title>\n' +
    '<meta name="description" content="' + desc + '">\n' +
    '<link rel="canonical" href="' + canonical + '">\n' +
    '<meta property="og:type" content="website">\n' +
    '<meta property="og:title" content="' + esc((p.name || '') + ' \u00b7 ' + mkBrand) + '">\n' +
    '<meta property="og:description" content="' + desc + '">\n' +
    '<meta property="og:url" content="' + canonical + '">\n' +
    ogImg + '\n' +
    '<link rel="icon" href="/favicon.svg">\n' +
    '<link rel="preconnect" href="https://fonts.googleapis.com">\n' +
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,700;1,500&family=DM+Sans:wght@300;400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">\n' +
    '<script type="module" src="/assets/cm-auth-nav.js?v=' + NAV_VER + '"></script>\n' +
    '<script src="/assets/cm-track.js?v=' + TRACK_VER + '" defer></script>\n' +
    '<script src="/assets/cm-watch-prompt.js?v=' + TRACK_VER + 'w" defer></script>\n' +
    jsonLd + '\n' +
    '<style>' + CSS + '</style>\n' +
    '<style>' + EXTRA_CSS + '</style>\n' +
    '<style>' +
    '.al-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:20px}' +
    '.al-card{display:block;background:rgba(34,38,47,0.03);border:1px solid rgba(34,38,47,0.084);border-radius:14px;overflow:hidden;text-decoration:none;transition:border-color .15s,transform .15s}' +
    '.al-card:hover{border-color:rgba(34,38,47,0.28);transform:translateY(-2px)}' +
    '.al-card-img{width:100%;height:170px;object-fit:cover;display:block;background:rgba(34,38,47,0.048)}' +
    '.al-card-img--ph{display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,rgba(34,38,47,0.06),rgba(34,38,47,0.02))}' +
    '.al-card-body{padding:14px 16px 16px}' +
    '.al-card-price{font-family:\"Playfair Display\",Georgia,serif;font-size:21px;color:#22262f;font-weight:700}' +
    '.al-card-unit{font-size:12px;color:#C2410C;margin-top:3px;letter-spacing:.04em}' +
    '.al-card-spec{font-size:12px;color:#5d6575;margin-top:8px}' +
    '</style>\n' + RS_CSS + '\n' +
    '</head>\n<body>\n\n' +
    '<header class="masthead"><div class="wrap"><div class="masthead-row">' +
    '<a href="/" class="wordmark">Condo <em>Market</em> \u00b7 ' + mkTag + '</a>' +
    '<nav class="nav-meta">' +
    '<a href="/#atlas">Buildings</a><a href="/intelligence/">Intelligence</a>' +
    '<a href="/market-reports/">Reports</a><a href="/how-it-works/">How it works</a>' +
    '<a href="#signin" data-cm-auth="login" class="signin-btn">Sign in</a>' +
    '</nav></div></div></header>\n' +
    '<!--cm-bnav-->\n' +
    '<div class="wrap">' + crumbHtml + '</div>\n\n' +
    '<main>\n' +
    '<section class="hero"><div class="wrap"><div class="hero-head"><div>' +
    (hood ? '<div class="hero-kicker">' + hood + '</div>' : '') +
    '<h1>' + name + '<em>.</em></h1>' +
    (addr ? '<div class="hero-addr">' + addr + (bf && bf.aka ? ' \u00b7 ' + (bf.sister ? 'part of ' : 'also called ') + esc(bf.aka) : '') + '</div>' : '') +
    heroStats +
    heroCta +
    '</div><div class="hero-img-wrap">' +
    (hood ? '<span class="hero-badge">' + hood + '</span>' : '') +
    heroMedia +
    '</div></div></div></section>\n' +
    reportBand +
    offMarketSection +
    activeSection +
    gallerySection +
    aboutSection +
    amenitiesSection +
    dossierSection +
    floorPlansSection(p) +
    recordedSalesSection(p) +
    unitsIndexSection(p) +
    omFaqSection +
    newsAndPairs +
    marketSection +
    compareSection +
    moreLinks +
    mortgageSection +
    offerSection +
    leadToolsSection(slug, name, mk) +
    '</main>\n\n' +
    CM_FOOTER(p.footerData) +
    '<script>' + MORT_CALC + '</script>\n' +
    '<script>var SB_URL=' + JSON.stringify(SUPABASE_URL)
      + ',SB_KEY=' + JSON.stringify(SUPABASE_ANON_KEY) + ';</script>\n' +
    '<script>' + WATCH_JS + '</script>\n' +
    '<script type="module" src="/assets/cm-actions.js"></script>\n' +
    '<script type="module" src="/assets/cm-offer-modal.js?v=4"></script>\n' +
    '<script type="module" src="/assets/cm-dossier.js?v=4"></script>\n' +
    '<script type="module" src="/assets/cm-market.js"></script>\n' +
    '<script src="/assets/cm-offmarket.js?v=' + OM_VER + '"></script>\n' +
    '</body>\n</html>';
  return pageHtml.replace('<!--cm-bnav-->', buildingPageNav(pageHtml));
}

/* additive styles */
/* Watch this building — client half.

   Anon RPC, no account, no confirmation step. Returns the live watcher count
   so the press is rewarded immediately: "you and 4 others" is both the value
   to the person and the thing that makes the next visitor more likely to
   press it.

   The visitor token is passed when cm-track.js has set one, which stitches
   this action to everything else that visitor did — including the browsing
   they had already done before deciding to watch. */
const WATCH_JS = `
(function () {
  var box = document.getElementById('watchBox');
  if (!box) return;
  var input = document.getElementById('watchEmail');
  var btn   = document.getElementById('watchGo');
  var msg   = document.getElementById('watchMsg');
  var slug  = box.getAttribute('data-slug') || (location.pathname.split('/')[2] || '');

  function tok() {
    try { return localStorage.getItem('cm_visitor_token') || null; } catch (e) { return null; }
  }
  function say(t, bad) {
    msg.textContent = t;
    msg.className = 'watch-msg' + (bad ? ' bad' : '');
  }

  async function go() {
    var email = (input.value || '').trim();
    if (!email || email.indexOf('@') < 1) { say('Please add an email address.', true); return; }
    btn.disabled = true; say('Saving\u2026');
    try {
      var r = await fetch(SB_URL + '/rest/v1/rpc/watch_building', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: SB_KEY,
                   Authorization: 'Bearer ' + SB_KEY },
        body: JSON.stringify({ p_building_slug: slug, p_email: email,
                               p_visitor_token: tok(), p_source: 'building_page' })
      });
      var d = await r.json();
      if (!d || d.ok !== true) {
        say(d && d.error === 'email_invalid'
              ? 'That address does not look right.'
              : 'That did not save. Try again in a moment.', true);
        btn.disabled = false;
        return;
      }
      box.classList.add('done');
      var n = Number(d.watchers || 0);
      /* Never name the other people, and never imply anything about demand
         below the point where the number means something. */
      say(n > 1
        ? 'Done. You and ' + (n - 1) + (n === 2 ? ' other person are' : ' others are')
          + ' watching this building. Nothing else needed.'
        : 'Done. You will hear from us when something happens here.');
      if (window.cmTrack) window.cmTrack('watchlist_add', { building_slug: slug });
    } catch (e) {
      say('That did not save. Try again in a moment.', true);
      btn.disabled = false;
    }
  }

  btn.addEventListener('click', go);
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
})();
`;

const EXTRA_CSS =
  '.nb-meta{font-size:13px;color:#5d6575;font-family:var(--ff-mono);}' +
  '.nb-row--self{background:rgba(34,38,47,0.042);padding-left:12px;padding-right:12px;}' +
  '.nb-row--self::after{content:"";opacity:0;}' +
  '.nb-badge{display:inline-block;margin-left:10px;font-family:var(--ff-mono);font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:#ffffff;background:#9fb4d8;padding:2px 8px;border-radius:999px;vertical-align:middle;}' +
  '.hero-img--ph{position:absolute;inset:0;width:100%;height:100%;' +
  'background:radial-gradient(120% 90% at 30% 15%,rgba(194,65,12,0.08),transparent 58%),' +
  'linear-gradient(165deg,#ffffff 0%,#eef1f6 58%,#e0e5ed 100%);}' +
  '.hero-img--ph::after{content:"";position:absolute;left:50%;bottom:0;transform:translateX(-50%);' +
  'width:74%;height:64%;opacity:.5;background-repeat:no-repeat;background-position:center bottom;background-size:contain;' +
  'background-image:url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 300 200\'%3E%3Cg fill=\'%239fb4d8\'%3E%3Crect x=\'66\' y=\'70\' width=\'40\' height=\'130\'/%3E%3Crect x=\'116\' y=\'40\' width=\'52\' height=\'160\'/%3E%3Crect x=\'178\' y=\'86\' width=\'34\' height=\'114\'/%3E%3C/g%3E%3Cg fill=\'%230f131d\'%3E%3Crect x=\'74\' y=\'82\' width=\'8\' height=\'10\'/%3E%3Crect x=\'90\' y=\'82\' width=\'8\' height=\'10\'/%3E%3Crect x=\'74\' y=\'102\' width=\'8\' height=\'10\'/%3E%3Crect x=\'90\' y=\'102\' width=\'8\' height=\'10\'/%3E%3Crect x=\'126\' y=\'54\' width=\'9\' height=\'11\'/%3E%3Crect x=\'144\' y=\'54\' width=\'9\' height=\'11\'/%3E%3Crect x=\'126\' y=\'76\' width=\'9\' height=\'11\'/%3E%3Crect x=\'144\' y=\'76\' width=\'9\' height=\'11\'/%3E%3Crect x=\'126\' y=\'98\' width=\'9\' height=\'11\'/%3E%3Crect x=\'144\' y=\'98\' width=\'9\' height=\'11\'/%3E%3Crect x=\'186\' y=\'98\' width=\'7\' height=\'9\'/%3E%3Crect x=\'199\' y=\'98\' width=\'7\' height=\'9\'/%3E%3C/g%3E%3C/svg%3E");}';

const CSS = `
  :root {
    --cm-navy: #ffffff;
    --cm-navy-deep: #f5f7fa;
    --cm-peri: #C2410C;
    --cm-peri-dim: #5d6575;
    --cm-ivory: #22262f;
    --cm-ivory-dim: #5d6575;
    --cm-ivory-faint: rgba(26,31,46,.45);
    --cm-rule: #e0e5ed;
    --cm-accent: #d4a574;
    --cm-gain: #2f6b40;
    --cm-loss: #b4532a;
    --ff-display: 'Playfair Display', Georgia, serif;
    --ff-body: 'DM Sans', -apple-system, sans-serif;
    --ff-mono: 'JetBrains Mono', ui-monospace, monospace;
    --page-max: 1280px;
    --gutter: clamp(20px, 4vw, 56px);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html { scroll-behavior: smooth; }
  body {
    background: #f5f7fa; color: #22262f;
    font-family: var(--ff-body); font-weight: 300;
    font-size: 16px; line-height: 1.55;
    -webkit-font-smoothing: antialiased;
    min-height: 100vh;
  }
  body::before {
    content: ''; position: fixed; inset: 0;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 0.035 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
    pointer-events: none; z-index: 1; mix-blend-mode: overlay;
  }
  main { position: relative; z-index: 2; }
  a { color: inherit; text-decoration: none; }
  .wrap { max-width: var(--page-max); margin: 0 auto; padding: 0 var(--gutter); }
  .masthead { padding: 22px 0; border-bottom: 1px solid rgba(232, 227, 216, 0.14); position: relative; }
  .cm-burger { display: none; }
  .masthead-row { display: flex; align-items: baseline; justify-content: space-between; gap: 24px; flex-wrap: wrap; }
  .wordmark { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 22px; color: #e8e3d8; text-decoration: none; }
  .wordmark em { color: #e85d2a; }
  /* flex-wrap is the fix. Six items at 11px with 22px gaps measure ~520px;
     a nowrap flex row cannot shrink below its content, so on a 380px phone it
     pushed the document 140px wider than the viewport and the whole page
     scrolled sideways. .masthead-row already wrapped - the nav inside it did
     not, so wrapping the outer row achieved nothing. */
  .nav-meta { font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: rgba(232, 227, 216, 0.64); display: flex; flex-wrap: wrap; gap: 22px; align-items: center; min-width: 0; justify-content: flex-end; }
  .nav-meta a { color: rgba(232, 227, 216, 0.64); text-decoration: none; transition: color 0.15s; }
  .nav-meta a:hover { color: #e8e3d8; }
  .signin-btn { color: #e8e3d8 !important; border: 1px solid rgba(232, 227, 216, 0.14); padding: 7px 14px; border-radius: 999px; }
  .signin-btn:hover { border-color: #9fb4d8; color: #e85d2a !important; }
  @media (max-width: 720px) {
    .masthead { padding: 16px 0; }
    .masthead-row { align-items: center; gap: 12px; }
    .wordmark { font-size: 19px; }
    .nav-meta { gap: 14px; row-gap: 10px; justify-content: flex-start; width: 100%; }

    /* Collapsed: wordmark, the auth pill, and the burger. One row. */
    .cm-burger {
      display: inline-flex; align-items: center; justify-content: center;
      width: 38px; height: 38px; flex: 0 0 auto; padding: 0;
      background: transparent; border: 1px solid rgba(232, 227, 216, 0.14); border-radius: 10px;
      color: #e8e3d8; font-size: 16px; line-height: 1; cursor: pointer;
    }
    .masthead-row.cm-nav-collapsed { flex-wrap: nowrap; gap: 10px; }
    .masthead-row.cm-nav-collapsed .wordmark {
      flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
    }
    .masthead-row.cm-nav-collapsed .nav-meta {
      flex: 0 0 auto; width: auto; gap: 10px; justify-content: flex-end;
    }
    /* Selector, not DOM surgery — the Save button is injected after load. */
    .masthead-row.cm-nav-collapsed .nav-meta > *:not(.signin-btn) { display: none; }

    .masthead-row.cm-nav-collapsed.is-open .nav-meta {
      position: absolute; top: 100%; left: 0; right: 0; z-index: 80;
      flex-direction: column; align-items: stretch; gap: 0; width: auto;
      background: #12151d; border-bottom: 1px solid rgba(232, 227, 216, 0.14);
      box-shadow: 0 12px 28px rgba(10,13,18,.4);
    }
    .masthead-row.cm-nav-collapsed.is-open .nav-meta > * {
      display: block; padding: 14px 20px; border-top: 1px solid rgba(232, 227, 216, 0.14);
      border-radius: 0; text-align: left;
    }
    .crumb { overflow-x: auto; white-space: nowrap; scrollbar-width: none; }
    .crumb::-webkit-scrollbar { display: none; }
  }
  .crumb { padding: 18px 0 0; font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #5d6575; }
  .crumb a { color: #5d6575; }
  .crumb a:hover { color: #C2410C; }
  .crumb span.sep { margin: 0 10px; }
  .hero { padding: 32px 0 56px; }
  .hero-head { display: grid; grid-template-columns: 1fr; gap: 36px; }
  @media (min-width: 900px) { .hero-head { grid-template-columns: 1.2fr 1fr; align-items: end; } }
  .hero-kicker { font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.18em; text-transform: uppercase; color: #C2410C; margin-bottom: 18px; }
  .hero h1 { font-family: var(--ff-display); font-weight: 500; font-size: clamp(44px, 6vw, 78px); line-height: 1.02; letter-spacing: -0.02em; color: #22262f; margin-bottom: 12px; }
  .hero h1 em { font-style: italic; color: #C2410C; }
  .hero-addr { font-family: var(--ff-body); font-size: 17px; color: #5d6575; margin-bottom: 32px; }
  .hero-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 20px; border-top: 1px solid rgba(34,38,47,0.112); border-bottom: 1px solid rgba(34,38,47,0.112); padding: 24px 0; }
  .hstat-label { font-family: var(--ff-mono); font-size: 10px; letter-spacing: 0.15em; text-transform: uppercase; color: #5d6575; margin-bottom: 6px; }
  .hstat-val { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 28px; color: #22262f; line-height: 1; }
  .hstat-val .peri { color: #C2410C; }
  .hero-ask { margin-top: 22px; padding-top: 20px; border-top: 1px solid rgba(34,38,47,0.112); }
  .hero-ask-line { font-family: var(--cm-ff-serif, Georgia, serif); font-size: 17px; line-height: 1.45; color: #22262f; margin: 0 0 14px; max-width: 42ch; }
  .hero-ask-btn { display: inline-flex; align-items: center; gap: 8px; background: #c2410c; color: #ffffff; padding: 13px 26px; border-radius: 999px; font-size: 14px; font-weight: 600; text-decoration: none; cursor: pointer; transition: transform 150ms ease; }
  .hero-ask-btn:hover { transform: translateY(-1px); }
  .hero-ask-alt { display: block; margin-top: 12px; font-family: var(--cm-ff-mono, 'JetBrains Mono', monospace); font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: #5d6575; text-decoration: none; }
  .hero-ask-alt:hover { color: #8f5d1c; }

  /* Watch this building. Sits in the page, not over it. */
  .watch-wrap { margin: 26px auto 0; max-width: 620px; padding: 22px 24px;
    border: 1px solid rgba(212,165,116,.34); border-radius: 14px;
    background: rgba(194,65,12,0.07); text-align: left; }
  .watch-head { font-family: var(--cm-ff-serif, Georgia, serif); font-size: 19px;
    color: #22262f; margin-bottom: 6px; }
  .watch-sub { font-size: 13.5px; line-height: 1.55; color: #5d6575; margin: 0 0 14px; }
  .watch-row { display: flex; gap: 9px; flex-wrap: wrap; }
  .watch-row input { flex: 1 1 240px; min-width: 0; padding: 12px 14px; font: inherit;
    font-size: 15px; border-radius: 10px; border: 1px solid rgba(34,38,47,0.192);
    background: rgba(34,38,47,0.077); color: #22262f; }
  .watch-row input:focus { outline: none; border-color: #d4a574; }
  .watch-row button { flex: 0 0 auto; padding: 12px 22px; font: inherit; font-size: 15px;
    font-weight: 600; border: 0; border-radius: 10px; cursor: pointer;
    background: #c2410c; color: #ffffff; }
  .watch-row button:disabled { opacity: .55; cursor: default; }
  .watch-msg { margin: 11px 0 0; font-size: 13.5px; line-height: 1.5; min-height: 1px;
    color: #5d6575; }
  .watch-msg.bad { color: #b4532a; }
  .watch-wrap.done .watch-row { display: none; }
  @media (max-width: 560px) {
    .watch-row input, .watch-row button { flex: 1 1 100%; }
  }
  @media (max-width: 720px) { .hero-ask-btn { width: 100%; justify-content: center; } }

  /* Disclosure CTA. Sits inside the hero, below the offer ask, and is styled as
     a distinct card rather than a third link: it is a different kind of offer
     (read something we made) and should not read as another way to transact. */
  .disc-cta { margin-top: 18px; padding: 18px 18px 16px; border: 1px solid rgba(212,165,116,.34); border-radius: 12px; background: rgba(194,65,12,0.06); }
  .disc-cta-kicker { font-family: var(--cm-ff-mono, 'JetBrains Mono', monospace); font-size: 10px; letter-spacing: .14em; text-transform: uppercase; color: #8f5d1c; margin-bottom: 8px; }
  .disc-cta-line { margin: 0 0 10px; font-size: 15px; line-height: 1.5; color: #22262f; }
  .disc-cta-held { margin: 0 0 10px; font-size: 13px; line-height: 1.5; color: #5d6575; }
  .disc-cta-btn { display: inline-flex; align-items: center; gap: 8px; background: #c2410c; color: #ffffff; font-weight: 600; font-size: 14px; padding: 11px 18px; border-radius: 999px; text-decoration: none; transition: transform 150ms ease; }
  .disc-cta-btn:hover { transform: translateY(-1px); }
  .disc-cta-note { margin: 12px 0 0; font-size: 11.5px; line-height: 1.55; color: #5d6575; }
  .disc-cta-msg { margin: 10px 0 0; font-size: 13px; line-height: 1.5; color: #22262f; }
.xb-section { padding-top: 28px; padding-bottom: 28px; border-top: 1px solid rgba(212,165,116,.22); border-bottom: 1px solid rgba(212,165,116,.22); background: rgba(194,65,12,0.05); }
.xb-kicker { font-family: var(--cm-ff-mono, 'JetBrains Mono', monospace); font-size: 10.5px; letter-spacing: .16em; text-transform: uppercase; color: #8f5d1c; margin-bottom: 8px; }
.xb-title { font-family: 'Playfair Display', Georgia, serif; font-weight: 600; font-size: clamp(22px, 3vw, 28px); line-height: 1.2; color: #22262f; margin: 0 0 8px; }
.xb-line { margin: 0 0 18px; font-size: 15px; line-height: 1.55; color: #22262f; max-width: 68ch; }
.xb-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 520px), 1fr)); gap: 16px; max-width: 880px; }
.xb-card { display: grid; grid-template-columns: 220px minmax(0, 1fr); border: 1px solid rgba(212,165,116,.34); border-radius: 12px; overflow: hidden; background: rgba(255,255,255,0.6); }
.xb-shot { min-height: 200px; background: #ffffff center/cover no-repeat; }
.xb-body { padding: 16px 18px 18px; display: flex; flex-direction: column; min-width: 0; }
.xb-facts { font-size: 14px; color: #22262f; font-weight: 600; }
.xb-lock { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 12px 0 14px; padding: 10px 0; border-top: 1px solid rgba(212,165,116,.2); border-bottom: 1px solid rgba(212,165,116,.2); }
.xb-lock span { display: block; white-space: nowrap; font-family: var(--cm-ff-mono, 'JetBrains Mono', monospace); font-size: 9.5px; letter-spacing: .12em; text-transform: uppercase; color: #5d6575; }
.xb-lock b { display: block; margin-top: 4px; font-size: 14px; font-weight: 600; color: #22262f; filter: blur(5px); user-select: none; -webkit-user-select: none; }
.xb-btn { margin-top: auto; display: inline-flex; justify-content: center; align-items: center; background: #c2410c; color: #ffffff; font-weight: 600; font-size: 14px; padding: 11px 16px; border-radius: 999px; text-decoration: none; align-self: flex-start; max-width: 100%; }
.xb-btn:hover { filter: brightness(1.06); }
.xb-btn:focus-visible { outline: 2px solid #e0e5ed; outline-offset: 2px; }
.rb-section { background: #22262f; border-top: 0; border-bottom: 0; position: relative; overflow: hidden; }
.rb-section:before { content: ""; position: absolute; inset: 0; pointer-events: none; background: radial-gradient(640px 320px at 85% 60%, rgba(194,65,12,.18), transparent 65%), radial-gradient(520px 260px at 10% 0%, rgba(212,165,116,.08), transparent 60%); }
.rb-grid { position: relative; display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(300px, .85fr); gap: 20px 48px; align-items: center; }
.rb-section .xb-kicker { color: #d4a574; }
.rb-section .xb-title { color: #ffffff; max-width: 30ch; }
.rb-section .xb-line { color: #cfd5de; }
.rb-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 14px 22px; }
.rb-more { color: #d4a574; font-weight: 600; font-size: 14px; text-decoration: none; border-bottom: 1px solid rgba(212,165,116,.4); }
.rb-more:hover { color: #ffffff; }
/* the report in miniature: one cream paper, tilted, the whole thing a link */
.rb-vis { display: flex; justify-content: center; align-items: center; padding: 10px 0; perspective: 1100px; }
.rbp { position: relative; display: block; width: min(380px, 100%); background: #fbf8f2; color: #1a1f2e; border-radius: 14px; padding: 14px 16px 46px; text-decoration: none; overflow: hidden;
  box-shadow: 0 26px 60px rgba(0,0,0,.45), 0 2px 0 rgba(255,255,255,.6) inset;
  transform: rotate(-2deg) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg)); transition: transform .35s cubic-bezier(.2,.7,.2,1), box-shadow .35s ease; will-change: transform; }
.rbp:before { content: ""; position: absolute; inset: 0; pointer-events: none; opacity: 0; transition: opacity .35s ease; z-index: 2;
  background: radial-gradient(320px circle at var(--cx, 50%) var(--cy, 50%), rgba(255,255,255,.65), transparent 55%); mix-blend-mode: soft-light; }
.rbp:hover { transform: rotate(-1deg) translateY(-6px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg)); box-shadow: 0 36px 70px rgba(0,0,0,.5), 0 2px 0 rgba(255,255,255,.6) inset; }
.rbp:hover:before { opacity: 1; }
.rbp:focus-visible { outline: 3px solid #d4a574; outline-offset: 4px; }
.rbp-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
.rbp-kind { font-family: var(--cm-ff-mono, 'JetBrains Mono', monospace); font-size: 9.5px; letter-spacing: .13em; text-transform: uppercase; color: #8a4a1f; }
.rbp-ok { font-size: 10.5px; font-weight: 700; color: #245f3d; background: rgba(47,122,79,.12); border-radius: 999px; padding: 3px 8px; white-space: nowrap; }
.rbp-name { font-family: 'Playfair Display', Georgia, serif; font-size: 1.25rem; line-height: 1.15; margin: 7px 0 2px; }
.rbp-by { font-size: 11px; color: #6b7180; }
.rbp-tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin: 10px 0 8px; }
.rbp-tiles div { background: #f1ebdf; border-radius: 8px; padding: 5px 4px 5px; text-align: center; min-width: 0; }
.rbp-tiles span { display: block; font-family: var(--cm-ff-mono, 'JetBrains Mono', monospace); font-size: 8px; letter-spacing: .1em; text-transform: uppercase; color: #5d6575; white-space: nowrap; }
.rbp-tiles b { display: block; margin-top: 2px; font-family: 'Playfair Display', Georgia, serif; font-size: 15px; color: #1a1f2e; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rbp-cmp { margin: 6px 0 0; }
.rbp-lbl { display: block; font-family: var(--cm-ff-mono, 'JetBrains Mono', monospace); font-size: 8.5px; letter-spacing: .12em; text-transform: uppercase; color: #5d6575; margin-bottom: 4px; }
.rbp-bar { position: relative; height: 14px; margin: 2px 0; border-radius: 4px; background: #efe9dc; overflow: hidden; }
.rbp-bar i { position: absolute; inset: 0 auto 0 0; background: #cfc7b8; border-radius: 4px; }
.rbp-bar.now i { background: #c2410c; }
.rbp-bar b { position: relative; z-index: 1; display: block; line-height: 14px; padding: 0 7px; font-size: 10px; font-weight: 600; color: #1a1f2e; font-variant-numeric: tabular-nums; white-space: nowrap; }
.rbp-bar.now b { color: #1a1f2e; }
.rbp-veil { padding: 6px 0 0; filter: blur(3px); -webkit-mask-image: linear-gradient(#000 30%, transparent); mask-image: linear-gradient(#000 30%, transparent); user-select: none; }
.rbp-row { display: flex; gap: 8px; align-items: center; margin: 6px 0; }
.rbp-row i { display: block; height: 8px; border-radius: 4px; background: #cfc7b8; }
.rbp-row b { display: block; width: 52px; height: 8px; border-radius: 4px; background: #1a1f2e; margin-left: auto; }
.rbp-open { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 3; white-space: nowrap; background: #1a1f2e; color: #fff; font-size: 12.5px; font-weight: 600; border-radius: 999px; padding: 8px 14px; box-shadow: 0 10px 24px rgba(0,0,0,.35); transition: background .2s ease; }
.rbp:hover .rbp-open { background: #c2410c; }
@media (max-width: 860px) { .rb-grid { grid-template-columns: 1fr; gap: 10px; } .rb-vis { padding: 14px 0 4px; } .rbp { transform: rotate(-1.2deg); width: min(400px, 100%); } }
@media (max-width: 560px) { .rbp { padding: 13px 14px 58px; } .rbp-name { font-size: 1.15rem; } .rbp-tiles { gap: 5px; } .rbp-tiles b { font-size: 13.5px; } .rbp-veil { display: none; } }
@media (prefers-reduced-motion: reduce) { .rbp, .rbp:before { transition: none; } .rbp:hover { transform: rotate(-2deg); } }
@media (max-width: 560px) { .xb-card { grid-template-columns: 1fr; } .xb-shot { min-height: 190px; } .xb-lock { grid-template-columns: repeat(2, 1fr); } .xb-btn { align-self: stretch; } }
  @media (max-width: 720px) { .disc-cta-btn { width: 100%; justify-content: center; } }
  .hero-img-wrap { position: relative; border-radius: 12px; overflow: hidden; background: #ffffff; aspect-ratio: 3/2; max-height: 460px; }
  .hero-img { width: 100%; height: 100%; object-fit: cover; display: block; filter: saturate(1.04) contrast(1.02); }
  .hero-img-wrap::after { content: ""; position: absolute; inset: 0; pointer-events: none; box-shadow: inset 0 0 60px rgba(10,13,18,0.098); border-radius: 12px; z-index: 2; }
  .hero-badge { position: absolute; top: 16px; left: 16px; background: rgba(255,255,255,0.85); color: #C2410C; padding: 6px 12px; border-radius: 4px; font-family: var(--ff-mono); font-size: 10px; letter-spacing: 0.14em; text-transform: uppercase; backdrop-filter: blur(8px); }
  .sticky-nav { position: sticky; top: 0; z-index: 50; background: #eef1f6; border-top: 1px solid rgba(34,38,47,0.112); border-bottom: 1px solid rgba(34,38,47,0.112); }
  .sticky-nav-row { display: flex; gap: 28px; overflow-x: auto; padding: 14px 0; scrollbar-width: none; }
  .sticky-nav-row::-webkit-scrollbar { display: none; }
  .sticky-nav-row a { font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: #5d6575; white-space: nowrap; padding-bottom: 4px; border-bottom: 1px solid transparent; transition: all 0.15s; }
  .sticky-nav-row a:hover { color: #C2410C; border-bottom-color: #C2410C; }
  .section { padding: 64px 0; border-bottom: 1px solid rgba(34,38,47,0.112); }
  .section:last-child { border-bottom: none; }
  .section-head { margin-bottom: 32px; }
  .section-kicker { font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.18em; text-transform: uppercase; color: #C2410C; margin-bottom: 14px; }
  .section-title { font-family: var(--ff-display); font-weight: 500; font-size: clamp(32px, 4vw, 48px); line-height: 1.1; letter-spacing: -0.015em; margin-bottom: 12px; color: #22262f; }
  .section-title em { font-style: italic; color: #C2410C; }
  .section-sub { font-size: 17px; color: #5d6575; max-width: 56ch; }
  .gallery { display: grid; grid-template-columns: 2fr 1fr 1fr; gap: 12px; margin-top: 36px; }
  .gallery-item { border-radius: 10px; overflow: hidden; background: #ffffff; aspect-ratio: 1; }
  .gallery-item.main { grid-row: span 2; aspect-ratio: 1/1.05; }
  .gallery-item img { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 0.4s; }
  .gallery-item:hover img { transform: scale(1.03); }
  @media (max-width: 720px) { .gallery { grid-template-columns: 1fr 1fr; } .gallery-item.main { grid-column: span 2; grid-row: span 1; aspect-ratio: 16/10; } }
  .prose { max-width: 68ch; color: #22262f; font-size: 17px; line-height: 1.75; }
  .prose p { margin-bottom: 20px; }
  .prose ul { padding-left: 20px; margin-bottom: 20px; }
  .prose li { margin-bottom: 10px; color: #22262f; }
  .prose strong { color: #22262f; font-weight: 500; }
  .fact-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 24px; margin-top: 12px; }
  .fact { border-top: 1px solid #d5dbe5; padding: 14px 0 0; }
  .fact-label { font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: #5d6575; margin-bottom: 6px; }
  .fact-val { font-family: var(--ff-display); font-weight: 500; font-size: 20px; line-height: 1.3; color: #22262f; }
  .amenity-chips { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 20px; }
  .amenity-chip { background: rgba(34,38,47,0.048); border: 1px solid rgba(34,38,47,0.112); color: #22262f; padding: 8px 16px; border-radius: 999px; font-size: 13px; }
  .dossier-section { background: #ffffff; padding: 72px 0; border-bottom: 1px solid rgba(34,38,47,0.112); }
  .dossier-head { text-align: center; margin-bottom: 48px; }
  .dossier-kicker { font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.22em; text-transform: uppercase; color: #C2410C; margin-bottom: 20px; }
  .dossier-title { font-family: var(--ff-display); font-weight: 500; font-size: clamp(38px, 5vw, 56px); letter-spacing: -0.015em; line-height: 1.05; color: #22262f; }
  .dossier-title em { font-style: italic; color: #C2410C; }
  .dossier-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 24px; margin-bottom: 48px; }
  .dossier-card { background: #eef1f6; border: 1px solid rgba(34,38,47,0.112); border-radius: 10px; padding: 28px 26px; }
  .dossier-metric-label { font-family: var(--ff-mono); font-size: 10px; letter-spacing: 0.15em; text-transform: uppercase; color: #5d6575; margin-bottom: 10px; }
  .dossier-metric-val { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 40px; color: #22262f; line-height: 1; margin-bottom: 8px; }
  .dossier-metric-val.peri { color: #C2410C; }
  .dossier-metric-sub { font-size: 12px; color: #5d6575; font-family: var(--ff-mono); }
  .psf-compare { margin-top: 12px; padding-top: 14px; border-top: 1px solid rgba(34,38,47,0.112); }
  .psf-compare-row { display: flex; justify-content: space-between; font-size: 12px; color: #5d6575; padding: 4px 0; font-family: var(--ff-mono); }
  .psf-compare-row .up { color: #2f6b40; }
  .psf-compare-row .dn { color: #b4532a; }
  .dossier-enhanced-cta { text-align: center; padding: 32px; background: rgba(34,38,47,0.03); border: 1px dashed #C2410C; border-radius: 12px; margin-top: 40px; }
  .dossier-enhanced-cta h4 { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 24px; color: #22262f; margin-bottom: 10px; }
  .dossier-enhanced-cta p { color: #5d6575; margin-bottom: 20px; max-width: 48ch; margin-left: auto; margin-right: auto; }
  .unit-map-cta { margin: 48px 0 0; padding: 28px 32px; background: rgba(34,38,47,0.036); border: 1px solid #C2410C; border-radius: 12px; display: flex; align-items: center; gap: 28px; flex-wrap: wrap; justify-content: space-between; }
  .unit-map-cta h3 { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 22px; color: #22262f; margin-bottom: 6px; }
  .unit-map-cta p { color: #5d6575; font-size: 14px; max-width: 44ch; margin: 0; }
  .nb-grid { display: grid; grid-template-columns: 1fr; gap: 0; margin-top: 28px; border-top: 1px solid rgba(34,38,47,0.112); }
  .nb-row { display: grid; grid-template-columns: 1.5fr 1fr 1fr auto; gap: 20px; align-items: center; padding: 18px 0; border-bottom: 1px solid rgba(34,38,47,0.112); transition: background 0.15s; }
  .nb-row:hover { background: rgba(34,38,47,0.02); padding-left: 12px; padding-right: 12px; }
  .nb-row::after { content: '→'; color: #C2410C; font-size: 16px; opacity: 0; transition: all 0.15s; }
  .nb-row:hover::after { opacity: 1; transform: translateX(4px); }
  .nb-name { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 20px; color: #22262f; }
  .nb-psf { font-family: var(--ff-display); font-weight: 500; font-size: 20px; color: #C2410C; }
  .nb-psf .nb-unit { color: #5d6575; font-size: 13px; margin-left: 2px; }
  .nb-units { font-family: var(--ff-mono); font-size: 12px; color: #5d6575; letter-spacing: 0.04em; }
  .mortgage-grid { display: grid; grid-template-columns: 1fr; gap: 32px; margin-top: 36px; }
  @media (min-width: 820px) { .mortgage-grid { grid-template-columns: 1.2fr 1fr; gap: 48px; } }
  .mortgage-inputs { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
  .mortgage-inputs .full { grid-column: span 2; }
  .mort-field { border: 1px solid rgba(34,38,47,0.112); border-radius: 10px; padding: 14px 18px; background: #ffffff; }
  .mort-field-label { font-family: var(--ff-mono); font-size: 10px; letter-spacing: 0.15em; text-transform: uppercase; color: #5d6575; margin-bottom: 6px; }
  .mort-field-val { display: flex; align-items: baseline; gap: 4px; }
  .mort-field-val .prefix { color: #5d6575; font-size: 14px; }
  .mort-field-val input { background: transparent; border: none; color: #22262f; font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 24px; width: 100%; outline: none; }
  .mort-field-val input:focus { color: #C2410C; }
  .mort-field-val .suffix { color: #5d6575; font-size: 14px; }
  .mort-slider { -webkit-appearance: none; appearance: none; width: 100%; height: 2px; background: rgba(34,38,47,0.112); margin-top: 12px; cursor: pointer; }
  .mort-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 16px; height: 16px; background: #9fb4d8; border-radius: 50%; cursor: pointer; }
  .mort-slider::-moz-range-thumb { width: 16px; height: 16px; background: #9fb4d8; border-radius: 50%; border: none; cursor: pointer; }
  .mort-result { background: rgba(34,38,47,0.036); border: 1px solid #C2410C; border-radius: 12px; padding: 36px; text-align: center; display: flex; flex-direction: column; justify-content: center; }
  .mort-result-label { font-family: var(--ff-mono); font-size: 11px; letter-spacing: 0.15em; text-transform: uppercase; color: #5d6575; margin-bottom: 12px; }
  .mort-result-val { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: clamp(40px, 6vw, 64px); color: #22262f; line-height: 1; margin-bottom: 8px; }
  .mort-result-sub { font-family: var(--ff-mono); font-size: 12px; color: #5d6575; }
  .mort-breakdown { margin-top: 24px; padding-top: 20px; border-top: 1px solid rgba(34,38,47,0.112); text-align: left; }
  .mort-breakdown-row { display: flex; justify-content: space-between; padding: 6px 0; font-size: 13px; color: #5d6575; }
  .mort-breakdown-row .v { color: #22262f; font-family: var(--ff-mono); }
  .offer-panel { background: #ffffff; border: 1px solid #C2410C; border-radius: 12px; padding: 36px; display: grid; grid-template-columns: 1fr; gap: 28px; margin-top: 36px; }
  @media (min-width: 780px) { .offer-panel { grid-template-columns: 1fr 1fr; } }
  .offer-option h3 { font-family: var(--ff-display); font-style: italic; font-weight: 500; font-size: 24px; color: #22262f; margin-bottom: 12px; }
  .offer-option p { color: #5d6575; margin-bottom: 20px; font-size: 15px; }
  .video-wrap { aspect-ratio: 16/9; border-radius: 10px; overflow: hidden; background: #ffffff; }
  .video-wrap iframe { width: 100%; height: 100%; border: none; }
  .btn-primary { display: inline-flex; align-items: center; gap: 8px; background: #9fb4d8; color: #ffffff; padding: 13px 28px; border-radius: 999px; font-weight: 500; font-size: 14px; cursor: pointer; border: none; font-family: inherit; transition: opacity 0.15s; text-decoration: none; }
  .btn-primary:hover { opacity: 0.88; }
  .btn-ghost { display: inline-flex; align-items: center; gap: 8px; background: transparent; color: #22262f; padding: 13px 28px; border-radius: 999px; font-weight: 500; font-size: 14px; cursor: pointer; border: 1px solid rgba(34,38,47,0.112); font-family: inherit; transition: all 0.15s; text-decoration: none; }
  .btn-ghost:hover { border-color: #C2410C; color: #C2410C; }
  footer { padding: 48px 0 40px; background: #12151d; color: rgba(232, 227, 216, 0.64); font-size: 13px; border-top: 1px solid rgba(232, 227, 216, 0.14); }
  .footer-grid { display: grid; grid-template-columns: 2fr 1fr 1fr 1fr; gap: 32px; }
  @media (max-width: 760px) { .footer-grid { grid-template-columns: 1fr 1fr; } }
  footer h5 { font-family: var(--ff-mono); font-size: 10px; letter-spacing: 0.15em; text-transform: uppercase; color: #e8e3d8; margin-bottom: 14px; font-weight: 500; }
  footer ul { list-style: none; }
  footer li { padding: 4px 0; }
  footer a { color: rgba(232, 227, 216, 0.64); }
  footer a:hover { color: #e85d2a; }
  .footer-fine { padding-top: 28px; margin-top: 28px; border-top: 1px solid rgba(232, 227, 216, 0.14); font-size: 12px; opacity: 0.7; text-align: center; }
`;
const MORT_SYNC = `
        (function () {
          var priceInput = document.getElementById('m-price');
          var amtSpan    = document.getElementById('mortgage-offer-amt');
          var ctaLink    = document.getElementById('mortgage-offer-cta');
          if (!priceInput || !amtSpan || !ctaLink) return;
          function syncAmt() {
            var raw = (priceInput.value || '').replace(/[^0-9]/g, '');
            if (!raw) return;
            var n = parseInt(raw, 10);
            amtSpan.textContent = '$' + n.toLocaleString('en-US');
          }
          priceInput.addEventListener('input', syncAmt);
          var slider = document.getElementById('m-price-slider');
          if (slider) slider.addEventListener('input', syncAmt);
          function syncSuggested() {
            var raw = (priceInput.value || '').replace(/[^0-9]/g, '');
            if (raw) ctaLink.dataset.suggestedPrice = raw;
          }
          priceInput.addEventListener('input', syncSuggested);
          if (slider) slider.addEventListener('input', syncSuggested);
          syncSuggested();
          syncAmt();
        })();
      `;
const MORT_CALC = `
  (function() {
    const fmt = (n) => '$' + Math.round(n).toLocaleString();
    const parse = (s) => parseFloat(String(s).replace(/[^0-9.-]/g, '')) || 0;
    const els = {
      price: document.getElementById('m-price'),
      priceSlider: document.getElementById('m-price-slider'),
      down: document.getElementById('m-down'),
      rate: document.getElementById('m-rate'),
      term: document.getElementById('m-term'),
      hoa: document.getElementById('m-hoa'),
      total: document.getElementById('m-total'),
      pi: document.getElementById('m-pi'),
      tax: document.getElementById('m-tax'),
      hoaOut: document.getElementById('m-hoa-out'),
      downOut: document.getElementById('m-down-out'),
      loan: document.getElementById('m-loan'),
    };
    function compute() {
      const price = parse(els.price.value);
      const downPct = parse(els.down.value);
      const rate = parse(els.rate.value) / 100;
      const term = parse(els.term.value);
      const hoa = parse(els.hoa.value);
      const downAmt = price * (downPct / 100);
      const loan = price - downAmt;
      const monthlyRate = rate / 12;
      const n = term * 12;
      const pi = monthlyRate > 0
        ? loan * (monthlyRate * Math.pow(1 + monthlyRate, n)) / (Math.pow(1 + monthlyRate, n) - 1)
        : loan / n;
      const tax = price * 0.0118 / 12;
      const total = pi + tax + hoa;
      els.total.textContent = fmt(total) + '/mo';
      els.pi.textContent = fmt(pi);
      els.tax.textContent = fmt(tax);
      els.hoaOut.textContent = fmt(hoa);
      els.downOut.textContent = fmt(downAmt);
      els.loan.textContent = fmt(loan);
    }
    function formatInput(el) {
      const val = parse(el.value);
      el.value = val.toLocaleString();
    }
    [els.price, els.down, els.rate, els.term, els.hoa].forEach(el => {
      el.addEventListener('input', compute);
      if (el === els.price || el === els.hoa) {
        el.addEventListener('blur', () => formatInput(el));
      }
    });
    els.priceSlider.addEventListener('input', () => {
      els.price.value = parseInt(els.priceSlider.value).toLocaleString();
      compute();
    });
    els.price.addEventListener('input', () => {
      const v = parse(els.price.value);
      if (v >= 500000 && v <= 10000000) els.priceSlider.value = v;
    });
    compute();
  })();
`;
