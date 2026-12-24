/* cm-intent.js — first-moment intent capture + the permanent ask layer.
 *
 * v2 (7/27): the chat is now a PERMANENT feature of every page.
 *   - A launcher pill sits fixed bottom-right at all times. Dismissing the
 *     popup no longer kills access forever (it previously did — SEEN_KEY
 *     removed the only entry point). SEEN_KEY now suppresses only the
 *     automatic scroll trigger; the launcher always works.
 *   - The launcher reopens a saved conversation if one exists, otherwise
 *     opens the doors flow. It hides while the popup or dock is on screen.
 *   - market_slug is read from window.__CM_MARKET__ (was hardcoded to SF,
 *     which sent Silicon Valley visitors SF answers).
 *   - Starter chips replaced: every chip is now backed by a live tool
 *     (market_hold_stats, building_prices, site_knowledge, owner_economics,
 *     long_held_units) — the old set included questions with no tool behind
 *     them, which failed on camera in the first incognito test.
 *   - Owner pitch reframed to the $15,000-$35,000 cost-to-test-the-market
 *     number, answered in depth by the site_knowledge layer.
 *
 * v3 (7/28): owner screen 2 is an itemised ledger, not a paragraph.
 *   - REMOVED the $15,000-$35,000 claim. No knowledge_entries row supports it,
 *     and neither "move out and rent elsewhere" nor "carrying the mortgage"
 *     exists as sourced data. An unsourced cost range shown to an owner by a
 *     licensed agent to induce a listing decision is the exact thing this file
 *     says it will not do.
 *   - The ledger renders ONLY rows backed by a knowledge entry, each carrying
 *     its fact_type, and the total is summed from the rows present rather than
 *     hard-coded. Add an entry and the row appears; there is nothing to edit
 *     here.
 *   - Closing line is fee-transaction, a policy we control, which is stronger
 *     than an estimate we would have to defend.
 *
 * v27 (24 Dec 2026): THE CHAT ASKS, THEN CAPTURES. A value question (and one short question after the first answer)
 *   opens a tap-through set: address and unit, condition, updates, reason, then name and email, which goes to the desk as
 *   a lead for a Comp Report. The first question now moves the chat into the corner dock, so there is one conversation on
 *   screen instead of a modal and a dock. The bare email gate is gone.
 *
 * WHY THIS EXISTS
 * 92.3% of human visitors view exactly one page and 5.1% ever return, so there
 * is no second chance to ask who someone is. Platform-wide, 5 CTA clicks came
 * from 5,276 humans (0.09%) because every ask sat below the fold.
 *
 * SHAPE
 *   trigger  second scroll — intent already demonstrated, unlike an on-arrival modal
 *   step 1   two doors: own here / just looking
 *   step 2   ONE real answer, computed from live data, before any gate
 *   step 3   email for the saved report and continued access
 *
 * The free answer is the point. Describing value converts far worse than
 * showing it, and the only durable advantage here is that the answer is
 * genuinely specific to the building the visitor is already looking at.
 *
 * WHAT IT WILL NOT DO
 * It never states what a unit is worth. Backtesting put unit-level valuation at
 * 13.1% mean error with only 52% inside +/-10%, and price opinion is a licensed
 * activity in California. Owners asking about price are routed into the Comp Report
 * tool, which they drive themselves, and then to the agent for the opinion.
 * Every number shown carries the sale count behind it.
 */
(function () {
  'use strict';

  var DEFAULT_URL = 'https://kfqphwerygccpzntbbif.supabase.co';
  var DEFAULT_KEY = 'sb_publishable_cR53l68E0KtOpANRKiVi7Q_Vx57yQb0';
  function creds() {
    return {
      url: (window.__CM_SUPABASE_URL__ || DEFAULT_URL),
      key: (window.__CM_SUPABASE_ANON__ || DEFAULT_KEY)
    };
  }
  var SEEN_KEY = 'cm_intent_v1';

  // Shared with cm-auth.js, which reads cm_known_email to prefill the sign-up
  // modal. One identity across the popup and the account flow.
  function rememberEmail(v) {
    try { localStorage.setItem('cm_known_email', String(v || '').trim().toLowerCase()); } catch (e) {}
  }
  function rememberedEmail() {
    try { return (localStorage.getItem('cm_known_email') || '').trim(); } catch (e) { return ''; }
  }

  // Event names must be added in TWO places or they are silently dropped:
  //   1. the track_event allowlist        2. the site_events CHECK constraint
  // Both rejected every intent_* event for a day while the popup appeared fine.
  function track(ev, meta) {
    try { if (window.cmTrack) window.cmTrack(ev, meta || null); } catch (e) {}
  }

  function rpc(fn, body) {
    var c = creds();
    return fetch(c.url + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: {
        'apikey': c.key, 'Authorization': 'Bearer ' + c.key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body || {})
    }).then(function (r) { if (!r.ok) throw new Error(fn + ' ' + r.status); return r.json(); });
  }

  // The answer layer. Tool use runs 8-20s, so callers must show a thinking
  // state rather than blocking on a spinner that looks like a hang.
  function askAI(question, history) {
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    var timer = setTimeout(function () { try { ctrl && ctrl.abort(); } catch (e) {} }, 90000);
    var started = Date.now();

    return fetch(creds().url + '/functions/v1/market-ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl ? ctrl.signal : undefined,
      body: JSON.stringify({ message: question, messages: history || [],
        market_slug: (typeof window.__CM_MARKET__ === 'string' && window.__CM_MARKET__) || 'san-francisco-condo-market' })
    }).then(function (r) {
      clearTimeout(timer);
      return r.text().then(function (raw) {
        var data = null;
        try { data = JSON.parse(raw); } catch (e) {}
        if (!r.ok) {
          return { ok: false, error: 'http ' + r.status,
                   detail: (data && (data.error || data.detail)) || raw.slice(0, 200),
                   ms: Date.now() - started };
        }
        if (!data) return { ok: false, error: 'bad json', detail: raw.slice(0, 200), ms: Date.now() - started };
        data.ms = Date.now() - started;
        return data;
      });
    }).catch(function (e) {
      clearTimeout(timer);
      var aborted = e && (e.name === 'AbortError');
      return { ok: false,
               error: aborted ? 'timeout after 90s' : 'network',
               detail: (e && e.message) ? String(e.message).slice(0, 200) : String(e),
               ms: Date.now() - started };
    });
  }

  function buildingSlug() {
    var m = location.pathname.match(/^\/building\/([^\/]+)/i);
    if (m) return decodeURIComponent(m[1]);
    var el = document.querySelector('[data-building-slug],[data-building]');
    return el ? (el.getAttribute('data-building-slug') || el.getAttribute('data-building')) : null;
  }

  // Prices abbreviate; $/sf must not. An earlier version ran both through the
  // same formatter and rendered a $1,042/sq ft median as "$1K".
  function money(n) {
    n = Number(n);
    if (!isFinite(n)) return '—';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2).replace(/0+$/, '').replace(/\.$/, '') + 'M';
    if (n >= 1000) return '$' + Math.round(n / 1000) + 'K';
    return '$' + Math.round(n).toLocaleString('en-US');
  }
  function psf(n) {
    n = Number(n);
    return isFinite(n) ? '$' + Math.round(n).toLocaleString('en-US') : '—';
  }
  /* --------------------------- answer rendering --------------------------
   * The model replies in markdown. Rendering it raw leaked "**bold**" into the
   * UI, and a list of sales was a wall of text with nothing to click.
   *
   * Escape first, then apply a deliberately small subset - bold, bullets,
   * paragraphs - and finally linkify building names against the `refs` the
   * server returned. Linking from server-side refs rather than parsing prose
   * means a link only ever appears for a building whose page actually renders.
   */
  // Only link domains we control. The model should only emit URLs that came from
  // a tool result, but a hallucinated link rendered as clickable is a real risk
  // on a page carrying a DRE number. Anything else stays plain text - visible
  // and copyable, but not one tap from somewhere unknown.
  var LINK_ALLOWED = ['sanfranciscocondomarket.com','siliconvalleycondomarket.com',
                      'mcmullenresidential.com','mcmullen.properties','eichlermarket.com',
                      'campbellrealestatemarket.com','losgatosrealestatemarket.com',
                      'saratogarealestatemarket.com','penngroverealestatemarket.com'];
  function allowedUrl(u) {
    if (!/^https?:\/\//i.test(u)) return false;
    var host = u.replace(/^https?:\/\//i, '').split(/[\/?#]/)[0].toLowerCase().replace(/^www\./, '');
    return LINK_ALLOWED.some(function (d) { return host === d || host.slice(-(d.length + 1)) === '.' + d; });
  }

  function renderReply(text, refs) {
    var html = esc(String(text || ''));

    // building names -> links, longest first so "The Beacon" wins over "Beacon"
    (refs || []).slice()
      .sort(function (a, b) { return (b.name || '').length - (a.name || '').length; })
      .forEach(function (r) {
        if (!r || !r.name || !r.slug) return;
        var needle = esc(r.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        html = html.replace(new RegExp('(?<!building\\/)\\b' + needle + '\\b', 'g'),
          '<a class="cmi-ref" href="/building/' + encodeURIComponent(r.slug) + '" ' +
          'data-cta="chat-ref">' + esc(r.name) + '</a>');
      });

    // Links, in two passes with placeholders in between. Running the bare-URL
    // pass over HTML the markdown pass had just produced rewrote the inside of
    // its own href attribute, so the first link came out pointing at "<a class=".
    // Markdown links are parked as tokens, bare URLs handled, then restored.
    var parked = [];
    function park(html_) { parked.push(html_); return '\u0000LINK' + (parked.length - 1) + '\u0000'; }

    // [label](url) \u2014 any target, so javascript: and other schemes are caught
    // and flattened rather than left as visible bracket syntax.
    html = html.replace(/\[([^\]]{1,120})\]\(([^\s)]{1,300})\)/g, function (m, label, url) {
      if (/^\/(?!\/)[\w\/-]*$/.test(url)) return park('<a class="cmi-ref" href="' + url + '" data-cta="chat-internal">' + label + '</a>');
      if (!allowedUrl(url)) return label;          // keep the words, drop the link
      return park('<a class="cmi-ref" href="' + url + '" target="_blank" rel="noopener noreferrer" ' +
                  'data-cta="chat-external">' + label + '</a>');
    });

    // Bare URLs
    html = html.replace(/https?:\/\/[^\s<>"']+/g, function (u) {
      var clean = u.replace(/[.,;:)\]]+$/, '');
      var tail  = u.slice(clean.length);
      if (!allowedUrl(clean)) return u;
      var label = clean.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
      return park('<a class="cmi-ref" href="' + clean + '" target="_blank" rel="noopener noreferrer" ' +
                  'data-cta="chat-external">' + label + '</a>') + tail;
    });

    html = html.replace(/\u0000LINK(\d+)\u0000/g, function (m, i) { return parked[Number(i)]; });

    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    // bullets become record rows; everything else stays a paragraph
    var out = [], list = [];
    html.split('\n').forEach(function (raw) {
      var line = raw.trim();
      var m = line.match(/^[-\u2022]\s+(.*)$/);
      if (m) { list.push('<li>' + m[1] + '</li>'); return; }
      if (list.length) { out.push('<ul class="cmi-rows">' + list.join('') + '</ul>'); list = []; }
      if (line) out.push('<p>' + line + '</p>');
    });
    if (list.length) out.push('<ul class="cmi-rows">' + list.join('') + '</ul>');
    return out.join('');
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ------------------------------- styles ------------------------------- */
  function injectCss() {
    if (document.getElementById('cm-intent-css')) return;
    var s = document.createElement('style');
    s.id = 'cm-intent-css';
    s.textContent = [
      '.cmi-back{position:fixed;inset:0;background:rgba(10,13,18,.62);backdrop-filter:blur(3px);z-index:9998;opacity:0;transition:opacity .22s ease}',
      '.cmi-back.on{opacity:1}',
      '.cmi{position:fixed;z-index:9999;left:50%;top:50%;transform:translate(-50%,-46%);width:min(560px,calc(100vw - 32px));max-height:88vh;overflow:auto;background:#faf7f2;border-radius:16px;box-shadow:0 24px 70px rgba(10,13,18,0.14);opacity:0;transition:opacity .22s ease,transform .22s ease;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}',
      '.cmi.on{opacity:1;transform:translate(-50%,-50%)}',
      '.cmi-in{padding:30px 30px 26px}',
      '.cmi-x{position:absolute;top:12px;right:14px;border:0;background:transparent;font-size:24px;line-height:1;color:#5d6575;cursor:pointer;padding:6px}',
      '.cmi-eyebrow{font-family:ui-monospace,Menlo,monospace;font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:#b2431a;margin:0 0 8px}',
      '.cmi-h{font-family:Georgia,"Times New Roman",serif;font-size:25px;line-height:1.25;color:#171c2a;margin:0 0 8px}',
      '.cmi-sub{font-size:14.5px;line-height:1.5;color:#5d574e;margin:0 0 20px}',
      '.cmi-door{display:block;width:100%;text-align:left;background:#fff;border:1px solid #e0e5ed;border-radius:12px;padding:18px 20px;margin-bottom:12px;cursor:pointer;transition:border-color .15s,transform .15s,box-shadow .15s}',
      '.cmi-door:hover{border-color:#b2431a;transform:translateY(-1px);box-shadow:0 6px 18px rgba(10,13,18,0.028)}',
      '.cmi-door b{display:block;font-size:17px;color:#171c2a;margin-bottom:3px;font-weight:600}',
      '.cmi-door span{display:block;font-size:13.5px;color:#6c655c;line-height:1.45}',
      '.cmi-ans{background:#fff;border:1px solid #e0e5ed;border-radius:12px;padding:18px 20px;margin:0 0 16px}',
      '.cmi-ans-q{font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:.05em;color:#5d6575;margin:0 0 10px}',
      '.cmi-stat{display:flex;justify-content:space-between;align-items:baseline;padding:7px 0;border-bottom:1px solid #e0e5ed;font-size:14.5px}',
      '.cmi-stat:last-child{border-bottom:0}',
      '.cmi-stat b{font-family:Georgia,serif;font-size:19px;color:#171c2a}',
      '.cmi-stat i{font-style:normal;color:#6c655c}',
      '.cmi-note{font-size:12px;color:#5d6575;line-height:1.5;margin:10px 0 0}',
      '.cmi-field{display:flex;gap:8px;margin:4px 0 10px}',
      '.cmi-msg p{margin:0 0 9px}.cmi-msg p:last-child{margin-bottom:0}',
      '.cmi-msg strong{font-weight:650;color:#171c2a}',
      '.cmi-rows{list-style:none;margin:10px 0;padding:0;border-top:1px solid #e0e5ed}',
      '.cmi-rows li{padding:9px 2px;border-bottom:1px solid #e0e5ed;font-size:14px;line-height:1.45}',
      '.cmi-ref{color:#b2431a;text-decoration:none;border-bottom:1px solid rgba(178,67,26,.32);font-weight:600}',
      '.cmi-ref:hover{border-bottom-color:#b2431a;background:rgba(178,67,26,.06)}',
      '.cmi-agent{display:inline-flex;align-items:center;gap:8px;background:#f8fafc;color:#22262f;border:0;border-radius:999px;padding:11px 18px;font:inherit;font-size:13.5px;font-weight:600;text-decoration:none;cursor:pointer;margin-top:10px}',
      '.cmi-agent:hover{background:#ffffff}',
      '.cmi-agent-ic{font-size:14px;opacity:.85}',
      '.cmi-standing{display:flex;align-items:center;justify-content:center;gap:7px;margin-top:9px;padding:8px;border-top:1px solid #e0e5ed;color:#6c655c;font-size:12.5px;text-decoration:none;font-weight:500}',
      '.cmi-standing:hover{color:#b2431a}',
      '.cmi-agent-box{margin-top:10px}',
      '.cmi-agent-alt{display:block;width:100%;margin-top:8px;background:transparent;border:0;color:#5d6575;font:inherit;font-size:12.5px;text-decoration:underline;cursor:pointer;padding:6px 0;text-align:left}',
      '.cmi-agent-alt[hidden]{display:none}',
      '.cmi-lhere .cmi-lv{white-space:normal;text-align:right}',
      '.cmi-flow:empty{display:none}.cmi-flow{padding:2px 0 6px}',
      '.cmi-opts{display:flex;flex-wrap:wrap;gap:7px;margin:0 0 8px}',
      '.cmi-opt{appearance:none;background:#fff;border:1px solid #cfd6e1;border-radius:999px;padding:9px 15px;min-height:42px;font:inherit;font-size:14px;line-height:1.3;color:#22262f;text-align:left;cursor:pointer}',
      '.cmi-opt:hover{border-color:#b2431a}.cmi-opt:focus-visible,.cmi-quiet:focus-visible{outline:2px solid #b2431a;outline-offset:2px}',
      '.cmi-opt[aria-pressed=true]{background:#22262f;border-color:#22262f;color:#fff}',
      '.cmi-opt small{display:block;font-size:12.5px;color:#5d6575;margin-top:1px}.cmi-home{border-radius:12px;width:100%}',
      '.cmi-quiet{appearance:none;background:none;border:0;padding:8px 4px;font:inherit;font-size:13px;color:#5d6575;text-decoration:underline;text-underline-offset:3px;cursor:pointer}',
      '.cmi-card{background:#fff;border:1px solid #cfd6e1;border-radius:14px;padding:14px;display:flex;flex-direction:column;gap:9px;margin:0 0 6px}',
      '.cmi-card label{font-size:13px;font-weight:600;color:#22262f;display:flex;flex-direction:column;gap:4px}.cmi-card label i{font-style:normal;font-weight:400;color:#5d6575}',
      '.cmi-card input{padding:11px 12px;border:1px solid #cfd6e1;border-radius:9px;font:inherit;font-size:16px;font-weight:400;background:#fff;color:#22262f;width:100%;box-sizing:border-box}',
      '.cmi-card input:focus{outline:2px solid rgba(178,67,26,.3);border-color:#b2431a}',
      '.cmi-card p{margin:0;font-size:12.5px;line-height:1.45;color:#5d6575}.cmi-card .cmi-err{color:#b2321a;font-size:13px}',
      '.cmi-docked .cmi-q{font-size:16px}.cmi-docked .cmi-you{margin-left:18%}',
      /* DOCK - after the email is in, the modal becomes a panel so the page is
         usable while the conversation continues. */
      '.cmi.cmi-docked{left:auto;right:20px;top:auto;bottom:20px;transform:none;width:380px;max-width:calc(100vw - 32px);max-height:min(560px,calc(100vh - 40px));display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(10,13,18,0.098)}',
      '.cmi.cmi-docked .cmi-in{padding:0;display:flex;flex-direction:column;min-height:0;flex:1}',
      '.cmi-dock-bar{display:flex;align-items:center;gap:8px;padding:13px 15px;border-bottom:1px solid #e0e5ed;background:#f4efe6;border-radius:16px 16px 0 0;cursor:pointer;flex:none}',
      '.cmi-dock-bar b{font-size:13.5px;color:#171c2a;font-weight:600;flex:1}',
      '.cmi-dock-live{width:7px;height:7px;border-radius:50%;background:#5d8a5d;flex:none}',
      '.cmi-dock-min{border:0;background:transparent;font-size:17px;color:#5d6575;cursor:pointer;padding:2px 6px;line-height:1}',
      '.cmi-dock-body{overflow-y:auto;padding:15px;flex:1;min-height:0}',
      '.cmi-dock-foot{padding:11px 13px;border-top:1px solid #e0e5ed;background:#fdfbf8;border-radius:0 0 16px 16px;flex:none}',
      '.cmi.cmi-min{max-height:none;height:auto}',
      '.cmi.cmi-min .cmi-dock-body,.cmi.cmi-min .cmi-dock-foot{display:none}',
      '.cmi.cmi-min .cmi-dock-bar{border-bottom:0;border-radius:16px}',
      '@media(max-width:620px){',
      '  .cmi.cmi-docked{right:0;left:0;bottom:0;width:auto;max-width:none;border-radius:16px 16px 0 0;max-height:72vh}',
      '  .cmi.cmi-docked .cmi-dock-bar{border-radius:16px 16px 0 0}',
      '  .cmi.cmi-min .cmi-dock-bar{border-radius:16px 16px 0 0}',
      '  .cmi.cmi-docked .cmi-field{flex-direction:row}',
      '  .cmi.cmi-docked .cmi-btn{width:auto}',
      '}',
      '.cmi-field input{flex:1;min-width:0;padding:13px 14px;border:1px solid #ddd6ca;border-radius:9px;font:inherit;font-size:15px;background:#fff}',
      '.cmi-field input:focus{outline:2px solid rgba(178,67,26,.3);border-color:#b2431a}',
      '.cmi-btn{background:#b2431a;color:#fff;border:0;border-radius:9px;padding:13px 22px;font:inherit;font-size:15px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.cmi-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.cmi-alt{display:block;width:100%;background:transparent;border:0;color:#5d6575;font:inherit;font-size:12.5px;text-decoration:underline;cursor:pointer;padding:8px;margin-top:2px}',
      '.cmi-err{color:#c2410c;font-size:13px;margin:2px 0 8px}',
      '.cmi-ask{margin:14px 0 0}',
      '.cmi-chip{display:inline-block;background:#fff;border:1px solid #e0e5ed;border-radius:999px;padding:9px 15px;margin:0 6px 8px 0;font-size:13px;color:#3d3830;cursor:pointer;text-align:left;line-height:1.35}',
      '.cmi-chip:hover{border-color:#b2431a;color:#b2431a}',
      '.cmi-msg{background:#fff;border:1px solid #e0e5ed;border-radius:12px;padding:15px 17px;margin:0 0 10px;font-size:14.5px;line-height:1.55;color:#2e2a24;white-space:pre-wrap}',
      '.cmi-you{background:#efeae1;border:0;color:#4b453c;font-size:13.5px}',
      '.cmi-think{display:flex;align-items:center;gap:9px;font-size:13.5px;color:#5d6575;padding:13px 2px}',
      '.cmi-dot{width:7px;height:7px;border-radius:50%;background:#b2431a;animation:cmiPulse 1.15s infinite ease-in-out}',
      '.cmi-dot:nth-child(2){animation-delay:.18s}.cmi-dot:nth-child(3){animation-delay:.36s}',
      '@keyframes cmiPulse{0%,80%,100%{opacity:.25}40%{opacity:1}}',
      '.cmi-go{display:inline-block;background:#b2431a;color:#fff;border-radius:9px;padding:11px 18px;font-size:14px;font-weight:600;text-decoration:none;margin-top:4px}',
      /* LAUNCHER - the permanent entry point. Always on the page; hides only
         while the popup or dock is on screen. */
      '.cmi-launch{position:fixed;right:20px;bottom:20px;z-index:9997;display:flex;align-items:center;gap:9px;background:#f8fafc;color:#22262f;border:1px solid rgba(34,38,47,0.112);border-radius:999px;padding:12px 18px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13.5px;font-weight:600;cursor:pointer;box-shadow:0 10px 30px rgba(10,13,18,0.122);transition:transform .15s,box-shadow .15s,opacity .2s}',
      '.cmi-launch:hover{transform:translateY(-1px);box-shadow:0 14px 36px rgba(10,13,18,0.158)}',
      '.cmi-launch .cmi-dock-live{background:#7aa87a}',
      '.cmi-launch[hidden]{display:none}',
      '.cmi-launch .cmi-launch-go{display:none}',
      /* Phones: a full-width "Ask anything" bar pinned to the bottom, America.gov-style
         (Tim, 29 Sep 2026). Same launcher, same flow; it only looks like a search box. */
      '@media(max-width:620px){.cmi-launch{left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));justify-content:space-between;background:#fff;border:1.5px solid rgba(34,38,47,0.22);padding:7px 7px 7px 18px;font-size:15.5px;font-weight:500;color:#6b7285;box-shadow:0 10px 30px rgba(10,13,18,0.16)}',
      '.cmi-launch .cmi-launch-q{display:flex;align-items:center;gap:9px;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}',
      '.cmi-launch .cmi-launch-go{display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;border-radius:50%;background:#C2410C;color:#fff;flex:none}',
      'body.cmi-has-bar{padding-bottom:78px}}',
      /* Persistent persona prompt. Present on 100% of sessions from first
         paint - no scroll gesture, no dwell timer, no suppression key. */
      '.cmi-prompt{position:fixed;right:20px;bottom:20px;z-index:9997;width:268px;background:#f8fafc;color:#22262f;border:1px solid rgba(34,38,47,0.128);border-radius:16px;padding:15px 15px 13px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 14px 40px rgba(10,13,18,0.158);animation:cmiRise .4s cubic-bezier(.2,.8,.2,1) both}',
      '@keyframes cmiRise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}',
      '.cmi-prompt[hidden]{display:none}',
      '.cmi-prompt-h{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600;letter-spacing:.01em;margin:0 0 3px}',
      '.cmi-prompt-sub{font-size:11.5px;line-height:1.45;color:#5d6575;margin:0 0 11px}',
      '.cmi-prompt-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
      '.cmi-pick{appearance:none;background:rgba(34,38,47,0.048);color:#22262f;border:1px solid rgba(34,38,47,0.144);border-radius:10px;padding:10px 8px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;transition:background .15s,border-color .15s,transform .12s}',
      '.cmi-pick:hover{background:rgba(194,65,12,0.16);border-color:#d4a574;transform:translateY(-1px)}',
      '.cmi-pick small{display:block;font-weight:400;font-size:10.5px;color:#5d6575;margin-top:3px}',
      '.cmi-prompt-x{position:absolute;top:8px;right:10px;background:none;border:0;color:#5d6575;font-size:17px;line-height:1;cursor:pointer;padding:2px 4px}',
      '.cmi-prompt-x:hover{color:#22262f}',
      /* Folding away rather than vanishing: the panel shrinks toward the
         bottom-right corner the launcher occupies, so the launcher reads as
         the same object made small, not as a new thing that appeared. */
      '.cmi-prompt{transition:opacity .18s ease,transform .18s cubic-bezier(.4,0,1,1)}',
      '.cmi-prompt-out{opacity:0;transform:translate(12px,10px) scale(.9);transform-origin:100% 100%;pointer-events:none}',
      '@media(prefers-reduced-motion:reduce){.cmi-prompt,.cmi-prompt-out{transition:none;animation:none;transform:none}}',
      /* Owner cost ledger. Rows animate in so the total lands last. */
      '.cmi-ledger{margin:16px 0 4px;border-top:1px solid rgba(34,38,47,0.06)}',
      '.cmi-lrow{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:11px 0;border-bottom:1px solid rgba(34,38,47,0.06);opacity:0;animation:cmiRowIn .42s cubic-bezier(.2,.8,.2,1) forwards}',
      '@keyframes cmiRowIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}',
      '.cmi-lk{font-size:13.5px;line-height:1.4;color:#171c2a}',
      '.cmi-lk em{display:block;font-style:normal;font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:#5d6575;margin-top:3px}',
      '.cmi-lv{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13.5px;white-space:nowrap;color:#171c2a}',
      '.cmi-ltot{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:13px 0 4px;font-weight:700}',
      '.cmi-ltot .cmi-lv{font-size:15px}',
      '.cmi-lhere{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:9px 12px;margin-top:10px;background:rgba(193,84,40,.08);border:1px solid rgba(193,84,40,.22);border-radius:9px}',
      '.cmi-lhere .cmi-lk{font-weight:700;color:#c2410c}',
      '.cmi-lhere .cmi-lv{font-weight:700;color:#c2410c}',
      /* Mobile: same two buttons, bottom-right, narrower and tighter. */
      '@media(max-width:620px){.cmi-prompt{right:10px;left:10px;bottom:10px;width:auto;padding:13px 13px 12px;border-radius:14px}',
      '.cmi-prompt-sub{margin-bottom:9px}.cmi-pick{padding:11px 8px}}',
      '@media(max-width:560px){.cmi-in{padding:26px 20px 22px}.cmi-h{font-size:22px}.cmi-field{flex-direction:column}.cmi-btn{width:100%}}'
    ].join('');
    document.head.appendChild(s);
  }

  /* ------------------------------- shell -------------------------------- */
  var backEl, boxEl, slug = null, chosen = null;

  /* ----------------------------- launcher --------------------------------
   * The permanent entry point. The popup used to be the ONLY way in, and
   * dismissing it set SEEN_KEY forever — a visitor who closed it once could
   * never reach the chat again. The launcher is always present; SEEN_KEY now
   * only stops the automatic trigger from firing twice.
   */
  var launchEl = null;
  var promptEl = null;
  var PERSONA_KEY = 'cm_persona';

  /* --------------------- how often the prompt may ask ---------------------
   * The bug: showPrompt() ran on every page load whenever no persona was
   * stored, and the prompt's own X wrote nothing. PERSONA_KEY is only written
   * when a door is CHOSEN, so dismissing achieved nothing and the panel came
   * back on the next click-through, and the next. It asked once per pageview,
   * not once per person.
   *
   * Two keys, deliberately different lifetimes:
   *   session  - asked once per visit, whether answered, dismissed or ignored.
   *              This is the fix for "it shows up on every new page".
   *   snooze   - an explicit X means "not now" for 14 days. NOT forever: a
   *              no-expiry suppression key is exactly what took the old flow
   *              to 16 impressions across 429 sessions, and re-earning the
   *              question in a fortnight is the honest read of a dismissal.
   * The launcher is unaffected by both and is always reachable. */
  var PROMPT_SESSION_KEY = 'cm_prompt_asked';
  var PROMPT_SNOOZE_KEY  = 'cm_prompt_snooze';
  var PROMPT_SNOOZE_MS   = 14 * 24 * 60 * 60 * 1000;

  function promptSuppressedBy() {
    if (storedPersona()) return 'persona';
    try { if (sessionStorage.getItem(PROMPT_SESSION_KEY)) return 'session'; } catch (e) {}
    try {
      var until = parseInt(localStorage.getItem(PROMPT_SNOOZE_KEY) || '0', 10);
      if (until && Date.now() < until) return 'snoozed';
    } catch (e) {}
    return '';
  }
  function markPromptAsked() { try { sessionStorage.setItem(PROMPT_SESSION_KEY, '1'); } catch (e) {} }
  function snoozePrompt() {
    try { localStorage.setItem(PROMPT_SNOOZE_KEY, String(Date.now() + PROMPT_SNOOZE_MS)); } catch (e) {}
  }

  function storedPersona() {
    try { return localStorage.getItem(PERSONA_KEY) || ''; } catch (e) { return ''; }
  }
  function storePersona(v) {
    try { localStorage.setItem(PERSONA_KEY, v); } catch (e) {}
    /* 20 Oct 2026: the door also goes on a cm_persona cookie on the parent domain, which the account app on
       app.<domain> reads at sign-in (record_signup_origin). localStorage never crosses that origin. */
    try {
      var p = v === 'owner' ? 'homeowner' : v === 'buyer' ? 'buyer' : '';
      if (!p) return;
      var dom = PAGE_AGENT.domain && location.hostname.slice(-PAGE_AGENT.domain.length) === PAGE_AGENT.domain ? '; domain=.' + PAGE_AGENT.domain : '';
      document.cookie = 'cm_persona=' + p + '; max-age=' + (60 * 60 * 24 * 90) + dom + '; path=/; SameSite=Lax; Secure';
    } catch (e) {}
  }

  /* --------------------- persistent persona prompt -----------------------
   * Replaces the scroll/dwell trigger. The old flow reached 3.7% of sessions
   * because it required a scroll gesture AND survived a localStorage key with
   * no expiry. This renders on first paint for every visitor, so the door
   * question is asked once per person rather than once per lucky session.
   *
   * Choosing a door skips the doors step entirely and opens the modal at the
   * answer, which is where the value is.
   */
  function ensurePrompt() {
    if (promptEl) return;
    injectCss();
    promptEl = document.createElement('div');
    promptEl.className = 'cmi-prompt';
    promptEl.setAttribute('role', 'region');
    promptEl.setAttribute('aria-label', 'Customise your experience');
    promptEl.innerHTML =
      '<button class="cmi-prompt-x" aria-label="Dismiss">&times;</button>' +
      '<p class="cmi-prompt-h"><span class="cmi-dock-live" style="background:#7aa87a"></span>Customise your experience</p>' +
      '<p class="cmi-prompt-sub">The numbers that matter depend on which side you are on.</p>' +
      '<div class="cmi-prompt-row">' +
        '<button class="cmi-pick" data-door="owner">Owner<small>I own here</small></button>' +
        '<button class="cmi-pick" data-door="buyer">Buyer<small>I am looking</small></button>' +
      '</div>';
    document.body.appendChild(promptEl);

    Array.prototype.forEach.call(promptEl.querySelectorAll('.cmi-pick'), function (b) {
      b.addEventListener('click', function () {
        chosen = b.getAttribute('data-door');
        storePersona(chosen);
        track('intent_chose', { door: chosen, building: slug, surface: 'persistent_prompt' });
        hidePrompt();
        open('persona_prompt', true);   // straight to the answer
      });
    });
    promptEl.querySelector('.cmi-prompt-x').addEventListener('click', function () {
      track('intent_dismissed', { step: 'persona_prompt', reason: 'x' });
      snoozePrompt();                   // "not now" now means something
      hidePrompt();
      showLauncher();                   // the chat stays reachable
    });

    /* Collapse on scroll. A third of the viewport is a fair ask on the first
       fold, where the visitor has not started reading yet; it is an
       imposition once they have. Past 55% of a screen height the panel folds
       into the launcher it would have become anyway.

       Deliberately one-way: re-expanding on scroll-up is the behaviour that
       makes a widget feel like it is chasing you. And it is tracked as
       intent_collapsed, not intent_dismissed - scrolling is engagement, and
       counting it as rejection would poison the funnel. */
    watchScrollCollapse();

    track('intent_shown', {
      path: location.pathname, building: slug,
      trigger: 'persistent', surface: 'persona_prompt'
    });
  }
  function hidePrompt() { if (promptEl) promptEl.hidden = true; }
  function showPrompt() { ensurePrompt(); promptEl.hidden = false; markPromptAsked(); }

  var collapseWired = false;
  function watchScrollCollapse() {
    if (collapseWired) return;
    collapseWired = true;
    var fired = false;
    var threshold = Math.max(220, Math.round((window.innerHeight || 700) * 0.55));
    var onScroll = function () {
      if (fired) return;
      if ((window.pageYOffset || document.documentElement.scrollTop || 0) < threshold) return;
      fired = true;
      window.removeEventListener('scroll', onScroll);
      if (!promptEl || promptEl.hidden) return;   // already answered or dismissed
      track('intent_collapsed', { step: 'persona_prompt', reason: 'scroll', px: threshold });
      promptEl.classList.add('cmi-prompt-out');
      setTimeout(function () { hidePrompt(); showLauncher(); }, 180);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
  }

  function launcherLabel() {
    if (!slug) return 'Ask the market';
    var h1 = document.querySelector('main h1, h1');
    var name = h1 ? (h1.textContent || '').replace(/[.\u00b7\s]+$/, '').trim() : '';
    if (!name || name.length > 26) return 'Ask the market';
    return 'Ask about ' + name;
  }

  function ensureLauncher() {
    if (launchEl) return;
    injectCss();
    launchEl = document.createElement('button');
    launchEl.className = 'cmi-launch';
    launchEl.setAttribute('aria-label', 'Ask the market');
    /* A launcher that names the page it is sitting on is answering the
       question "can this thing help me with THIS?" before it is asked.
       Falls back to the generic label everywhere else. */
    var small = window.matchMedia('(max-width: 620px)').matches;
    var lbl = launcherLabel();
    launchEl.innerHTML = '<span class="cmi-launch-q"><span class="cmi-dock-live"></span>' +
      (small ? (lbl === 'Ask the market' ? 'Ask anything\u2026' : lbl + '\u2026') : lbl) + '</span>' +
      '<span class="cmi-launch-go" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></span>';
    launchEl.addEventListener('click', function () {
      track('intent_launcher_clicked', { path: location.pathname });
      hideLauncher();
      if (restoreDock()) return;          // an existing conversation reopens
      open('launcher');                    // otherwise the doors flow
    });
    document.body.appendChild(launchEl);
  }
  function hideLauncher() { if (launchEl) launchEl.hidden = true; document.body.classList.remove('cmi-has-bar'); }
  function showLauncher() { ensureLauncher(); launchEl.hidden = false; document.body.classList.add('cmi-has-bar'); }

  function close(reason) {
    try { localStorage.setItem(SEEN_KEY, String(Date.now())); } catch (e) {}
    track('intent_dismissed', { step: chosen || 'doors', reason: reason || 'close' });
    if (boxEl) boxEl.classList.remove('on');
    if (backEl) backEl.classList.remove('on');
    setTimeout(function () {
      if (boxEl && boxEl.parentNode) boxEl.parentNode.removeChild(boxEl);
      if (backEl && backEl.parentNode) backEl.parentNode.removeChild(backEl);
      boxEl = backEl = null;
      if (!chosen && !storedPersona()) { showPrompt(); } else { showLauncher(); }
    }, 240);
  }

  function open(why, skipDoors) {
    injectCss();
    hideLauncher();
    hidePrompt();
    backEl = document.createElement('div');
    backEl.className = 'cmi-back';
    backEl.addEventListener('click', function () { close('backdrop'); });
    boxEl = document.createElement('div');
    boxEl.className = 'cmi';
    boxEl.setAttribute('role', 'dialog');
    boxEl.setAttribute('aria-modal', 'true');
    document.body.appendChild(backEl);
    document.body.appendChild(boxEl);
    requestAnimationFrame(function () { backEl.classList.add('on'); boxEl.classList.add('on'); });
    document.addEventListener('keydown', function onEsc(e) {
      if (e.key === 'Escape') { close('esc'); document.removeEventListener('keydown', onEsc); }
    });
    if (skipDoors && chosen) { renderAnswer(); } else { renderDoors(); }
    track('intent_shown', {
      path: location.pathname, building: slug,
      trigger: why || 'unknown', surface: 'modal', door: chosen || null
    });
  }

  function paint(html) {
    boxEl.innerHTML = '<button class="cmi-x" aria-label="Close">&times;</button><div class="cmi-in">' + html + '</div>';
    boxEl.querySelector('.cmi-x').addEventListener('click', function () { close('x'); });
  }

  /* ------------------------------ step 1 -------------------------------- */
  function renderDoors() {
    paint(
      '<p class="cmi-eyebrow">Condo Market</p>' +
      '<h2 class="cmi-h">Let\'s customise what you see.</h2>' +
      '<p class="cmi-sub">One tap. We\'ll show you the numbers that actually matter for your situation.</p>' +
      '<button class="cmi-door" data-door="owner"><b>I own a home here</b>' +
        '<span>See what your building has done since you bought — and float a price without moving out.</span></button>' +
      '<button class="cmi-door" data-door="buyer"><b>I\'m looking</b>' +
        '<span>Make an offer on any unit in any building — not just the ones listed on Zillow.</span></button>'
    );
    Array.prototype.forEach.call(boxEl.querySelectorAll('.cmi-door'), function (b) {
      b.addEventListener('click', function () {
        chosen = b.getAttribute('data-door');
        track('intent_chose', { door: chosen, building: slug });
        renderAnswer();
      });
    });
  }

  /* ------------------------------ step 2 --------------------------------
   * One real answer, no gate. Everything here comes from functions that
   * already refuse to speak when the sample is too thin.
   */
  function renderAnswer() {
    paint('<p class="cmi-eyebrow">One moment</p><h2 class="cmi-h">Opening the record\u2026</h2>');

    // Without a building slug (the index, tools, how-it-works - most of the
    // site) an earlier version dropped straight to a bare email form having
    // shown nothing at all. Now the chat carries the second fold either way;
    // building stats are a bonus when we happen to be on a building page.
    if (!slug) { renderAsk(null, null); return; }

    rpc('building_dossier', { p_slug: slug })
      .then(function (d) { renderAsk((d && d.name) || null, d || null); })
      .catch(function () { renderAsk(null, null); });
  }

  function renderAsk(name, d) {
    var owner = chosen === 'owner';

    // Value proposition, stated plainly. This is what an email is being asked
    // for, so it has to be legible in one read.
    var head = owner
      ? 'Float your price without moving out.'
      : 'Make an offer on any unit \u2014 not just the listed ones.';

    var pitch = owner
      ? 'Testing the market the traditional way is paid for before a single buyer is found. Here is what that actually costs.'
      : 'Zillow shows you what\u0027s listed. We index every unit in ' + (d && d.name ? esc(d.name) : '143 buildings') +
        ' \u2014 and any of them can receive a written offer, whether or not it\u0027s for sale. Most owners have simply never been asked.';

    /* ---------------------------- cost ledger ---------------------------
     * Every row must trace to a knowledge_entries row. Rows without a source
     * are omitted, not estimated, and the total is summed from what is
     * actually present. If an entry is added for move-out or carrying cost,
     * add it here with its slug and the total moves on its own.
     *
     * NOTE: two staging entries currently disagree (cost-staging-2bed says
     * $8k-$15k for a 2-bed; prep-staging-cost says $3k-$10k across sizes).
     * The narrower, size-explicit one is used until that is resolved.
     */
    var LEDGER = [
      { k: 'Paint and repair',  sub: '2-bed, ~1,000 sq ft', lo: 4000,  hi: 6000,
        tag: 'market estimate', src: 'prep-paint-cost' },
      { k: 'Staging',           sub: '60-day contract',     lo: 3000,  hi: 10000,
        tag: 'market estimate', src: 'prep-staging-cost' },
      { k: 'Photography, floor plans, video', sub: 'paid by the agent', lo: 0, hi: 0,
        tag: 'our terms',       src: 'prep-who-pays' }
    ];

    function money(n) { return '$' + Number(n).toLocaleString('en-US'); }
    function band(lo, hi) {
      if (!lo && !hi) return '$0';
      return lo === hi ? money(lo) : money(lo) + ' \u2013 ' + money(hi);
    }

    function ledgerHtml() {
      var lo = 0, hi = 0, out = '';
      LEDGER.forEach(function (r, i) {
        lo += r.lo; hi += r.hi;
        out += '<div class="cmi-lrow" style="animation-delay:' + (i * 110) + 'ms">' +
          '<span class="cmi-lk">' + esc(r.k) +
            (r.sub ? '<em>' + esc(r.sub) + ' \u00b7 ' + esc(r.tag) + '</em>' : '') +
          '</span><span class="cmi-lv">' + band(r.lo, r.hi) + '</span></div>';
      });
      var delay = LEDGER.length * 110;
      out += '<div class="cmi-lrow cmi-ltot" style="animation-delay:' + delay + 'ms">' +
        '<span class="cmi-lk">Before a buyer is found</span>' +
        '<span class="cmi-lv">' + band(lo, hi) + '</span></div>';
      out += '<div class="cmi-lrow cmi-lhere" style="animation-delay:' + (delay + 140) + 'ms">' +
        '<span class="cmi-lk">Here</span>' +
        '<span class="cmi-lv">$0 up front \u00b7 3% only if it closes</span></div>';
      return '<div class="cmi-ledger">' + out + '</div>';
    }

    var rows = '';
    if (d) {
      if (d.psf_p50) rows += stat('Median $/sq ft', psf(d.psf_p50));
      if (d.psf_p05 && d.psf_p95) rows += stat('Range across units', psf(d.psf_p05) + ' \u2013 ' + psf(d.psf_p95));
      if (d.units_with_data) rows += stat(owner ? 'Units on record here' : 'Units you could offer on', String(d.units_with_data));
    }

    // Every chip must have a live tool behind it. The previous set included
    // "Where have owners gained the most" (no cross-building ranking exists)
    // and "cheapest neighbourhoods per sq ft" (trend tool takes ONE
    // neighbourhood) — both failed on camera in the first incognito test.
    var chips = owner
      ? (slug ? ['What is my home worth?',
                 'How have owners in this building done since they bought?',
                 'What sold here most recently?']
              : ['What is my home worth?',
                 'How much does staging cost for a 2-bedroom?',
                 'What does it cost to list the traditional way?'])
      : (slug ? ['How do I write an offer on a unit that isn\u0027t listed?',
                 'Which units here haven\u0027t traded in years?',
                 'What sold here most recently?']
              : ['How do I write an offer on a unit that isn\u0027t listed?',
                 'Which units haven\u0027t traded in over a decade?',
                 'What sold this week?']);

    paint(
      '<p class="cmi-eyebrow">' + (owner ? 'For owners' : 'For buyers') + '</p>' +
      '<h2 class="cmi-h">' + head + '</h2>' +
      '<p class="cmi-sub">' + pitch + '</p>' +
      (owner ? ledgerHtml() : '') +
      (rows ? '<div class="cmi-ans">' + rows + '</div>' : '') +
      '<div class="cmi-thread"></div>' +
      '<div class="cmi-ask">' +
        '<p class="cmi-ans-q">Ask anything \u2014 answered from the recorded sales, free.</p>' +
        chips.map(function (c) { return '<button class="cmi-chip">' + c + '</button>'; }).join('') +
        '<div class="cmi-field" style="margin-top:6px">' +
          '<input type="text" class="cmi-q" placeholder="' +
            (owner ? 'e.g. what did 12B last sell for?' : 'e.g. what\u0027s cheapest in Mission Bay?') +
            '" aria-label="Ask a question">' +
          '<button class="cmi-btn cmi-send">Ask</button>' +
        '</div>' +
      '</div>' +
      '<button class="cmi-alt" data-skip>Keep browsing</button>'
    );
    wireAsk(name);
    track('intent_answered', { door: chosen, building: slug, had_stats: !!rows });
  }

  /* ------------------------------- the dock -----------------------------
   * Once the email is in, the modal becomes a panel in the corner. The whole
   * premise is browsing while you ask, so a centred modal is exactly wrong at
   * that point - and the thread has to survive page navigation or the promise
   * of "anywhere on the site" is empty. State lives in sessionStorage.
   */
  var DOCK_KEY = 'cm_intent_dock';

  function saveDock(min) {
    try {
      sessionStorage.setItem(DOCK_KEY, JSON.stringify({
        thread: thread.slice(-16), door: chosen, slug: slug, min: !!min, name: dockName
      }));
    } catch (e) {}
  }
  function loadDock() {
    try { return JSON.parse(sessionStorage.getItem(DOCK_KEY) || 'null'); } catch (e) { return null; }
  }
  function clearDock() { try { sessionStorage.removeItem(DOCK_KEY); } catch (e) {} }

  var dockName = null, docked = false;

  function renderDock(minimised) {
    docked = true;
    injectCss();
    hideLauncher();
    if (!boxEl) {
      backEl = null;
      boxEl = document.createElement('div');
      boxEl.className = 'cmi';
      document.body.appendChild(boxEl);
      requestAnimationFrame(function () { boxEl.classList.add('on'); });
    }
    // the backdrop goes away - the page must be usable
    if (backEl && backEl.parentNode) { backEl.parentNode.removeChild(backEl); backEl = null; }
    boxEl.classList.add('cmi-docked');
    boxEl.classList.toggle('cmi-min', !!minimised);

    var msgs = thread.map(function (m) {
      return m.h ? '' : m.role === 'user'
        ? '<div class="cmi-msg cmi-you">' + esc(m.content) + '</div>'
        : '<div class="cmi-msg">' + renderReply(m.content, m.refs) + '</div>';
    }).join('');

    boxEl.innerHTML =
      '<div class="cmi-in">' +
        '<div class="cmi-dock-bar" data-toggle>' +
          '<span class="cmi-dock-live"></span>' +
          '<b>' + esc(dockName || 'Condo Market') + '</b>' +
          '<button class="cmi-dock-min" aria-label="' + (minimised ? 'Expand' : 'Minimise') + '">' +
            (minimised ? '\u25B4' : '\u25BE') + '</button>' +
          '<button class="cmi-dock-min" data-dock-close aria-label="Close">&times;</button>' +
        '</div>' +
        '<div class="cmi-dock-body"><div class="cmi-thread" aria-live="polite">' + msgs + '</div><div class="cmi-flow" data-flow></div></div>' +
        '<div class="cmi-dock-foot">' +
          '<div class="cmi-field">' +
            '<input type="text" class="cmi-q" placeholder="Ask anything\u2026" aria-label="Ask a question">' +
            '<button class="cmi-btn cmi-send">Ask</button>' +
          '</div>' +
          // Always present, always one tap. The per-answer button carries the
          // last question; this one is the standing offer.
          '<a class="cmi-standing" href="' + esc(smsHref(lastQuestion())) + '" data-cta="text-agent-standing">' +
            '<span class="cmi-agent-ic">\u2709</span>Text an expert local agent any time' +
          '</a>' +
        '</div>' +
      '</div>';

    var bar = boxEl.querySelector('[data-toggle]');
    bar.addEventListener('click', function (e) {
      if (e.target.hasAttribute('data-dock-close')) return;
      var nowMin = !boxEl.classList.contains('cmi-min');
      boxEl.classList.toggle('cmi-min', nowMin);
      bar.querySelector('.cmi-dock-min').textContent = nowMin ? '\u25B4' : '\u25BE';
      saveDock(nowMin);
      track('intent_dock_toggle', { minimised: nowMin });
    });
    boxEl.querySelector('[data-dock-close]').addEventListener('click', function (e) {
      e.stopPropagation();
      clearDock(); flow = null; saveFlow();
      if (boxEl && boxEl.parentNode) boxEl.parentNode.removeChild(boxEl);
      boxEl = null; docked = false;
      track('intent_dock_closed');
      showLauncher();
    });

    var input = boxEl.querySelector('.cmi-q');
    var send1 = boxEl.querySelector('.cmi-send');
    function go() { var v = input.value; if (busy) return; input.value = ''; send(v, dockName); }
    send1.addEventListener('click', go);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });

    /* the home's address: suggestions as they type */
    var lt = null, ln = 0;
    input.addEventListener('input', function () {
      clearTimeout(lt); var v = input.value.trim();
      if (!step() || step().kind !== 'address' || flow.a.ask || v.length < 4 || !/^\d/.test(v) || !/[a-z]/i.test(v)) return;
      lt = setTimeout(function () { var me = ++ln; lookup(v).then(function (l) { if (me === ln && step() && step().kind === 'address' && input.value.trim() === v && l.length) drawHomes(l.slice(0, 5)); }); }, 260);
    });
    boxEl.removeAttribute('aria-modal');
    renderFlow();
    scrollThread();
    saveDock(minimised);
  }

  function refreshStandingLink() {
    var el = boxEl && boxEl.querySelector('[data-cta="text-agent-standing"]');
    if (el) el.setAttribute('href', smsHref(lastQuestion()));
  }

  function scrollThread() {
    var b = boxEl && boxEl.querySelector('.cmi-dock-body');
    if (b) b.scrollTop = b.scrollHeight;
  }

  // Restore across navigation, so the conversation follows the visitor.
  function restoreDock() {
    var d = loadDock();
    if (!d || !d.thread || !d.thread.length) return false;
    thread = d.thread; chosen = d.door; dockName = d.name || null;
    asked = loadAsked();
    renderDock(!!d.min);
    track('intent_dock_restored', { messages: thread.length });
    return true;
  }

  /* ------------------------- the ask layer -------------------------------
   * First question is free and unauthenticated. Demonstrated value converts
   * far better than described value, and the only durable advantage here is
   * that the answer is specific to the building already on screen.
   * The gate lands on the SECOND question, once it has been shown to work.
   */
  /* Free answers before the email gate. Condo previously hard-coded 1 in the
     send() branch; naming it makes the two platforms comparable and stops
     the number drifting apart the next time one is tuned. */
  var FREE_ANSWERS = 3;
  var ASKED_KEY = 'cm_free_asked';
  /* Persisted for the visit. `asked` was in memory only, so every page load
     handed out a fresh allowance — tolerable at one free answer, three per
     page view indefinitely is not. sessionStorage matches City: it survives
     navigation within a visit and clears on a new one. */
  function loadAsked() {
    try { return parseInt(sessionStorage.getItem(ASKED_KEY), 10) || 0; } catch (e) { return 0; }
  }
  function saveAsked(n) {
    try { sessionStorage.setItem(ASKED_KEY, String(n)); } catch (e) {}
  }
  var thread = [], asked = loadAsked();

  function wireAsk(name) {
    var skip = boxEl.querySelector('[data-skip]');
    if (skip) skip.addEventListener('click', function () { close('skip'); });

    Array.prototype.forEach.call(boxEl.querySelectorAll('.cmi-chip'), function (c) {
      c.addEventListener('click', function () { send(c.textContent, name); });
    });
    var input = boxEl.querySelector('.cmi-q');
    var send1 = boxEl.querySelector('.cmi-send');
    if (send1) send1.addEventListener('click', function () { send(input.value, name); });
    if (input) input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') send(input.value, name);
    });
  }

  // The API rejects unknown fields on a message ("messages.N.refs: Extra inputs
  // are not permitted"), so refs are kept locally for rendering links on a
  // restored dock but stripped before the thread is sent upstream. Every first
  // question worked and every follow-up 400'd until this.
  function wireThread() {
    var l = thread.slice(-12).filter(function (m) { return !m.p; });      // name and email never go to the model
    while (l.length && l[0].role !== 'user') l.shift();
    l = l.map(function (m) { return { role: m.role, content: m.content }; });
    /* the page asks its own follow-up after the answer, so the answer should not close with one too */
    if (MID) l.unshift({ role: 'user', content: 'A note from the page, for every reply here: answer exactly what was asked, lead with the one fact that matters most, and keep it under 120 words unless I ask for a list. After your reply the page asks the visitor a question of its own and can pass them to ' + AG + ', so do not end with an offer or a question.' + (bInfo && bInfo.slug === buildingSlug() ? ' I am on the page for ' + bInfo.name + ' at ' + bInfo.addr + ' (building slug: ' + bInfo.slug + '), so \u201chere\u201d and \u201cthis building\u201d mean that building.' : '') }, { role: 'assistant', content: 'Understood.' });
    return l;
  }

  /* ---------------------------- text the agent ---------------------------
   * An sms: deep link opens the visitor's OWN messaging app with Tim's number
   * and the body pre-filled. No provider, no server, no captured contact
   * details - they text from their own phone, so Tim gets a real thread he can
   * reply to normally.
   *
   * Platform quirk: iOS wants sms:NUMBER&body=..., Android wants
   * sms:NUMBER?body=... The "?&" form is the one that works on both.
   * Desktop generally has no sms: handler, so the button is swapped for
   * copy-to-clipboard there rather than leading somewhere dead.
   */
  /* 20 Oct 2026: the agent and the brand come from the page (window.__CM_AGENT__, set by the worker for
     the market the page is on). The literals are the fallback for a page served without them. The number
     was pinned to Tim and the text said "SF Condo Market" on Silicon Valley too. */
  var PAGE_AGENT = (typeof window.__CM_AGENT__ === 'object' && window.__CM_AGENT__) || {};
  var AGENT_PHONE = PAGE_AGENT.phone || '+14156919272';
  var AGENT_LABEL = 'an expert local agent';
  var MARKET_BRAND = PAGE_AGENT.brand || ((typeof window.__CM_MARKET__ === 'string' && window.__CM_MARKET__.indexOf('silicon') !== -1) ? 'Condo Market Silicon Valley' : 'SF Condo Market');
  var MARKET_SLUG = (typeof window.__CM_MARKET__ === 'string' && window.__CM_MARKET__) || null;

  /* ---------------------------- text the agent ---------------------------
   * A real <a href="sms:"> on EVERY platform — one tap, native messaging app,
   * their own number, body pre-filled. No provider, no server, no captured
   * contact details.
   *
   * URL form: sms:NUMBER?&body=TEXT
   *   iOS 8+   wants sms:NUMBER&body=...
   *   Android  wants sms:NUMBER?body=...
   *   macOS    Messages handles either
   * The combined "?&" satisfies all three. An earlier version assumed desktop
   * had no handler and shipped copy-to-clipboard instead, which is strictly
   * worse on a Mac — where Messages opens the same as on a phone.
   *
   * Windows and Linux may genuinely have no sms: handler. Rather than detect
   * the OS (unreliable, and Windows Phone Link does register one), we let the
   * click happen and watch: if the page never loses focus, nothing opened, so
   * a copy fallback is revealed. Detection by consequence, not by user agent.
   */
  function smsBody(question) {
    var q = String(question || '').trim();
    var lead = 'Hi, I was on ' + MARKET_BRAND + ' and had a question:';
    return q ? (lead + ' ' + q) : (lead + ' ');
  }

  function smsHref(question) {
    return 'sms:' + AGENT_PHONE + '?&body=' + encodeURIComponent(smsBody(question));
  }

  function lastQuestion() {
    for (var i = thread.length - 1; i >= 0; i--) {
      if (thread[i].role === 'user') return thread[i].content;
    }
    return '';
  }

  function agentButton() {
    var q = lastQuestion();
    return '<div class="cmi-agent-box">' +
             '<a class="cmi-agent" href="' + esc(smsHref(q)) + '" data-cta="text-agent">' +
               '<span class="cmi-agent-ic">\u2709</span>' +
               (q ? 'Text an expert local agent this question' : 'Text an expert local agent') +
             '</a>' +
             '<button class="cmi-agent-alt" data-copy-sms hidden>' +
               'Messaging app didn\u0027t open \u2014 copy the message instead' +
             '</button>' +
           '</div>';
  }

  function wireAgentButton(scope) {
    var root = scope || boxEl;
    if (!root) return;
    var link = root.querySelector('a[data-cta="text-agent"]');
    var standing = root.querySelector('a[data-cta="text-agent-standing"]');
    if (standing) standing.addEventListener('click', function () {
      track('agent_text_clicked', { source: 'standing', had_question: !!lastQuestion() });
    });
    var alt  = root.querySelector('[data-copy-sms]');

    if (link) {
      link.addEventListener('click', function () {
        track('agent_text_clicked', { had_question: !!lastQuestion() });
        // If the OS handed off to a messaging app the page loses focus. Still
        // visible a beat later means nothing opened — offer the fallback then,
        // rather than cluttering the UI for the majority where it works.
        var hiddenSince = false;
        function onHide() { if (document.visibilityState === 'hidden') hiddenSince = true; }
        document.addEventListener('visibilitychange', onHide);
        setTimeout(function () {
          document.removeEventListener('visibilitychange', onHide);
          if (!hiddenSince && !document.hidden && alt) {
            alt.hidden = false;
            track('agent_text_no_handler', {});
          }
        }, 1400);
      });
    }

    if (alt) {
      alt.addEventListener('click', function () {
        var text = smsBody(lastQuestion());
        function done() { alt.textContent = 'Copied \u2014 text ' + AGENT_PHONE; }
        try {
          if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, done);
          else done();
        } catch (e) { done(); }
        track('agent_text_copied', {});
      });
    }
  }

  function threadEl() { return boxEl.querySelector('.cmi-thread'); }

  /* ================= THE QUESTIONS THE CHAT ASKS (Tim, 23 and 24 Dec 2026) =================
     "they want a valuation, we need to ask address, property condition, any updates made, etc > then the Agent will provide an
     opinion of value"; "the goal is ALWAYS to get a new user/new lead"; "san francisco should be updated too".
     The same conversation as the city sites' mkt-chat.js, worded for condos. One question at a time, answered by a tap or by
     typing; name and email last. Nothing here ever states, brackets or hints at a value: that is the agent's. The finished set
     goes through capture_lead on the City Markets platform (this market's desk lives there), which alerts the agent, replies to
     the person and opens their free account. */
  var CITY_URL = 'https://qinuukntpyulqjzndnho.supabase.co/rest/v1/rpc/';
  var CITY_KEY = 'sb_publishable_1CzH1AWkEzy1WjMvZqwlhA_xiay_wJ2';
  var MSLUG = MARKET_SLUG || 'san-francisco-condo-market';
  var MID = { 'san-francisco-condo-market': 5, 'silicon-valley-condo-market': 6 }[MSLUG] || null;
  var AG = PAGE_AGENT.first || 'Tim';
  var CITY = MSLUG.indexOf('silicon') === 0 ? 'Silicon Valley' : 'San Francisco';
  var FLOW_KEY = 'cm_chat_flow', busy = false;
  var flow = null;      // { k: which set, i: step, a: answers, q: what they asked, w: waiting on who they are }
  try { flow = JSON.parse(sessionStorage.getItem(FLOW_KEY) || 'null'); } catch (e) {}
  function saveFlow() { try { if (flow) sessionStorage.setItem(FLOW_KEY, JSON.stringify(flow)); else sessionStorage.removeItem(FLOW_KEY); } catch (e) {} }
  function mem(k, v) { try { if (v === undefined) return sessionStorage.getItem('cm_chat_' + k); sessionStorage.setItem('cm_chat_' + k, String(v)); } catch (e) {} return null; }

  var VALUE_RX = /\bworth\b.{0,40}\b(my|our) (home|house|condo|place|property|loft|townhouse|townhome|unit|apartment)\b|\b(my|our|this|the) (home|house|condo|place|property|loft|townhouse|townhome|unit|apartment)\b.{0,24}\b(worth|sell for|go for|valued?)\b|\b(value|valuation|appraisal|appraise|estimate|zestimate|price)\b.{0,14}\b(of|for|on)? ?\b(my|our) (home|house|condo|place|property|loft|townhouse|townhome|unit|apartment)\b|\b(home|house|condo|property) (valuation|value estimate)\b|\bis \d{1,6} [a-z0-9 .#'-]{3,50} worth\b/i;
  function wantsValue(t) { return VALUE_RX.test(t) && !/\b(did|last|sold)\b/i.test(t); }
  function isQuestion(t) { return /\?\s*$/.test(t) || /^(what|how|when|where|why|who|which|can|could|do|does|did|is|are|should|will|tell me|show me)\b/i.test(t); }

  function cityRpc(fn, body) {
    return fetch(CITY_URL + fn, { method: 'POST', headers: { apikey: CITY_KEY, Authorization: 'Bearer ' + CITY_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.json(); });
  }
  var ORD = { first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th', seventh: '7th', eighth: '8th', ninth: '9th', tenth: '10th' };
  function tidy(v) {
    return String(v || '').replace(/,?\s*(san francisco|ca|california)\b.*$/i, '').replace(/\b(apt|apartment|unit|suite|ste|no)\b\.?\s*/ig, ' ')
      .replace(/[#,]/g, ' ').replace(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/ig, function (w) { return ORD[w.toLowerCase()]; }).replace(/\s+/g, ' ').trim();
  }
  function nice(a) { return String(a || '').replace(/#(\S+)/, function (m, u) { return '#' + u.toUpperCase(); }); }
  function rawLookup(q) { return cityRpc('home_app_lookup', { p_market_id: MID, p_q: q }).then(function (l) { return (Array.isArray(l) ? l : []).filter(function (h) { return h && h.s; }); }).catch(function () { return []; }); }
  /* "201 folsom 10a" has no "st" in it: when the plain search misses, the unit is tried against the street's own entries */
  function lookup(v) {
    var q = tidy(v);
    return rawLookup(q).then(function (l) {
      var m = q.match(/^(\d+\s+.+?)\s+(\S*\d\S*)$/);
      if (l.length || !m) return l;
      return rawLookup(m[1]).then(function (s) { return s.length ? rawLookup(s[0].a.replace(/\s*#.*$/, '') + ' ' + m[2]) : []; });
    });
  }
  function factLine(h) {
    var f = []; if (h.b) f.push(h.b + ' bed'); if (h.ba) f.push(h.ba + ' bath'); if (h.sf) f.push(Number(h.sf).toLocaleString('en-US') + ' sq ft');
    return f.join(', ');
  }
  /* the building on this page, with its street address: units are looked up by address */
  var bInfo = null;
  function building(sl) {
    if (!sl) return Promise.resolve(null);
    if (bInfo && bInfo.slug === sl) return Promise.resolve(bInfo);
    var c = creds();
    return fetch(c.url + '/rest/v1/buildings?select=slug,display_name,canonical_address&slug=eq.' + encodeURIComponent(sl), { headers: { apikey: c.key, Authorization: 'Bearer ' + c.key } })
      .then(function (r) { return r.ok ? r.json() : []; }).then(function (l) { var b = l && l[0]; bInfo = b && /^\d/.test(b.canonical_address || '') ? { slug: b.slug, name: b.display_name || b.canonical_address, addr: b.canonical_address } : null; return bInfo; }).catch(function () { return null; });
  }
  function byName(v) {
    var m = v.match(/^(.*?)[\s,#]+(\S*\d\S*)$/), nm = (m ? m[1] : v).trim(), un = m ? m[2] : '';
    if (/^\d/.test(nm) || nm.length < 3) return Promise.resolve(null);
    return rpc('search_buildings_for_signup', { p_market_slug: MSLUG, p_query: nm.replace(/^the\s+/i, ''), p_limit: 2 })
      .then(function (l) { return l && l.length ? building(l[0].slug) : null; }).then(function (b) { return b ? { b: b, unit: un } : null; }).catch(function () { return null; });
  }

  /* each step: say(a) = the question; opts = taps; many = several taps; type = the box's hint; back(v, a) = what the chat says to the answer */
  var FREE_ACCT = 'A sign-in link for your free ' + CITY + ' account is on its way there too.';
  var SETS = {
    value: { intent: 'valuation', door: 'owner', done: function (a) {
        return '**' + AG + ' has everything you told me.** Your Comp Report and ' + AG + '\u2019s opinion of value will come to ' + a.email + '. ' + FREE_ACCT + (a.bslug ? '\n\nWhile you wait, [your building\u2019s page](/building/' + a.bslug + '/) has its sales and history.' : ''); },
      steps: [
        { id: 'home', kind: 'address', type: 'Address and unit', say: function (a) { return a.ask ? 'Is it ' + a.ask + '?' : a.at ? 'Which unit is yours at ' + a.at + '?' : 'What\u2019s the address, with your unit number?'; } },
        { id: 'facts', skip: function (a) { return !a.facts; }, say: function (a) { return 'The public record has ' + a.facts + '. Is that still right?'; }, opts: ['Yes, that\u2019s right', 'No, it\u2019s changed'], type: 'Or tell me what\u2019s different',
          more: function (v) { return /^No, it/.test(v) ? 'What\u2019s different? An extra bath, a combined unit and enclosed outdoor space all matter.' : ''; },
          back: function (v) { return /^Yes/.test(v) ? '' : 'Thanks. The record often misses that, and it changes which sales are a fair match.'; } },
        { id: 'condition', say: function () { return 'How would you describe the condition?'; }, opts: ['Mostly original', 'Well kept, some of it dated', 'Updated in the last 10 years', 'Fully remodeled', 'Needs work'], type: 'Or describe it in your words',
          back: function (v) { return { 'Mostly original': 'Good to know. ' + AG + ' can weigh it against units that sold in similar shape, not the remodeled ones.', 'Needs work': 'That helps. It would be misleading to set it beside units that sold finished.',
            'Fully remodeled': 'Then the finished units are the ones to look at first.' }[v] || 'That\u2019s the part no public record can see.'; } },
        { id: 'updates', many: true, say: function () { return 'What\u2019s been updated? Tap all that apply.'; }, opts: ['Kitchen', 'Bathrooms', 'Floors', 'Windows', 'Laundry in the unit', 'Heating or air', 'Built-ins or closets', 'Layout'], none: 'Nothing recent', type: 'Add roughly when, if you know', back: function () { return ''; } },
        { id: 'standout', say: function () { return 'What would a buyer notice that I can\u2019t see from here? The view, which way it faces, parking, outdoor space, street noise, an assessment coming up.'; }, opts: ['Nothing to add'], type: 'Type anything that matters', back: function (v) { return v === 'Nothing to add' ? '' : 'Noted. I\u2019ll pass that on exactly as you wrote it.'; } },
        { id: 'reason', say: function () { return 'Last one before I hand this over: what\u2019s behind the question?'; }, opts: ['I may sell in the next few months', 'I may sell in a year or so', 'Refinance, estate or family matter', 'I\u2019m thinking of buying it', 'Just curious', 'It\u2019s already listed with an agent'], type: 'Or say it your way',
          back: function (v) { return { 'I may sell in the next few months': 'Then it\u2019s worth knowing before you spend anything on the place. ' + AG + ' can tell you what to do first and what to leave alone.', 'Refinance, estate or family matter': 'Good to know. If a lender or a court needs a formal appraisal, ' + AG + ' can tell you, because this is not one.',
            'I\u2019m thinking of buying it': AG + ' can read the sales with you before you write a number.' }[v] || ''; },
          stop: function (v) { return /already listed/.test(v) ? 'Then your own agent is the right person for that opinion, and I won\u2019t get in the middle of it. I can still show you what has sold in the building. Just ask.' : ''; } },
        { id: 'contact', kind: 'contact', say: function () { return 'That\u2019s what ' + AG + ' needs. Where should your Comp Report go?'; },
          note: function (a) { return AG + ' will read the sales in and around ' + (a.address || 'your building') + ' against what you told me and send a Comp Report with an opinion of value. It also opens your free account.'; } }
      ] },
    buy: { intent: 'interest', door: 'buyer', done: function (a) { return '**' + AG + ' has your list.** You\u2019ll hear back at ' + a.email + '. ' + FREE_ACCT; },
      steps: [
        { id: 'looking for', say: function () { return 'What size are you hoping to find?'; }, opts: ['Studio', '1 bedroom', '2 bedrooms', '3 or more', 'Flexible'], type: 'Or type it', back: function () { return ''; } },
        { id: 'where', say: function () { return 'Any neighborhoods or buildings in mind?'; }, opts: ['Open to any'], type: 'For example, South Beach or Mission Bay', back: function () { return ''; } },
        { id: 'budget', say: function () { return 'What are you comfortable spending? A rough number is fine.'; }, opts: ['I\u2019d rather not say yet'], type: 'For example, up to 1.2 million', back: function () { return ''; } },
        { id: 'must have', say: function () { return 'What would make you say yes to one? Parking, a view, outdoor space, room for a dog, lower dues.'; }, opts: ['Open to anything'], type: 'Type what matters most', back: function (v) { return v === 'Open to anything' ? '' : 'That\u2019s useful. Any unit here can receive an offer, listed or not, so ' + AG + ' isn\u2019t limited to what\u2019s for sale today.'; } },
        { id: 'timing', say: function () { return 'And when would you like to be in?'; }, opts: ['As soon as I find it', 'Within six months', 'Just starting to look'], type: 'Or type it', back: function () { return ''; } },
        { id: 'contact', kind: 'contact', say: function () { return 'Where should ' + AG + ' write to you?'; }, note: function () { return AG + ' will look at what fits, on the market and off it, and reply to you. It also opens your free account.'; } }
      ] },
    invest: { intent: 'interest', door: 'buyer', done: function (a) { return '**' + AG + ' has your list.** You\u2019ll hear back at ' + a.email + '. ' + FREE_ACCT; },
      steps: [
        { id: 'looking for', say: function () { return 'Which is closest?'; }, opts: ['A condo to rent out', 'I own a rental here', 'A whole building'], type: 'Or describe it',
          back: function (v) { return v === 'A condo to rent out' ? 'Condos offered to investors are on [the Investor Exchange](/investor-exchange/).' : ''; } },
        { id: 'budget', say: function (a) { return /own a rental/.test(a['looking for'] || '') ? 'What would help you most with it right now?' : 'What size of deal are you looking for?'; }, opts: ['I\u2019d rather not say yet'], type: 'Type a line or two', back: function () { return ''; } },
        { id: 'timing', say: function () { return 'When are you hoping to act?'; }, opts: ['Ready now', 'Within six months', 'Just looking'], type: 'Or type it', back: function () { return ''; } },
        { id: 'contact', kind: 'contact', say: function () { return 'Where should ' + AG + ' write to you?'; }, note: function () { return AG + ' will reply with what fits. It also opens your free account.'; } }
      ] },
    /* three free answers, then a name and an email; the question that was waiting is answered straight after */
    more: { intent: 'contact', go: 'Answer my question', done: function () { return 'Thank you. Your answer is next, and a sign-in link for your free ' + CITY + ' account is on its way to your inbox.'; },
      steps: [{ id: 'contact', kind: 'contact', say: function () { return 'I can answer that one. First, where can ' + AG + ' reach you? ' + AG + ' sees what gets asked here and can add what the record can\u2019t show.'; }, note: function () { return 'You can keep asking as much as you like after this. It also opens your free account.'; } }] }
  };

  function show(m) {
    var t = threadEl(); if (!t) return;
    t.insertAdjacentHTML('beforeend', m.role === 'user' ? '<div class="cmi-msg cmi-you">' + esc(m.content) + '</div>' : '<div class="cmi-msg">' + renderReply(m.content, m.refs) + '</div>');
  }
  function say(t, hide) { var m = { role: 'assistant', content: t, f: 1 }; if (hide) m.p = 1; thread.push(m); show(m); saveDock(false); }
  function heard(t, hide) { var m = { role: 'user', content: t, f: 1 }; if (hide) m.p = 1; thread.push(m); show(m); saveDock(false); }
  function step() { return flow && !flow.w && SETS[flow.k] ? SETS[flow.k].steps[flow.i] : null; }
  function box() { return boxEl && boxEl.querySelector('.cmi-q'); }
  function hint(t) { var i = box(); if (i) i.placeholder = t || 'Ask anything\u2026'; }
  function host() { return boxEl && boxEl.querySelector('[data-flow]'); }
  function dropAgent() { var p = boxEl && boxEl.querySelector('.cmi-agent-wrap'); if (p) p.remove(); }

  function startFlow(k, q, lead, guess) {
    flow = { k: k, i: 0, a: {}, q: q || '' }; saveFlow(); dropAgent();
    track('intent_shown', { surface: 'questions', set: k });
    if (SETS[k].door) { chosen = SETS[k].door; storePersona(chosen); }
    if (lead) say(lead);
    if (k !== 'value') return askStep();
    /* what the page or the question already says about the home is not asked again */
    var um = location.pathname.match(/^\/building\/[^\/]+\/unit\/([^\/]+)/i);
    var F = flow; busy = true;
    if (guess) return lookup(guess).then(function (l) { busy = false; if (!stillFirst(F)) return; flow.a.pick = l.slice(0, 5); if (l.length > 5) { flow.a.at = l[0].a.replace(/\s*#.*$/, ''); flow.a.pick = null; } askStep(); });
    building(buildingSlug()).then(function (b) {
      busy = false; if (!stillFirst(F)) return;
      if (!b) return askStep();
      flow.a.at = b.addr; flow.a.bslug = b.slug;
      if (!um) return askStep();
      return lookup(b.addr + ' ' + decodeURIComponent(um[1]).replace(/^unit-/, '')).then(function (l) { if (!stillFirst(F)) return; if (l.length === 1) { flow.a.ask = nice(l[0].a); flow.a.pick = l; } askStep(); });
    });
  }
  function stillFirst(F) { return flow === F && flow.i === 0; }
  function askStep() {
    var st = step(); while (st && st.skip && st.skip(flow.a)) { flow.i++; st = step(); }
    saveFlow(); if (!st) return; say(st.say(flow.a)); renderFlow();
  }
  function endFlow(t, hide) { flow = null; saveFlow(); hint(); if (t) say(t, hide); renderFlow(); }
  function answerStep(v, shown) {
    var st = step(); if (!st || busy) return;
    v = String(v || '').trim().slice(0, 700); if (!v) return;
    heard(shown || v);
    if (st.more && !flow.m) { var m = st.more(v); if (m) { flow.m = 1; saveFlow(); say(m); renderFlow(); return; } }
    flow.m = 0; if (st.id === 'facts') flow.a.facts_said = v; else flow.a[st.id] = v; track('intent_chose', { set: flow.k, step: st.id });
    var end = st.stop && st.stop(v); if (end) { mem('done', 1); endFlow(end); return; }
    var b = st.back ? st.back(v, flow.a) : ''; flow.i++;
    if (b) { var nx = step(); if (nx && !(nx.skip && nx.skip(flow.a))) { saveFlow(); say(b + '\n\n' + nx.say(flow.a)); renderFlow(); return; } say(b); }
    askStep();
  }
  function pickHome(h) {
    var ib = box(); if (ib) ib.value = '';
    flow.a.address = nice(h.a); flow.a.slug = h.s; flow.a.facts = factLine(h); flow.a.pick = null;
    answerStep(flow.a.address);
  }
  function typedAddress(v) {
    var bare = /^#?\s*(unit\s+|apt\s+)?[a-z]{0,3}-?\d{0,5}[a-z]{0,2}$/i.test(v) && /\d/.test(v), F = flow;
    if (bare && !flow.a.at) {      // a unit number alone means the building on this page, never every 10A in the city
      return building(buildingSlug()).then(function (b) {
        if (flow !== F || !step() || step().kind !== 'address') return;
        if (b) { flow.a.at = b.addr; flow.a.bslug = b.slug; return typedAddress(v); }
        heard(v); say('And the building\u2019s name or street address?'); renderFlow();
      });
    }
    lookup(bare && flow.a.at ? flow.a.at + ' ' + v : v).then(function (l) {
      if (!step() || step().kind !== 'address') return;
      if (l.length === 1) return pickHome(l[0]);
      if (l.length > 5 && !bare) { flow.a.at = l[0].a.replace(/\s*#.*$/, ''); flow.a.pick = null; flow.a.ask = ''; saveFlow(); heard(v); say('That\u2019s a big building. Which unit is yours at ' + flow.a.at + '?'); renderFlow(); return; }
      if (l.length) { flow.a.pick = l.slice(0, 5); flow.a.ask = ''; saveFlow(); renderFlow(); return; }
      (bare ? Promise.resolve(null) : byName(v)).then(function (n) {
        if (!step() || step().kind !== 'address') return;
        if (n) { flow.a.at = n.b.addr; flow.a.bslug = n.b.slug; flow.a.ask = ''; saveFlow(); if (n.unit) return typedAddress(n.unit); heard(v); say(n.b.name + ', at ' + n.b.addr + '. Which unit is yours?'); renderFlow(); return; }
        var full = bare && flow.a.at ? flow.a.at + ' #' + v.replace(/^#\s*/, '').toUpperCase() : v;
        heard(v); say('I don\u2019t have that one in the ' + CITY + ' condo record. Check the number, or I can pass it to ' + AG + ' as you typed it.');
        host().innerHTML = '<div class="cmi-opts"><button class="cmi-opt" data-use>Use \u201c' + esc(full) + '\u201d</button></div>' + QUIET; wireStop(); scrollThread();
        host().querySelector('[data-use]').addEventListener('click', function () { flow.a.address = full; flow.a.slug = ''; answerStep(full); });
      });
    });
  }

  var QUIET = '<button class="cmi-quiet" data-stop>Not now</button>';
  function each(sel, fn) { [].forEach.call(host().querySelectorAll(sel), fn); }
  function wireStop() { each('[data-stop]', function (b) { b.addEventListener('click', function () { heard('Not now'); track('intent_dismissed', { step: 'questions', reason: 'not_now' }); mem('hold', asked + 2); endFlow('No problem. Ask me anything else, and we can pick this up whenever you like.'); }); }); }
  function optHtml(l) { return '<div class="cmi-opts">' + l.map(function (o) { return '<button class="cmi-opt">' + esc(o) + '</button>'; }).join('') + '</div>'; }
  function drawHomes(l) {
    host().innerHTML = '<div class="cmi-opts">' + l.map(function (h, i) { var f = factLine(h); return '<button class="cmi-opt cmi-home" data-h="' + i + '">' + esc(nice(h.a)) + (f ? '<small>' + esc(f) + '</small>' : '') + '</button>'; }).join('') + '</div>' + QUIET;
    each('[data-h]', function (b) { b.addEventListener('click', function () { pickHome(l[+b.getAttribute('data-h')]); }); }); wireStop(); scrollThread();
  }
  function renderFlow() {
    var el = host(); if (!el) return;
    if (!flow) { el.innerHTML = ''; hint(); scrollThread(); return; }
    if (flow.w) renderWho(el); else renderStep(el, step());
    scrollThread();
    /* a form taller than the panel opens at its top, not its button */
    var cd = el.querySelector('.cmi-card'), bd = boxEl.querySelector('.cmi-dock-body');
    if (cd && cd.offsetHeight + 60 > bd.clientHeight) bd.scrollTop += cd.getBoundingClientRect().top - bd.getBoundingClientRect().top - 12;
  }
  function renderStep(el, st) {
    if (!st) { flow = null; saveFlow(); el.innerHTML = ''; return; }
    hint(st.type);
    if (st.kind === 'address') {
      if (flow.a.ask && flow.a.pick) {
        el.innerHTML = '<div class="cmi-opts"><button class="cmi-opt" data-y>Yes, that one</button><button class="cmi-opt" data-n>A different home</button></div>' + QUIET;
        el.querySelector('[data-y]').addEventListener('click', function () { pickHome(flow.a.pick[0]); });
        el.querySelector('[data-n]').addEventListener('click', function () { heard('A different home'); flow.a.ask = ''; flow.a.at = ''; flow.a.bslug = ''; flow.a.pick = null; saveFlow(); say(st.say(flow.a)); renderFlow(); });
        return wireStop();
      }
      if (flow.a.pick && flow.a.pick.length) return drawHomes(flow.a.pick);
      el.innerHTML = QUIET; return wireStop();
    }
    if (st.kind === 'contact') return renderContact(el, st);
    if (flow.m) { el.innerHTML = QUIET; hint('Tell me what\u2019s different'); return wireStop(); }
    if (st.many) {
      var on = flow.a._on || (flow.a._on = []);
      el.innerHTML = optHtml(st.opts) + '<div class="cmi-opts"><button class="cmi-btn" data-go>' + (on.length ? 'Continue' : esc(st.none)) + '</button></div>';
      each('.cmi-opt', function (b) { b.setAttribute('aria-pressed', String(on.indexOf(b.textContent) > -1)); b.addEventListener('click', function () {
        var v = b.textContent, i = on.indexOf(v); if (i > -1) on.splice(i, 1); else on.push(v); saveFlow(); b.setAttribute('aria-pressed', String(i < 0)); el.querySelector('[data-go]').textContent = on.length ? 'Continue' : st.none; }); });
      el.querySelector('[data-go]').addEventListener('click', function () { answerStep(on.length ? on.join(', ') : st.none); });
      return;
    }
    el.innerHTML = optHtml(st.opts) + (flow.i ? '' : QUIET);
    each('.cmi-opt', function (b) { b.addEventListener('click', function () { answerStep(b.textContent); }); }); wireStop();
  }

  function renderContact(el, st) {
    hint('Or ask me something else');
    var S = SETS[flow.k], cta = S.go || ('Send it to ' + AG);
    el.innerHTML = '<form class="cmi-card" novalidate><label>Name<input data-n name="name" type="text" autocomplete="name" maxlength="100"></label>' +
      '<label>Email<input data-e name="email" type="email" autocomplete="email" inputmode="email" autocapitalize="off" autocorrect="off" spellcheck="false" maxlength="160"></label>' +
      '<label><span>Phone <i>(optional)</i></span><input data-p name="tel" type="tel" autocomplete="tel" maxlength="30"></label>' +
      '<button type="submit" class="cmi-btn" data-go>' + esc(cta) + '</button><p class="cmi-err" role="alert" hidden></p><p>' + esc(st.note(flow.a)) + '</p></form>' + QUIET;
    var n = el.querySelector('[data-n]'), e = el.querySelector('[data-e]'), ph = el.querySelector('[data-p]'), go = el.querySelector('[data-go]'), er = el.querySelector('.cmi-err');
    e.value = rememberedEmail(); wireStop(); track('intent_shown', { surface: 'questions_contact', set: flow.k });
    function bad(t, f) { er.textContent = t; er.hidden = false; go.disabled = false; go.textContent = cta; if (f) f.focus(); }
    el.querySelector('form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var nm = n.value.trim(), em = e.value.trim().toLowerCase(), pn = ph.value.trim();
      if (!nm) return bad('Please add your name so ' + AG + ' knows who to write to.', n);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(em)) return bad('That email doesn\u2019t look right. Please check it.', e);
      er.hidden = true; go.disabled = true; go.textContent = 'Sending\u2026';
      var a = flow.a, lines = [], q = flow.q, k = flow.k;
      if (k === 'value') lines.push('Wants a Comp Report and your opinion of value for ' + a.address + '.' + (a.slug ? '' : ' (Not found in the record: typed by the visitor.)'));
      S.steps.forEach(function (x) { if (x.kind || !a[x.id] && x.id !== 'facts') return; if (x.id === 'facts') { if (a.facts) lines.push('The record says ' + a.facts + '. They said: ' + (a.facts_said || '')); } else lines.push(x.id.charAt(0).toUpperCase() + x.id.slice(1) + ': ' + a[x.id]); });
      if (pn) lines.push('Phone: ' + pn); if (q) lines.push((k === 'more' ? 'Asked: ' : 'First asked: ') + q);
      lines.push('On this page: https://' + location.host + location.pathname);
      track('intent_email_submitted', { door: chosen, set: k });
      cityRpc('capture_lead', { p_email: em, p_intent: S.intent, p_name: nm, p_property_slug: a.slug || null, p_message: lines.join(' \u00b7 ').slice(0, 1990), p_source: 'site_chat', p_market_id: MID }).then(function () {
        rememberEmail(em); if (k !== 'more') mem('done', 1); track('intent_email_captured', { door: chosen, surface: 'questions', set: k });
        /* ties the email to this visitor's questions on this platform, so the desk's transcript carries a name */
        rpc('capture_intent_lead', { p_email: em, p_intent: S.door || (chosen === 'owner' ? 'owner' : 'buyer'), p_building_slug: a.bslug || buildingSlug(), p_path: location.pathname, p_session_id: (window.cmSessionId || null), p_market_slug: MSLUG }).catch(function () {});
        a.email = em; heard(nm + ', ' + em, true); endFlow(S.done(a), true);
        if (k === 'more' && q) ask(q, true);
      }).catch(function (x) { bad('That didn\u2019t go through. Please try again.'); track('intent_email_failed', { surface: 'questions', reason: String(x && x.message || 'network').slice(0, 80) }); });
    });
  }

  /* after an answer: one question about them, worded for what they asked and the page they are on */
  function whoAsk(q) {
    var typed = /^\d{1,5}\s+[a-z0-9]/i.test(q) && !isQuestion(q);
    if (/\b(looking|want|need|hoping) (to rent|for a rental)\b|\bfor rent\b/i.test(q)) return null;
    if (typed) return { g: q, t: 'What brings you to ' + tidy(q).replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }) + '?', o: [['I own there', 'value'], ['I\u2019d like to buy there', 'buy'], ['Just looking', '']] };
    if (/\b(rental|tenant|1031|invest\w*|cap rate|landlord)\b/i.test(q) || /^\/investor-exchange/.test(location.pathname)) return { t: 'Are you looking at this as an investor?', o: [['Yes, I invest', 'invest'], ['I own a home here', 'value'], ['Just looking', '']] };
    if (buildingSlug()) return { t: 'Do you own in this building, or are you thinking of buying here?', o: [['I own here', 'value'], ['I\u2019d like to buy here', 'buy'], ['Just looking', '']] };
    if (chosen === 'owner') return { t: 'Those are figures for the whole market. Would it help to know where your own place fits?', o: [['Yes, look at my home', 'value'], ['Not right now', '']] };
    if (chosen === 'buyer') return { t: 'Are you looking to buy in ' + CITY + '?', o: [['Yes, I\u2019m looking', 'buy'], ['I own a home here', 'value'], ['Just looking', '']] };
    return { t: 'So I can point you to what\u2019s useful: which one is you?', o: [['I own a home here', 'value'], ['I\u2019m looking to buy', 'buy'], ['I invest', 'invest'], ['Just looking', '']] };
  }
  function qualify(q) {
    if (!MID || flow || mem('done') || asked < Number(mem('hold') || 1)) return false;
    var w = whoAsk(q); if (!w) return false;
    flow = { w: w, q: q, a: {} }; saveFlow(); say(w.t); renderFlow(); track('intent_shown', { surface: 'who' }); return true;
  }
  function pickWho(i) {
    var o = flow.w.o[i], q = flow.q, g = flow.w.g; heard(o[0]); track('intent_chose', { door: o[1] || 'none', surface: 'who' });
    if (!o[1]) { mem('hold', asked + 2); return endFlow('Fair enough. Ask me anything about ' + CITY + ' condos.'); }
    startFlow(o[1], q, o[1] === 'value' ? 'Then the useful number isn\u2019t the building\u2019s, it\u2019s yours. ' + AG + ' can give you an opinion of value, and what I can\u2019t see from the record is the condition and what you\u2019ve done to it. A few quick questions.' : '', o[1] === 'value' ? g : '');
  }
  function renderWho(el) {
    hint('Or ask me something else');
    el.innerHTML = optHtml(flow.w.o.map(function (o) { return o[0]; }));
    each('.cmi-opt', function (b, i) { b.addEventListener('click', function () { if (!busy) pickWho(i); }); });
  }

  /* everything typed or tapped comes through here */
  function send(q, name) {
    q = String(q || '').trim();
    if (!q || busy) return;
    hidePrompt();
    if (!docked) { dockName = name || dockName || 'Ask the market'; renderDock(false); }
    boxEl.classList.remove('cmi-min');
    if (flow && flow.w) {
      if (/^(yes|yep|yeah|sure)\b/i.test(q) && flow.w.o.length < 4) return pickWho(0);
      if (/^(no|nope|just looking|not (now|right now))\b/i.test(q)) return pickWho(flow.w.o.length - 1);
      flow = null; saveFlow(); renderFlow();      // they asked something instead
    }
    var st = step();
    if (st && st.kind === 'contact') {
      var e = host() && host().querySelector('[data-e]');
      if (e && /^\S+@\S+\.\S+$/.test(q)) { e.value = q; host().querySelector('[data-n]').focus(); return; }
      if (flow.k === 'more') { flow.q = q; saveFlow(); heard(q); say('Add your name and email and I\u2019ll answer that one straight away.'); renderFlow(); return; }
    } else if (st && !isQuestion(q)) return st.kind === 'address' ? typedAddress(q) : answerStep(q);
    if (MID && !flow && wantsValue(q)) {
      heard(q); track('intent_ask', { door: chosen, building: slug, q: q.slice(0, 120), set: 'value' });
      var ad = q.match(/\bis (\d{1,6} [a-z0-9 .#'-]{3,50}?) worth\b/i);
      return startFlow('value', q, 'That\u2019s an opinion of value, so it comes from ' + AG + ', a licensed agent, not from me. I can get ' + AG + ' what\u2019s needed in about a minute, because condition and updates are the part the public record can\u2019t see.', ad && ad[1]);
    }
    if (MID && !flow && !rememberedEmail() && asked >= FREE_ANSWERS) { heard(q); return startFlow('more', q); }
    ask(q);
  }

  function ask(q, again) {
    asked++; saveAsked(asked); busy = true; dropAgent();
    var t = threadEl(); if (!again) show({ role: 'user', content: q });
    var el = host(); if (el) el.innerHTML = '';
    t.insertAdjacentHTML('beforeend',
      '<div class="cmi-think" data-think><span class="cmi-dot"></span><span class="cmi-dot"></span>' +
      '<span class="cmi-dot"></span> <em data-think-label>Reading the record\u2026</em></div>');
    scrollThread();
    // Some questions need several passes over the data and genuinely take
    // 20-60s. Silence for that long reads as failure, so say what is happening.
    var timers = [[6000, 'Checking the sales history\u2026'], [18000, 'Still working. This one needs a few passes\u2026'], [40000, 'Almost there\u2026']].map(function (x) {
      return setTimeout(function () { var l = boxEl && boxEl.querySelector('[data-think-label]'); if (l) l.textContent = x[1]; }, x[0]); });
    function clear() { busy = false; timers.forEach(clearTimeout); var th = boxEl && boxEl.querySelector('[data-think]'); if (th) th.remove(); }
    track('intent_ask', { door: chosen, building: slug, q: q.slice(0, 120) });

    askAI(q, wireThread()).then(function (res) {
      clear(); if (!boxEl) return;
      if (!res || !res.ok) {
        // Name the failure. A generic shrug made a working server look broken
        // for hours; the user gets a plain sentence, the console gets specifics.
        var why = (res && res.error) || 'unknown';
        say(why.indexOf('timeout') === 0 ? 'That took too long to come back. Shorter, more specific questions answer faster. Try naming a building.'
          : why.indexOf('http') === 0 ? 'Something went wrong reaching the record. Try again in a moment.' : 'That one didn\u2019t come back. Try asking it a different way.');
        try { console.warn('[cm-intent] ask failed:', why, res && res.detail, (res && res.ms) + 'ms'); } catch (e) {}
        track('intent_ask_failed', { door: chosen, reason: why, detail: (res && res.detail) || null, ms: (res && res.ms) || null });
        asked = Math.max(0, asked - 1); saveAsked(asked);      // refund one, not all
        renderFlow(); return;
      }
      thread.push({ role: 'user', content: q }); if (again) thread[thread.length - 1].h = 1;
      var m = { role: 'assistant', content: res.reply || '', refs: res.refs || [] }; thread.push(m); show(m); saveDock(false);
      if (res.navigate && res.navigate.path) threadEl().insertAdjacentHTML('beforeend', '<a class="cmi-go" href="' + esc(res.navigate.path) + '" data-cta="intent-ai-nav">' + esc(res.navigate.label || 'Open') + ' \u2192</a>');
      track('intent_ask_answered', { door: chosen, tools: (res.tools_used || []).join(',') });
      refreshStandingLink();
      var back = step();
      if (back) { say('Back to where we were. ' + back.say(flow.a)); renderFlow(); return; }
      if (qualify(q)) return;
      // Offer the human straight after the answer, carrying their own words.
      threadEl().insertAdjacentHTML('beforeend', '<div class="cmi-agent-wrap"><p class="cmi-ans-q" style="margin:14px 0 2px">Want a person instead?</p>' + agentButton() + '</div>');
      wireAgentButton(boxEl); renderFlow();
    });
  }

  function stat(label, val) {
    return '<div class="cmi-stat"><i>' + esc(label) + '</i><b>' + esc(val) + '</b></div>';
  }

  /* ------------------------------ trigger -------------------------------
   * There is no longer a trigger. The old flow waited for three scroll
   * gestures past 1.2s, or eight seconds AFTER a scroll had already happened,
   * and was then suppressed permanently by a localStorage key with no expiry.
   * Measured result: 16 impressions against 429 sessions.
   *
   * The persona prompt now renders on first paint for every visitor. A visitor
   * who has already answered sees the launcher instead, so the question is
   * asked once per person, not once per session.
   */
  function init() {
    injectCss();
    slug = buildingSlug(); if (slug) building(slug);      // so a unit number typed later is looked up in this building

    var persona = storedPersona();
    if (persona) chosen = persona;          // personalise without asking again

    /* a conversation in progress outranks the prompt. Until 24 Dec 2026 this returned from init(), so cmMarketAsk was never
       defined on the next page and the Ask bar there did nothing. */
    var carried = restoreDock();
    var blockedBy = carried ? '' : promptSuppressedBy();
    if (carried) {
      /* the dock is already on screen */
    } else if (blockedBy) {
      /* Emitted so the change is measurable rather than assumed: if the panel
         stops appearing and nothing records why, we cannot tell a working
         suppression from a broken script. */
      if (blockedBy !== 'persona') track('intent_suppressed', { reason: blockedBy, path: location.pathname });
      showLauncher();
    } else {
      showPrompt();              // first page of the visit only
      watchScrollCollapse();
    }

    // Manual opener, for verifying in a real browser.
    window.cmIntentOpen = function () { hidePrompt(); open('manual'); };

    /* Seeded ask, for the hero bar. City Markets exposes window.mktChatAsk(q)
       and its hero drives that; this is the same contract on this platform. */
    window.cmMarketAsk = function (q) {
      q = String(q == null ? '' : q).trim();
      if (!q) return;
      send(q);
    };
    // Escape hatch for testing the prompt after choosing.
    window.cmIntentReset = function () {
      try {
        localStorage.removeItem(PERSONA_KEY);
        localStorage.removeItem(SEEN_KEY);
        localStorage.removeItem(PROMPT_SNOOZE_KEY);
        sessionStorage.removeItem(PROMPT_SESSION_KEY);
        ['cm_chat_flow', 'cm_chat_done', 'cm_chat_hold', ASKED_KEY, DOCK_KEY].forEach(function (k) { sessionStorage.removeItem(k); });
      } catch (e) {}
      chosen = null; flow = null; thread = []; asked = 0; docked = false; if (boxEl) { boxEl.remove(); boxEl = null; } hideLauncher(); if (promptEl) { promptEl.remove(); promptEl = null; } showPrompt();
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
