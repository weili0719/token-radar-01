// Token Launch Radar — dashboard app (vanilla JS, no network).
// Reads window.RADAR (written by main.ts from the frozen snapshot) and renders
// the board, the live-token view, the model/audit tab and the sandbox.
(function () {
  'use strict';
  var R = window.RADAR;
  if (!R || !R.rows) {
    document.getElementById('app').innerHTML = '<p>Dashboard data failed to load.</p>';
    return;
  }
  var meta = R.meta;
  var rows = R.rows;
  var live = R.live || [];
  var bySlug = {};
  rows.forEach(function (r) { bySlug[r.slug] = r; });

  // ---------- formatting ----------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) {
    if (n == null || !isFinite(n)) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }
  function moneyFull(n) {
    if (n == null || !isFinite(n)) return '—';
    return '$' + Math.round(n).toLocaleString('en-US');
  }
  function pct(n) {
    if (n == null || !isFinite(n)) return '—';
    return (n >= 0 ? '+' : '') + (n * 100).toFixed(1) + '%';
  }
  function chainsShort(chains) {
    if (!chains || chains.length === 0) return '—';
    if (chains.length <= 3) return chains.join(', ');
    return chains.slice(0, 3).join(', ') + ' +' + (chains.length - 3);
  }

  // ---------- state (kept in the URL hash) ----------
  function readHash() {
    var h = {};
    location.hash.slice(1).split('&').forEach(function (pair) {
      var kv = pair.split('=');
      if (kv[0]) h[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || '');
    });
    return h;
  }
  function writeHash() {
    var parts = [];
    if (state.tab !== 'board') parts.push('tab=' + state.tab);
    if (state.detail) parts.push('detail=' + encodeURIComponent(state.detail));
    if (state.q) parts.push('q=' + encodeURIComponent(state.q));
    if (state.cat) parts.push('category=' + encodeURIComponent(state.cat));
    if (state.chain) parts.push('chain=' + encodeURIComponent(state.chain));
    if (state.watch) parts.push('watchlist=1');
    history.replaceState(null, '', parts.length ? '#' + parts.join('&') : '#');
  }
  var h0 = readHash();
  var state = {
    tab: h0.tab === 'live' || h0.tab === 'model' ? h0.tab : 'board',
    detail: h0.detail || null,
    q: h0.q || '',
    cat: h0.category || '',
    chain: h0.chain || '',
    watch: h0.watchlist === '1',
    sortKey: 'expected_value_usd',
    sortDir: -1,
  };

  // ---------- header, KPIs, integrity ----------
  var snap = meta.snapshot;
  document.getElementById('head-meta').textContent =
    'snapshot ' + snap.as_of + ' · sha256 ' + snap.sha256.slice(0, 12) + '… · ' + snap.protocols + ' protocols';
  var top = meta.board.top_pick;
  var facts = [
    ['Snapshot', snap.as_of],
    ['Snapshot hash', snap.sha256.slice(0, 16) + '…'],
    ['Protocols', String(snap.protocols)],
    ['Fit pool', String(meta.fit.pool_n) + ' traded tokens'],
    ['Board rows', String(meta.board.rows)],
    ['Watchlist', meta.board.watchlist_covered],
  ];
  document.getElementById('facts').innerHTML = facts.map(function (f) {
    return '<div><dt>' + esc(f[0]) + '</dt><dd>' + esc(f[1]) + '</dd></div>';
  }).join('');
  var kpis = [
    ['Snapshot', snap.as_of, 'sha256 ' + snap.sha256.slice(0, 8)],
    ['Protocols accounted', String(meta.audit.accounted), 'of ' + snap.protocols + ' in the snapshot'],
    ['Board rows', String(meta.board.rows), 'pre-token launches ranked'],
    ['Watchlist', meta.board.watchlist_covered, 'whole watchlist covered'],
    ['Model', meta.model, 'shrunk OLS size curve'],
    ['Top pick', '#' + top.rank + ' ' + top.name, money(top.expected_value_usd) + ' expected'],
  ];
  document.getElementById('kpis').innerHTML = kpis.map(function (k) {
    return '<div class="kpi"><div class="k-label">' + esc(k[0]) + '</div><div class="k-value">' + esc(k[1]) + '</div><div class="k-sub">' + esc(k[2]) + '</div></div>';
  }).join('');
  document.getElementById('integrity').textContent =
    'Integrity: ' + meta.audit.accounted + ' of ' + snap.protocols + ' protocols accounted for (board ' + meta.audit.board_rows +
    ', live-token view, CEX, tokenized with no market cap, excluded pre-token with reasons). ' +
    'Deterministic: the same snapshot always builds the same board. No network: this page loads no outside resource.';

  // ---------- filters ----------
  var qEl = document.getElementById('q');
  var catEl = document.getElementById('f-cat');
  var chainEl = document.getElementById('f-chain');
  var watchEl = document.getElementById('f-watch');
  var cats = [...new Set(rows.map(function (r) { return r.category; }).filter(Boolean))].sort();
  var chains = [...new Set(rows.flatMap(function (r) { return r.chains; }))].sort();
  cats.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; catEl.appendChild(o); });
  chains.forEach(function (c) { var o = document.createElement('option'); o.value = c; o.textContent = c; chainEl.appendChild(o); });
  qEl.value = state.q; catEl.value = state.cat; chainEl.value = state.chain; watchEl.checked = state.watch;

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    return rows.filter(function (r) {
      if (state.watch && !r.watchlist) return false;
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && r.chains.indexOf(state.chain) === -1) return false;
      if (q && (r.name.toLowerCase().indexOf(q) === -1 && r.slug.toLowerCase().indexOf(q) === -1)) return false;
      return true;
    });
  }

  function sortRows(list) {
    var k = state.sortKey, d = state.sortDir;
    return list.slice().sort(function (a, b) {
      var av = a[k], bv = b[k];
      if (k === 'verdict') { av = a.farm.verdict; bv = b.farm.verdict; }
      if (k === 'rank_low') { av = a.rank_low; bv = b.rank_low; }
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'string') return av.localeCompare(bv) * d;
      return (av - bv) * d;
    });
  }

  var SORT_LABEL = {
    rank: 'rank', name: 'name', category: 'category', tvl_usd: 'TVL',
    implied_value_usd: 'implied value', odds: 'odds', expected_value_usd: 'expected value',
    value_low_usd: 'value range', rank_low: 'rank range', verdict: 'verdict',
  };

  function renderBoard() {
    var list = sortRows(filteredRows());
    document.getElementById('count').textContent =
      'Showing ' + list.length + ' of ' + rows.length + ' ranked protocols' +
      (state.sortKey !== 'expected_value_usd' ? ' · sorted by ' + SORT_LABEL[state.sortKey] + (state.sortDir === 1 ? ' ascending' : ' descending') : '');
    var body = document.getElementById('board-body');
    document.getElementById('empty').hidden = list.length !== 0;
    body.innerHTML = list.map(function (r) {
      var flags = '';
      if (r.watchlist) flags += '<span class="badge">Watchlist</span>';
      if (r.already_tokenized) flags += '<span class="badge grey">Has token</span>';
      if (r.tvl_unreported) flags += '<span class="flag">TVL unreported</span>';
      return '<tr data-slug="' + esc(r.slug) + '" tabindex="0" class="' + (state.detail === r.slug ? 'selected' : '') + '">' +
        '<td class="num">' + r.rank + '</td>' +
        '<td><b>' + esc(r.name) + '</b>' + flags + '<span class="sub">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num">' + money(r.implied_value_usd) + '</td>' +
        '<td class="num">' + r.odds.toFixed(3) + '</td>' +
        '<td class="num"><b>' + money(r.expected_value_usd) + '</b></td>' +
        '<td class="num">' + money(r.value_low_usd) + ' – ' + money(r.value_high_usd) + '</td>' +
        '<td class="num">#' + r.rank_low + '–#' + r.rank_high + '</td>' +
        '<td><span class="verdict ' + r.farm.verdict.toLowerCase() + '">' + r.farm.verdict + '</span><span class="sub">' + money(r.farm.net_per_hour_usd) + '/h</span></td>' +
        '</tr>';
    }).join('');
    document.querySelectorAll('#board thead th').forEach(function (th) { th.removeAttribute('aria-sort'); });
    var activeBtn = document.querySelector('#board thead button[data-sort="' + state.sortKey + '"]');
    if (activeBtn) activeBtn.closest('th').setAttribute('aria-sort', state.sortDir === 1 ? 'ascending' : 'descending');
  }

  // ---------- live view ----------
  document.getElementById('live-body').innerHTML = live.map(function (p) {
    return '<tr><td><b>' + esc(p.name) + '</b><span class="sub">' + esc(p.slug) + '</span></td>' +
      '<td>' + esc(p.category || '—') + '</td><td>' + esc(chainsShort(p.chains)) + '</td>' +
      '<td class="num">' + money(p.tvl_usd) + '</td><td class="num"><b>' + money(p.mcap_usd) + '</b></td></tr>';
  }).join('');

  // ---------- model & audit tab ----------
  function testTable() {
    return '<table><caption>Blind tests: mean log error and % within 3x, flat multiple vs fitted curve</caption>' +
      '<thead><tr><th>Test</th><th>n</th><th>Flat MLE</th><th>Flat within 3x</th><th>Fitted MLE</th><th>Fitted within 3x</th><th>Improvement</th></tr></thead><tbody>' +
      meta.tests.map(function (t) {
        return '<tr><td>' + esc(t.label) + '</td><td class="num">' + t.n + '</td><td class="num">' + t.flat_mle.toFixed(3) + '</td><td class="num">' + (t.flat_within3 * 100).toFixed(1) + '%</td><td class="num">' + t.fitted_mle.toFixed(3) + '</td><td class="num">' + (t.fitted_within3 * 100).toFixed(1) + '%</td><td class="num">x' + t.improvement.toFixed(2) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }
  function modelHtml() {
    var m = meta;
    var h = '<h2>The model — ' + esc(m.model) + '</h2>';
    h += '<p>OLS size curve over ' + m.fit.pool_n + ' traded tokens in launch-candidate categories: ' +
      '<code>ln(market cap) = ' + m.fit.ols_intercept + ' + ' + m.fit.ols_slope + ' · ln(TVL)</code>. ' +
      'Shrunk size: <code>ln(size) = 0.7 · ln(OLS) + 0.3 · ln(0.30 · TVL)</code>. ' +
      '<code>implied = min(size · growth · age · breadth, 2.5 · TVL)</code>, <code>expected = implied · odds</code>. ' +
      'Growth uses change_7d clamped to [-50%, +150%] with weight 0.60; age runs 0.70–1.20 over 4 years (unknown age: 365 days); breadth adds 5% per extra chain up to 4.</p>';
    h += '<h2>Blind tests</h2>' + testTable();
    h += '<p>The shrunk curve beats the flat multiple in all four held-out tests. Pure OLS (the round-2 model) wins three and loses category-held-out to flat; the 30% shrink is what fixes that.</p>';
    h += '<h2>Candidates tried and dropped</h2><ul>' +
      m.dropped_candidates.map(function (c) {
        return '<li><b>' + esc(c.name) + '</b> — LOO ' + c.loo_mle.toFixed(3) + ', 5-fold ' + c.fivefold_mle.toFixed(3) +
          ', walk-forward ' + c.walkforward_mle.toFixed(3) + ', category-held-out ' + c.catheldout_mle.toFixed(3) + '. ' + esc(c.verdict) + '.</li>';
      }).join('') + '</ul>';
    h += '<h2>Launch odds</h2><p>Odds are the peers’ own record: the age-bucket tokenization rate, pulled toward the bucket by the protocol’s category cell (weight n/(n+10)), clamped to [0.05, 0.90]. Calibration (Brier score, lower is better): in-sample flat ' + m.odds.brier_in_sample.flat + ', age-only ' + m.odds.brier_in_sample.age_only + ', age+category ' + m.odds.brier_in_sample.age_category +
      '; 5-fold out-of-sample flat ' + m.odds.brier_fivefold.flat + ', age-only ' + m.odds.brier_fivefold.age_only + ', age+category ' + m.odds.brier_fivefold.age_category + '. Base tokenization rate ' + m.odds.base_rate + '.</p>';
    h += '<table><caption>Tokenization rate by age bucket</caption><thead><tr><th>Age bucket</th><th>n</th><th>Tokenized</th><th>Rate</th></tr></thead><tbody>' +
      m.odds.buckets.map(function (b) {
        return '<tr><td>' + esc(b.bucket) + '</td><td class="num">' + b.n + '</td><td class="num">' + b.tokenized + '</td><td class="num">' + b.rate.toFixed(3) + '</td></tr>';
      }).join('') + '</tbody></table>';
    h += '<h2>Uncertainty</h2><p>Conformal-style 80% value interval from the shrunk curve’s leave-one-out residuals (n=' + m.conformal.loo_n + '): half-width ' + m.conformal.half_width_log + ' in log space, factor x' + m.conformal.interval_factor + '. Every row also carries a rank range from its interval’s ends, holding the other rows fixed.</p>';
    h += '<h2>Coverage audit</h2><p>All ' + m.audit.snapshot_protocols + ' protocols accounted for: board ' + m.audit.board_rows + ' (' + m.audit.board_pre_token + ' pre-token + ' + m.audit.board_tokenized_watchlist + ' already-tokenized watchlist), live-token view ' + m.audit.live_token_non_board + ' more, CEX with market cap ' + m.audit.cex_tokenized_with_mcap + ', tokenized with no market cap in the snapshot ' + m.audit.tokenized_no_mcap + ', excluded pre-token ' + m.audit.excluded_pre_token + ' (' +
      Object.entries(m.audit.excluded_by_reason).map(function (kv) { return esc(kv[0]) + ': ' + kv[1]; }).join(', ') + '). Watchlist ' + m.audit.watchlist_covered + ' covered.</p>';
    h += '<h2>Farm economics</h2><p>' + esc(m.farm.rule) + '. Verdicts: FARM ' + m.farm.verdicts.FARM + ', THIN ' + m.farm.verdicts.THIN + ', SKIP ' + m.farm.verdicts.SKIP + '. Every plan states gas (approximate, per chain), capital tier, a 5%-a-year capital charge, hours and net per hour, with a dated weekly schedule across the hold window.</p>';
    return h;
  }
  document.getElementById('model-body').innerHTML = modelHtml();

  // ---------- sandbox ----------
  function sandboxRank() {
    var w = parseFloat(document.getElementById('sb-shrink').value) || 0.7;
    var flat = parseFloat(document.getElementById('sb-flat').value) || 0.3;
    var gw = parseFloat(document.getElementById('sb-growth').value);
    if (isNaN(gw)) gw = 0.6;
    var os = parseFloat(document.getElementById('sb-odds').value) || 1;
    var scored = rows.map(function (r) {
      var exp;
      if (r.tvl_unreported || !(r.tvl_usd > 0)) {
        exp = r.expected_value_usd;
      } else {
        var flatSize = flat * r.tvl_usd;
        var olsSize = Math.exp((Math.log(r.size_value_usd) - (1 - 0.7) * Math.log(0.3 * r.tvl_usd)) / 0.7);
        var size = Math.exp(w * Math.log(olsSize) + (1 - w) * Math.log(flatSize));
        var change = r.change_7d == null ? 0 : Math.max(-50, Math.min(150, r.change_7d));
        var growth = 1 + (change / 100) * gw;
        var implied = Math.min(size * growth * r.age_factor * r.breadth_factor, 2.5 * r.tvl_usd);
        exp = Math.max(1, Math.round(implied * Math.min(r.odds * os, 0.9)));
      }
      return { slug: r.slug, name: r.name, oldRank: r.rank, exp: exp };
    });
    scored.sort(function (a, b) { return b.exp - a.exp; });
    var moved = scored.filter(function (s, i) { return s.oldRank !== i + 1; }).length;
    document.getElementById('sandbox-count').textContent =
      'Sandbox re-rank: ' + moved + ' of ' + scored.length + ' rows change rank vs the shipped board.';
    document.getElementById('sandbox-top').innerHTML = scored.slice(0, 10).map(function (s, i) {
      return '<li><b>' + esc(s.name) + '</b> — <span class="num">' + money(s.exp) + '</span> (shipped rank #' + s.oldRank + ' → sandbox #' + (i + 1) + ')</li>';
    }).join('');
  }
  ['sb-shrink', 'sb-flat', 'sb-growth', 'sb-odds'].forEach(function (id) {
    document.getElementById(id).addEventListener('input', sandboxRank);
  });
  document.getElementById('sb-reset').addEventListener('click', function () {
    document.getElementById('sb-shrink').value = '0.70';
    document.getElementById('sb-flat').value = '0.30';
    document.getElementById('sb-growth').value = '0.60';
    document.getElementById('sb-odds').value = '1.00';
    sandboxRank();
  });

  // ---------- detail drawer ----------
  var drawer = document.getElementById('drawer');
  function factorRow(label, display, note, frac) {
    var w = Math.max(2, Math.min(100, frac * 100));
    return '<div class="factor"><span>' + label + '</span><span class="num">' + display + '</span><span class="bar"><i style="width:' + w.toFixed(0) + '%"></i></span><span class="note">' + esc(note) + '</span></div>';
  }
  function openDetail(slug) {
    var r = bySlug[slug];
    if (!r) return;
    state.detail = slug;
    var f = r.farm;
    var h = '<h2>' + esc(r.name) + '</h2><p class="drawer-meta">Rank #' + r.rank + ' · ' + esc(r.category || 'Uncategorized') +
      ' · ' + esc(chainsShort(r.chains)) + (r.watchlist ? ' · <span class="badge">Watchlist</span>' : '') +
      (r.already_tokenized ? ' · <span class="badge grey">Already has a token</span>' : '') + '</p>';
    h += '<div class="kv">' +
      '<div><div class="k-label">Expected launch value</div><div class="k-value">' + moneyFull(r.expected_value_usd) + '</div><div class="k-sub">rank #' + r.rank + ', range #' + r.rank_low + '–#' + r.rank_high + '</div></div>' +
      '<div><div class="k-label">Implied launch value</div><div class="k-value">' + moneyFull(r.implied_value_usd) + '</div><div class="k-sub">value range ' + money(r.value_low_usd) + ' – ' + money(r.value_high_usd) + '</div></div>' +
      '<div><div class="k-label">TVL</div><div class="k-value">' + (r.tvl_unreported ? 'Unreported' : moneyFull(r.tvl_usd)) + '</div><div class="k-sub">' + (r.change_7d == null ? '7d change unknown' : pct(r.change_7d / 100) + ' in 7d') + '</div></div>' +
      '<div><div class="k-label">Launch odds</div><div class="k-value">' + r.odds.toFixed(3) + '</div><div class="k-sub">bucket ' + esc(r.odds_bucket) + ' (' + r.odds_bucket_n + ' peers, rate ' + r.odds_bucket_rate.toFixed(3) + ')</div></div>' +
      '</div>';
    if (r.floor_reason) h += '<p class="flag">' + esc(r.floor_reason) + '.</p>';
    if (r.already_tokenized) h += '<p class="flag">This protocol already records a token, so it is not a launch candidate; it stays on the board only because the watchlist names it.</p>';
    h += '<h3>How the number is built</h3>';
    h += factorRow('Size curve', money(r.size_value_usd), r.tvl_unreported ? 'TVL unreported: model floor $1' : 'shrunk curve value from TVL ' + money(r.tvl_usd), r.tvl_usd > 0 ? Math.min(1, r.size_value_usd / r.implied_value_usd) : 0) +
      factorRow('Growth', '×' + r.growth_factor.toFixed(3), 'change_7d ' + (r.change_7d == null ? 'unknown' : r.change_7d.toFixed(1) + '%') + ', weight 0.60', (r.growth_factor - 0.7) / 1.2) +
      factorRow('Age', '×' + r.age_factor.toFixed(3), (r.age_days == null ? 'age unknown (365d used)' : r.age_days + ' days listed'), (r.age_factor - 0.7) / 0.5) +
      factorRow('Breadth', '×' + r.breadth_factor.toFixed(3), r.chains.length + ' chain(s)', (r.breadth_factor - 1) / 0.2) +
      factorRow('Odds', r.odds.toFixed(3), 'category cell n=' + r.odds_cell_n + (r.odds_cell_rate == null ? '' : ', cell rate ' + r.odds_cell_rate.toFixed(3)) + ', shrink weight ' + r.odds_shrink_weight.toFixed(2), r.odds);
    h += '<p class="panel-note">implied = min(size × growth × age × breadth, 2.5 × TVL); expected = implied × odds. 80% value interval x' + meta.conformal.interval_factor + ' from leave-one-out residuals.</p>';
    h += '<h3>Farm plan — ' + f.verdict + '</h3>';
    h += '<table class="cost-table"><tbody>' +
      '<tr><td>Capital tier</td><td>$' + f.capital_usd.toFixed(2) + '</td></tr>' +
      '<tr><td>Gas, total (' + f.tx_count + ' txs, approx)</td><td>$' + f.gas_total_usd.toFixed(2) + '</td></tr>' +
      '<tr><td>Capital charge (5% / yr, ' + f.hold_days + ' days)</td><td>$' + f.capital_charge_usd.toFixed(2) + '</td></tr>' +
      '<tr><td>Farmer share (expected / 10,000)</td><td>$' + f.farmer_share_usd.toFixed(2) + '</td></tr>' +
      '<tr><td>Net</td><td>$' + f.net_usd.toFixed(2) + '</td></tr>' +
      '<tr><td>Hours</td><td>' + f.hours.toFixed(2) + ' h</td></tr>' +
      '<tr><td><b>Net per hour</b></td><td><b>$' + f.net_per_hour_usd.toFixed(2) + '</b></td></tr>' +
      '<tr><td>Hold until</td><td>' + esc(f.hold_until) + '</td></tr>' +
      '</tbody></table>';
    h += '<ol class="steps">' + f.steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>';
    document.getElementById('drawer-body').innerHTML = h;
    drawer.hidden = false;
    renderBoard();
    writeHash();
  }
  function closeDetail() {
    state.detail = null;
    drawer.hidden = true;
    renderBoard();
    writeHash();
  }
  document.getElementById('drawer-close').addEventListener('click', closeDetail);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDetail(); });
  document.getElementById('board-body').addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (tr) openDetail(tr.getAttribute('data-slug'));
  });
  document.getElementById('board-body').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      var tr = e.target.closest('tr[data-slug]');
      if (tr) openDetail(tr.getAttribute('data-slug'));
    }
  });

  // ---------- tabs, sort, filters ----------
  function showTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tabs button').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-tab') === tab ? 'true' : 'false');
    });
    document.getElementById('view-board').hidden = tab !== 'board';
    document.getElementById('view-live').hidden = tab !== 'live';
    document.getElementById('view-model').hidden = tab !== 'model';
    if (tab === 'model') sandboxRank();
    writeHash();
  }
  document.querySelectorAll('.tabs button').forEach(function (b) {
    b.addEventListener('click', function () { showTab(b.getAttribute('data-tab')); });
  });
  document.querySelectorAll('#board thead button[data-sort]').forEach(function (b) {
    b.addEventListener('click', function () {
      var k = b.getAttribute('data-sort');
      if (state.sortKey === k) state.sortDir = -state.sortDir;
      else { state.sortKey = k; state.sortDir = k === 'name' ? 1 : -1; }
      renderBoard();
    });
  });
  qEl.addEventListener('input', function () { state.q = qEl.value; renderBoard(); writeHash(); });
  catEl.addEventListener('change', function () { state.cat = catEl.value; renderBoard(); writeHash(); });
  chainEl.addEventListener('change', function () { state.chain = chainEl.value; renderBoard(); writeHash(); });
  watchEl.addEventListener('change', function () { state.watch = watchEl.checked; renderBoard(); writeHash(); });
  document.getElementById('clear-filters').addEventListener('click', function () {
    state.q = ''; state.cat = ''; state.chain = ''; state.watch = false;
    qEl.value = ''; catEl.value = ''; chainEl.value = ''; watchEl.checked = false;
    renderBoard(); writeHash();
  });

  // ---------- boot ----------
  showTab(state.tab);
  renderBoard();
  document.getElementById('app').setAttribute('aria-busy', 'false');
  if (state.detail) openDetail(state.detail);
})();
