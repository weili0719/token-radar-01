// Launch Radar dashboard. Reads window.RADAR (written by main.ts) and renders
// the board, the live-token view, the ledger and the model tab. No network:
// every number comes from the snapshot through main.ts.
(function () {
  "use strict";
  var R = window.RADAR;
  var rows = R.rows;
  var live = R.live;
  var excluded = R.excluded;
  var maxExpected = rows.length ? rows[0].implied_value_usd : 1;
  var maxSize = 1;
  rows.forEach(function (r) { if (r.size_value_usd > maxSize) maxSize = r.size_value_usd; });

  var state = {
    tab: "board", q: "", category: "", chain: "",
    watchlistOnly: false, sortKey: "rank", sortDir: 1,
    liveSortKey: "mcap", liveSortDir: -1, detail: null,
    sbGrowth: 0.6, sbAge: 0.5, sbBreadth: 0.05, sbOdds: true,
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function money(n) {
    if (n == null || !isFinite(n)) return "—";
    if (n >= 1e9) return "$" + trimNum(n / 1e9) + "B";
    if (n >= 1e6) return "$" + trimNum(n / 1e6) + "M";
    if (n >= 1e3) return "$" + trimNum(n / 1e3) + "K";
    return "$" + Math.round(n).toLocaleString("en-US");
  }
  function trimNum(n) {
    var s = n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2);
    return s.replace(/\.0+$/, "").replace(/(\.\d)0$/, "$1");
  }
  function signedPct(n) {
    if (n == null) return "—";
    return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
  }
  function ageText(days) {
    if (days == null) return "—";
    if (days < 365) return days + "d";
    return (days / 365).toFixed(1) + "y";
  }
  function chainsText(chains) {
    if (!chains || chains.length === 0) return "—";
    if (chains.length <= 3) return chains.join(", ");
    return chains.slice(0, 3).join(", ") + " +" + (chains.length - 3);
  }
  function verdictBadge(v) {
    if (v === "FARM") return '<span class="badge farm">Farm</span>';
    if (v === "THIN") return '<span class="badge thin">Thin</span>';
    return '<span class="badge skip">Skip</span>';
  }
  function readHash() {
    var h = window.location.hash.replace(/^#/, "");
    var p = new URLSearchParams(h);
    if (p.get("tab")) state.tab = p.get("tab");
    if (p.get("q") != null) state.q = p.get("q");
    if (p.get("category") != null) state.category = p.get("category");
    if (p.get("chain") != null) state.chain = p.get("chain");
    state.watchlistOnly = p.get("watchlist") === "1";
    if (p.get("detail")) state.detail = p.get("detail");
  }
  function writeHash() {
    var p = new URLSearchParams();
    if (state.tab !== "board") p.set("tab", state.tab);
    if (state.q) p.set("q", state.q);
    if (state.category) p.set("category", state.category);
    if (state.chain) p.set("chain", state.chain);
    if (state.watchlistOnly) p.set("watchlist", "1");
    if (state.detail) p.set("detail", state.detail);
    var h = p.toString();
    history.replaceState(null, "", h ? "#" + h : window.location.pathname + window.location.search);
  }

  function renderHeader() {
    var c = R.counts;
    $("top-meta").innerHTML =
      "Snapshot <b>" + esc(R.as_of) + "</b><span>Top expected <b>" +
      money(rows.length ? rows[0].implied_value_usd : 0) +
      "</b></span><span>Watchlist <b>" + c.watchlist_covered + " / " + c.watchlist + "</b></span>";
    $("lede-a").innerHTML =
      "A radar over every protocol in the sealed DefiLlama snapshot that records no token. " +
      "Each row states what its token would be worth if the protocol kept its record, " +
      "what the launch odds are, and how to farm it. <b>The watchlist is the floor, never the ceiling:</b> " +
      "all " + c.ranked + " rankable pre-token protocols are ranked, watchlist and below it alike.";
    $("lede-b").innerHTML =
      "The value is fitted, not asserted: a size curve over the " + R.size_curve.comps_n +
      " traded tokens, blind-tested against a flat multiple, times the launch odds from the peers' own record. " +
      "<b>It is the entry's own claim, never a prediction</b> of whether or when a token is issued.";
    $("formula").textContent =
      "expected = size-curve(TVL) × growth × age × breadth × launch odds";
    var f = $("facts");
    f.innerHTML =
      fact("Protocols ranked", String(c.ranked)) +
      fact("Watchlist covered", c.watchlist_covered + " of " + c.watchlist) +
      fact("Live-token set aside", String(c.live_token)) +
      fact("Set aside with reasons", String(c.excluded_pre_token)) +
      fact("Model", "radar-3");
    function fact(label, value) {
      return '<div class="fact"><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
    }
    var t = R.blind_tests;
    $("strip").innerHTML =
      "<b>" + c.protocols + " protocols accounted for:</b> " + c.ranked + " ranked · " +
      c.live_token + " live-token · " + c.excluded_pre_token + " set aside with reasons." +
      '<span class="sub">Blind test: the size curve beats a flat multiple — leave-one-out ×' +
      t.leave_one_out.improvement.toFixed(2) + ", walk-forward ×" +
      t.walk_forward.improvement.toFixed(2) + " (" + R.size_curve.comps_n +
      " traded tokens). No protocol name is ever special-cased.</span>";
    var tabs = [
      ["board", "Board " + c.ranked],
      ["live", "Live token " + c.live_token],
      ["ledger", "Ledger " + c.protocols],
      ["model", "Model"],
    ];
    $("tabs").innerHTML = tabs.map(function (tb) {
      return '<button type="button" data-tab="' + tb[0] + '" aria-pressed="' +
        (state.tab === tb[0]) + '">' + esc(tb[1]) + "</button>";
    }).join("");
    $("tabs").querySelectorAll("button").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.tab = btn.getAttribute("data-tab");
        state.detail = null;
        writeHash();
        renderAll();
      });
    });
  }

  function filteredBoard() {
    var q = state.q.trim().toLowerCase();
    var list = rows.filter(function (r) {
      if (state.watchlistOnly && !r.watchlist) return false;
      if (state.category && (r.category || "") !== state.category) return false;
      if (state.chain && r.chains.indexOf(state.chain) === -1) return false;
      if (q && r.name.toLowerCase().indexOf(q) === -1 && r.slug.indexOf(q) === -1) return false;
      return true;
    });
    var key = state.sortKey;
    var dir = state.sortDir;
    list.sort(function (a, b) {
      var va = sortVal(a, key), vb = sortVal(b, key);
      if (va == null && vb == null) return a.rank - b.rank;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (va !== vb) return (va < vb ? -1 : 1) * dir;
      return a.rank - b.rank;
    });
    return list;
  }
  function sortVal(r, key) {
    if (key === "tvl") return r.tvl_usd;
    if (key === "change") return r.change_7d;
    if (key === "age") return r.age_days;
    if (key === "odds") return r.odds;
    if (key === "value") return r.implied_value_usd;
    return r.rank;
  }
  function renderFilters() {
    var cats = [];
    var chains = [];
    rows.forEach(function (r) {
      if (r.category && cats.indexOf(r.category) === -1) cats.push(r.category);
      r.chains.forEach(function (c) { if (chains.indexOf(c) === -1) chains.push(c); });
    });
    cats.sort(); chains.sort();
    var wrap = $("filters");
    if (state.tab === "model" || state.tab === "ledger") { wrap.innerHTML = ""; return; }
    wrap.innerHTML =
      '<label>Search<input type="search" id="f-q" placeholder="Search name or slug…" aria-label="Search name or slug" value="' + esc(state.q) + '"></label>' +
      '<label>Category<select id="f-cat" aria-label="Category"><option value="">All categories</option>' +
      cats.map(function (c) { return '<option value="' + esc(c) + '"' + (state.category === c ? " selected" : "") + ">" + esc(c) + "</option>"; }).join("") + "</select></label>" +
      '<label>Chain<select id="f-chain" aria-label="Chain"><option value="">All chains</option>' +
      chains.map(function (c) { return '<option value="' + esc(c) + '"' + (state.chain === c ? " selected" : "") + ">" + esc(c) + "</option>"; }).join("") + "</select></label>" +
      (state.tab === "board"
        ? '<label class="check"><input type="checkbox" id="f-wl"' + (state.watchlistOnly ? " checked" : "") + "> Watchlist only</label>"
        : "");
    $("f-q").addEventListener("input", function (e) { state.q = e.target.value; writeHash(); renderTableOnly(); });
    $("f-cat").addEventListener("change", function (e) { state.category = e.target.value; writeHash(); renderTableOnly(); });
    $("f-chain").addEventListener("change", function (e) { state.chain = e.target.value; writeHash(); renderTableOnly(); });
    var wl = $("f-wl");
    if (wl) wl.addEventListener("change", function (e) { state.watchlistOnly = e.target.checked; writeHash(); renderTableOnly(); });
  }
  function thButton(label, key, currentKey, dir) {
    var sorted = key === currentKey;
    return '<th scope="col"' + (sorted ? ' aria-sort="' + (dir === 1 ? "ascending" : "descending") + '"' : "") +
      '><button type="button" data-sort="' + key + '">' + esc(label) + "</button></th>";
  }
  function renderBoardTable() {
    var list = filteredBoard();
    $("count").innerHTML = "Showing <b>" + list.length + "</b> of " + rows.length + " ranked protocols";
    $("empty").hidden = list.length !== 0;
    var dir = state.sortDir;
    var html = '<table><caption>Pre-token protocols ranked by expected launch value</caption><thead><tr>' +
      '<th scope="col">#</th><th scope="col">Protocol</th>' +
      thButton("TVL", "tvl", state.sortKey, dir) +
      thButton("7D", "change", state.sortKey, dir) +
      thButton("Age", "age", state.sortKey, dir) +
      thButton("Odds", "odds", state.sortKey, dir) +
      thButton("Expected value", "value", state.sortKey, dir) +
      "</tr></thead><tbody>";
    list.forEach(function (r) {
      var chg = r.change_7d == null ? "—" : '<span class="' + (r.change_7d >= 0 ? "up" : "down") + '">' + signedPct(r.change_7d) + "</span>";
      html += '<tr data-slug="' + esc(r.slug) + '" tabindex="0" class="' + (state.detail === r.slug ? "selected" : "") + '">' +
        '<td class="num">' + r.rank + "</td>" +
        '<td><span class="proto-name">' + esc(r.name) + "</span>" +
        (r.watchlist ? '<span class="badge watch">Watchlist</span>' : "") + verdictBadge(r.verdict) +
        '<div class="proto-sub">' + esc(r.category || "Uncategorised") + " · " + esc(chainsText(r.chains)) + "</div></td>" +
        '<td class="num">' + money(r.tvl_usd) + "</td>" +
        '<td class="num">' + chg + "</td>" +
        '<td class="num">' + ageText(r.age_days) + "</td>" +
        '<td class="num">' + (r.odds * 100).toFixed(0) + "%</td>" +
        '<td class="num"><b>' + money(r.implied_value_usd) + '</b><div class="bar"><i style="width:' +
        Math.max(2, Math.round((r.implied_value_usd / maxExpected) * 100)) + '%"></i></div></td></tr>';
    });
    html += "</tbody></table>";
    $("table-wrap").innerHTML = html;
    bindTable();
  }
  function renderLiveTable() {
    var q = state.q.trim().toLowerCase();
    var list = live.filter(function (r) {
      if (state.category && (r.category || "") !== state.category) return false;
      if (state.chain && r.chains.indexOf(state.chain) === -1) return false;
      if (q && r.name.toLowerCase().indexOf(q) === -1 && r.slug.indexOf(q) === -1) return false;
      return true;
    });
    var key = state.liveSortKey, dir = state.liveSortDir;
    list.sort(function (a, b) {
      var va = key === "tvl" ? a.tvl_usd : key === "ratio" ? a.mcap_tvl : a.mcap_usd;
      var vb = key === "tvl" ? b.tvl_usd : key === "ratio" ? b.mcap_tvl : b.mcap_usd;
      if (va == null && vb == null) return a.slug < b.slug ? -1 : 1;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (va !== vb) return (va < vb ? -1 : 1) * dir;
      return a.slug < b.slug ? -1 : 1;
    });
    $("count").innerHTML = "Showing <b>" + list.length + "</b> of " + live.length +
      " protocols whose token already trades — at the market's own value, never ranked as launches";
    $("empty").hidden = list.length !== 0;
    var html = '<table><caption>Live-token protocols, by market cap</caption><thead><tr>' +
      '<th scope="col">#</th><th scope="col">Protocol</th>' +
      thButton("TVL", "tvl", key, dir) + thButton("Market cap", "mcap", key, dir) +
      thButton("Mcap / TVL", "ratio", key, dir) +
      '<th scope="col">Age</th></tr></thead><tbody>';
    list.forEach(function (r, i) {
      html += "<tr>" +
        '<td class="num">' + (i + 1) + "</td>" +
        '<td><span class="proto-name">' + esc(r.name) + '</span><div class="proto-sub">' +
        esc(r.category || "Uncategorised") + " · " + esc(chainsText(r.chains)) + "</div></td>" +
        '<td class="num">' + money(r.tvl_usd) + "</td>" +
        '<td class="num">' + money(r.mcap_usd) + "</td>" +
        '<td class="num">' + (r.mcap_tvl == null ? "—" : r.mcap_tvl.toFixed(2) + "×") + "</td>" +
        '<td class="num">' + ageText(r.age_days) + "</td></tr>";
    });
    html += "</tbody></table>";
    $("table-wrap").innerHTML = html;
    $("table-wrap").querySelectorAll("th button[data-sort]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var k = btn.getAttribute("data-sort");
        if (state.liveSortKey === k) state.liveSortDir = -state.liveSortDir;
        else { state.liveSortKey = k; state.liveSortDir = -1; }
        renderTableOnly();
      });
    });
  }
  function bindTable() {
    $("table-wrap").querySelectorAll("th button[data-sort]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var k = btn.getAttribute("data-sort");
        if (state.sortKey === k) state.sortDir = -state.sortDir;
        else { state.sortKey = k; state.sortDir = k === "rank" ? 1 : -1; }
        renderTableOnly();
      });
    });
    $("table-wrap").querySelectorAll("tr[data-slug]").forEach(function (tr) {
      tr.addEventListener("click", function () { openDetail(tr.getAttribute("data-slug")); });
      tr.addEventListener("keydown", function (e) {
        if (e.key === "Enter") openDetail(tr.getAttribute("data-slug"));
      });
    });
  }
  function renderTableOnly() {
    if (state.tab === "board") renderBoardTable();
    else if (state.tab === "live") renderLiveTable();
  }

  function openDetail(slug) {
    var r = null;
    rows.forEach(function (x) { if (x.slug === slug) r = x; });
    if (!r) return;
    state.detail = slug;
    writeHash();
    var barW = function (v) { return Math.max(3, Math.min(100, Math.round(v))); };
    var sizeW = (Math.log(Math.max(1, r.size_value_usd)) / Math.log(Math.max(2, maxSize))) * 100;
    $("drawer-body").innerHTML =
      "<h2>" + esc(r.name) + "</h2>" +
      '<div class="meta">Rank #' + r.rank + " · " + esc(r.category || "Uncategorised") + " · " +
      esc(chainsText(r.chains)) + (r.watchlist ? " · Watchlist" : "") + "</div>" +
      '<div class="kv">' +
      kv("Expected value", money(r.implied_value_usd)) +
      kv("Launch value", money(r.launch_value_usd)) +
      kv("Launch odds", (r.odds * 100).toFixed(0) + "%") +
      kv("TVL", money(r.tvl_usd)) +
      kv("7-day change", signedPct(r.change_7d)) +
      kv("Running with no token", ageText(r.age_days)) +
      "</div>" +
      "<h3>How the value is scored</h3>" +
      '<div class="factors">' +
      factor("Size curve · TVL", r.size_value_usd, money(r.size_value_usd), sizeW,
        "Fitted over " + R.size_curve.comps_n + " traded tokens: ln(mcap) = " +
        R.size_curve.intercept.toFixed(2) + " + " + R.size_curve.slope.toFixed(2) + " · ln(TVL).") +
      factor("Growth · 7d", r.growth_factor, "× " + r.growth_factor.toFixed(2), barW(r.growth_factor / 2 * 100),
        "1 + clamp(7d, −50%, +150%) / 100 × 0.60. This row: " + signedPct(r.change_7d) + ".") +
      factor("Age · no token", r.age_factor, "× " + r.age_factor.toFixed(2), barW(r.age_factor / 1.2 * 100),
        "0.70 + min(age, 1460d) / 1460 × 0.50. This row: " + ageText(r.age_days) + ".") +
      factor("Breadth · chains", r.breadth_factor, "× " + r.breadth_factor.toFixed(2), barW(r.breadth_factor / 1.2 * 100),
        "1 + 0.05 × min(chains − 1, 4). This row: " + r.chains.length + " chain" + (r.chains.length === 1 ? "" : "s") + ".") +
      factor("Launch odds", r.odds, (r.odds * 100).toFixed(0) + "%", barW(r.odds * 100),
        "Peers this old that already record a token, against a 90% ceiling.") +
      "</div>" +
      (r.capped ? '<p class="note">Capped at 2.5× TVL: the fitted value ran past the cap.</p>' : "") +
      "<h3>Farm economics</h3>" +
      '<div class="econ">' +
      kv("Capital", "$" + r.capital_usd + " locked") +
      kv("Gas, whole plan", "~$" + r.gas_usd + " · " + r.tx_count + " txs") +
      kv("Time", r.hours + " hours") +
      kv("Your share · 1:10,000", money(r.personal_share_usd)) +
      kv("Expected net / hour", "$" + r.net_per_hour_usd) +
      kv("Verdict", r.verdict) +
      '<div class="note"><b>Verdict rule:</b> gas under 10% of your 1-in-10,000 share is FARM, under 50% THIN, ' +
      "otherwise SKIP. Gas is approximate and never comes back; capital is locked, not spent. " +
      "No return is promised — the odds are already inside the expected value.</div>" +
      "</div>" +
      "<h3>Farm plan · 7 steps</h3>" +
      '<ol class="plan">' + r.farm_steps.map(function (s) {
        var parts = s.split(" Cost: ");
        var head = parts[0];
        var tail = parts[1] ? "Cost: " + parts[1] : "";
        return "<li>" + esc(head) + (tail ? '<span class="cost">' + esc(tail) + "</span>" : "") + "</li>";
      }).join("") + "</ol>" +
      '<p class="note">Implied value is the entry\u2019s own claim from the snapshot\u2019s figures. ' +
      "It does not predict whether or when " + esc(r.name) + " issues a token.</p>";
    $("drawer").hidden = false;
    renderBoardTable();
    function kv(label, value) { return "<div><span>" + esc(label) + "</span><b>" + esc(value) + "</b></div>"; }
    function factor(name, _v, val, w, note) {
      return '<div class="factor"><span class="fname">' + esc(name) + '</span><span class="fbar"><i style="width:' +
        Math.max(3, Math.min(100, Math.round(w))) + '%"></i></span><span class="fval">' + esc(val) +
        '</span><span class="fnote">' + esc(note) + "</span></div>";
    }
  }
  function closeDetail() {
    state.detail = null;
    writeHash();
    $("drawer").hidden = true;
    if (state.tab === "board") renderBoardTable();
  }
  function renderLedger() {
    var c = R.counts;
    var reasons = {};
    excluded.forEach(function (e) { reasons[e.reason] = (reasons[e.reason] || 0) + 1; });
    var reasonRows = Object.keys(reasons).sort(function (a, b) { return reasons[b] - reasons[a]; })
      .map(function (k) { return "<tr><td>" + esc(k) + '</td><td class="num">' + reasons[k] + "</td></tr>"; }).join("");
    $("panel-wrap").innerHTML =
      '<div class="panel"><h2>Ledger — every one of the ' + c.protocols + " protocols</h2>" +
      "<p><b>" + c.ranked + " ranked</b> as launch candidates, <b>" + c.live_token +
      "</b> set aside because their token already trades, and <b>" + c.excluded_pre_token +
      "</b> pre-token protocols set aside with a reason each. Nothing is silently dropped.</p>" +
      '<table><caption>Set aside, by reason</caption><thead><tr><th scope="col">Reason</th><th scope="col">Protocols</th></tr></thead><tbody>' +
      reasonRows + "</tbody></table>" +
      '<table><caption>Pre-token protocols set aside</caption><thead><tr><th scope="col">Protocol</th><th scope="col">Category</th><th scope="col">TVL</th><th scope="col">Reason</th></tr></thead><tbody>' +
      excluded.map(function (e) {
        return "<tr><td><span class=\"proto-name\">" + esc(e.name) + '</span><div class="proto-sub">' + esc(e.slug) + "</div></td><td>" +
          esc(e.category || "—") + '</td><td class="num">' + money(e.tvl_usd) + "</td><td>" + esc(e.reason) + "</td></tr>";
      }).join("") + "</tbody></table></div>";
    $("count").innerHTML = "";
    $("table-wrap").innerHTML = "";
    $("empty").hidden = true;
  }
  function renderModel() {
    var sc = R.size_curve, t = R.blind_tests, od = R.launch_odds;
    var oddsRows = od.buckets.map(function (b) {
      var label = b.max_age_days == null ? "over 4y" : b.max_age_days <= 180 ? "0–6 mo" :
        b.max_age_days <= 365 ? "6–12 mo" : b.max_age_days <= 730 ? "1–2y" : "2–4y";
      return "<tr><td>" + label + '</td><td class="num">' + b.n + '</td><td class="num">' +
        (b.token_share * 100).toFixed(1) + "%</td>" + '<td class="num">' + (b.odds * 100).toFixed(0) + "%</td></tr>";
    }).join("");
    $("panel-wrap").innerHTML =
      '<div class="panel"><h2>Model — radar-3</h2>' +
      "<p>The launch value is fitted, not asserted. The size curve is an OLS fit of ln(market cap) on ln(TVL) over the " +
      sc.comps_n + " traded tokens in launch-candidate categories. Exchanges, bridges and liquid-staking tokens are not launch peers, " +
      "so they are out of the fit; one bad record (autofinance, market cap −$1) is out too. " +
      "Category medians were tried and dropped: blind, they lose to the flat multiple, while the size curve wins.</p>" +
      '<table><caption>Blind tests — mean |log error| predicting a held-out token\u2019s market cap</caption><thead><tr>' +
      '<th scope="col">Test</th><th scope="col">Held out</th><th scope="col">Flat multiple</th><th scope="col">Size curve</th><th scope="col">Within 3× (flat → curve)</th><th scope="col">Improvement</th></tr></thead><tbody>' +
      "<tr><td>Leave-one-out</td>" + '<td class="num">' + t.leave_one_out.n_test + "</td>" +
      '<td class="num">' + t.leave_one_out.mean_log_err_flat.toFixed(3) + "</td>" +
      '<td class="num">' + t.leave_one_out.mean_log_err_size.toFixed(3) + "</td>" +
      '<td class="num">' + Math.round(t.leave_one_out.within_3x_flat * 100) + "% → " + Math.round(t.leave_one_out.within_3x_size * 100) + "%</td>" +
      '<td class="num">×' + t.leave_one_out.improvement.toFixed(2) + "</td></tr>" +
      "<tr><td>Walk-forward</td>" + '<td class="num">' + t.walk_forward.n_test + "</td>" +
      '<td class="num">' + t.walk_forward.mean_log_err_flat.toFixed(3) + "</td>" +
      '<td class="num">' + t.walk_forward.mean_log_err_size.toFixed(3) + "</td>" +
      '<td class="num">' + Math.round(t.walk_forward.within_3x_flat * 100) + "% → " + Math.round(t.walk_forward.within_3x_size * 100) + "%</td>" +
      '<td class="num">×' + t.walk_forward.improvement.toFixed(2) + "</td></tr></tbody></table>" +
      '<p class="note">Walk-forward fits the curve on the oldest half of the traded tokens by listing date and tests it on the newest half. ' +
      "Size curve: ln(mcap) = " + sc.intercept.toFixed(3) + " + " + sc.slope.toFixed(3) +
      " · ln(TVL). Checked against a live DefiLlama fetch on 2026-11-27, the same medians come back within about a fifth " +
      "(live global median 0.2122 against this snapshot\u2019s 0.2049), so the fit is not a one-day artefact.</p>" +
      "<h2>Launch odds — from the peers' own record</h2>" +
      "<p>For each age band, the share of launch candidates that already record a token. " +
      "Odds = (90% ceiling − share) / (1 − share): the older a protocol runs with no token, the less of its chance is left.</p>" +
      '<table><caption>Token share and launch odds by age tracked</caption><thead><tr><th scope="col">Age tracked</th><th scope="col">Peers</th><th scope="col">Already have a token</th><th scope="col">Launch odds</th></tr></thead><tbody>' +
      oddsRows + "</tbody></table>" +
      '<p class="note">Unknown listing date: ' + (od.unknown_age_odds * 100).toFixed(0) +
      "% (the peer average). Growth and age follow the snapshot's own figures; breadth is distribution reach across chains. " +
      "A launch is never priced above 2.5× its TVL.</p>" +
      '<h2>Model sandbox — re-rank it yourself</h2>' +
      "<p>Move a weight and the board re-ranks from the snapshot's own figures. The size curve and the odds stay as fitted.</p>" +
      '<div class="sandbox">' +
      '<label>Growth weight <output id="sb-g-out">0.60</output><input type="range" id="sb-g" min="0" max="1" step="0.05" value="0.6"></label>' +
      '<label>Age range <output id="sb-a-out">0.50</output><input type="range" id="sb-a" min="0" max="1" step="0.05" value="0.5"></label>' +
      '<label>Breadth per chain <output id="sb-b-out">0.05</output><input type="range" id="sb-b" min="0" max="0.1" step="0.01" value="0.05"></label>' +
      '<label><span>Launch odds <output id="sb-o-out">on</output></span><input type="checkbox" id="sb-o" checked></label>' +
      "</div>" +
      '<div id="sb-top"></div></div>';
    $("count").innerHTML = "";
    $("table-wrap").innerHTML = "";
    $("empty").hidden = true;
    bindSandbox();
    renderSandbox();
  }
  function bindSandbox() {
    var g = $("sb-g"), a = $("sb-a"), b = $("sb-b"), o = $("sb-o");
    g.addEventListener("input", function () { state.sbGrowth = parseFloat(g.value); $("sb-g-out").textContent = state.sbGrowth.toFixed(2); renderSandbox(); });
    a.addEventListener("input", function () { state.sbAge = parseFloat(a.value); $("sb-a-out").textContent = state.sbAge.toFixed(2); renderSandbox(); });
    b.addEventListener("input", function () { state.sbBreadth = parseFloat(b.value); $("sb-b-out").textContent = state.sbBreadth.toFixed(2); renderSandbox(); });
    o.addEventListener("change", function () { state.sbOdds = o.checked; $("sb-o-out").textContent = o.checked ? "on" : "off"; renderSandbox(); });
  }
  function renderSandbox() {
    var el = $("sb-top");
    if (!el) return;
    var rescored = rows.map(function (r) {
      var chg = Math.max(-50, Math.min(150, r.change_7d == null ? 0 : r.change_7d));
      var growth = 1 + (chg / 100) * state.sbGrowth;
      var age = r.age_days == null ? 365 : r.age_days;
      var ageF = 0.7 + (Math.min(age, 1460) / 1460) * state.sbAge;
      var breadth = 1 + state.sbBreadth * Math.min(Math.max(r.chains.length - 1, 0), 4);
      var launch = Math.min(r.size_value_usd * growth * ageF * breadth, 2.5 * r.tvl_usd);
      var expected = Math.max(1, Math.round(launch * (state.sbOdds ? r.odds : 1)));
      return { slug: r.slug, name: r.name, rank: r.rank, expected: expected };
    });
    rescored.sort(function (x, y) { return y.expected - x.expected || x.rank - y.rank; });
    var top10 = rescored.slice(0, 10);
    var overlap = top10.filter(function (x) { return x.rank <= 10; }).length;
    el.innerHTML = "<p><b>" + overlap + " of the default top 10</b> stay in the top 10 under these weights.</p>" +
      '<table><caption>Top 10 under the sandbox weights</caption><thead><tr><th scope="col">New rank</th><th scope="col">Protocol</th><th scope="col">Was</th><th scope="col">Expected value</th></tr></thead><tbody>' +
      top10.map(function (x, i) {
        return "<tr>" + '<td class="num">' + (i + 1) + "</td><td>" + esc(x.name) + "</td>" +
          '<td class="num">#' + x.rank + '</td><td class="num">' + money(x.expected) + "</td></tr>";
      }).join("") + "</tbody></table>";
  }
  function renderAll() {
    renderHeader();
    renderFilters();
    $("panel-wrap").innerHTML = "";
    if (state.tab === "board") { renderBoardTable(); }
    else if (state.tab === "live") { renderLiveTable(); }
    else if (state.tab === "ledger") { renderLedger(); }
    else if (state.tab === "model") { renderModel(); }
    if (state.detail && state.tab === "board") openDetail(state.detail);
    else { state.detail = null; $("drawer").hidden = true; }
    $("app").setAttribute("aria-busy", "false");
  }
  window.addEventListener("hashchange", function () {
    readHash();
    renderAll();
  });
  $("drawer-close").addEventListener("click", closeDetail);
  $("clear-filters").addEventListener("click", function () {
    state.q = ""; state.category = ""; state.chain = ""; state.watchlistOnly = false;
    writeHash(); renderAll();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !$("drawer").hidden) closeDetail();
  });
  readHash();
  renderAll();
})();
