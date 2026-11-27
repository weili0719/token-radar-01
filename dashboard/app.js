// Token Radar dashboard: a sortable, filterable board, a detail view per
// protocol with its model breakdown and farm plan, a live-token view kept
// apart, and a model sandbox that re-ranks the board from the snapshot's
// own figures. No framework, no network: it reads window.RADAR from data.js.
//
// The board's ranks are the shipped ones from board.json. The sandbox changes
// only the page's own view: it recomputes each row's implied value from the
// same four factors and re-ranks, so a reader can see what the model does.

(function () {
  'use strict';
  var DATA = window.RADAR || { rows: [], live: [], model: {}, model_version: 'radar-2' };
  var app = document.getElementById('app');
  app.setAttribute('aria-busy', 'false');

  var state = {
    q: '',
    category: 'all',
    chain: 'all',
    watchOnly: false,
    tab: 'board',
    sort: 'implied',
    dir: -1,
    selected: null,
    sandbox: null, // null = shipped model; otherwise {base_multiple, growth_weight, breadth_per_chain}
  };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), v);
        else if (k === 'class') node.className = v;
        else node.setAttribute(k, v);
      });
    }
    if (children !== undefined && children !== null) {
      var list = Array.isArray(children) ? children : [children];
      list.forEach(function (c) {
        if (c === null || c === undefined) return;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      });
    }
    return node;
  }

  function money(n) {
    if (n === null || n === undefined) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }
  function pct(n) {
    if (n === null || n === undefined) return '—';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function age(days) {
    if (days === null || days === undefined) return '—';
    if (days < 365) return days + 'd';
    return (days / 365).toFixed(1) + 'y';
  }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  // The model's own arithmetic, in the page, so the sandbox re-ranks live.
  function impliedOf(row, m) {
    var growth = clamp(typeof row.change_7d === 'number' ? row.change_7d : 0, m.growth_floor, m.growth_cap);
    var growthF = 1 + (growth / 100) * m.growth_weight;
    var ageD = row.age_days === null || row.age_days === undefined ? m.unknown_age_days : row.age_days;
    var ageF = m.age_floor + (Math.min(Math.max(ageD, 0), m.age_window_days) / m.age_window_days) * m.age_range;
    var breadthF = 1 + Math.min(Math.max(row.chains.length - 1, 0), m.breadth_max_chains) * m.breadth_per_chain;
    return {
      implied: Math.max(1, Math.round(row.tvl_usd * m.base_multiple * growthF * ageF * breadthF)),
      growthF: growthF, ageF: ageF, breadthF: breadthF, growthPct: growth,
    };
  }

  function viewRows() {
    var m = state.sandbox ? Object.assign({}, DATA.model, state.sandbox) : DATA.model;
    var rows = DATA.rows.map(function (r) {
      if (!state.sandbox) return r;
      var v = impliedOf(r, m);
      return Object.assign({}, r, {
        implied_value_usd: v.implied,
        growth_factor: Math.round(v.growthF * 1e4) / 1e4,
        age_factor: Math.round(v.ageF * 1e4) / 1e4,
        breadth_factor: Math.round(v.breadthF * 1e4) / 1e4,
        sandbox_rank: 0,
      });
    });
    if (state.sandbox) {
      rows.sort(function (a, b) {
        return b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1);
      });
      rows.forEach(function (r, i) { r.sandbox_rank = i + 1; });
    }
    return rows;
  }

  function filteredRows(list) {
    var q = state.q.trim().toLowerCase();
    return list.filter(function (r) {
      if (state.watchOnly && !r.watchlist) return false;
      if (state.category !== 'all' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) === -1) return false;
      if (q && r.name.toLowerCase().indexOf(q) === -1 && r.slug.indexOf(q) === -1) return false;
      return true;
    });
  }

  function sortedRows(list) {
    var key = state.sort;
    var dir = state.dir;
    var val = function (r) {
      if (key === 'implied') return r.implied_value_usd;
      if (key === 'tvl') return r.tvl_usd;
      if (key === 'change') return r.change_7d === null ? -Infinity : r.change_7d;
      if (key === 'age') return r.age_days === null ? -1 : r.age_days;
      if (key === 'name') return r.name.toLowerCase();
      return r.sandbox_rank || r.rank;
    };
    return list.slice().sort(function (a, b) {
      var va = val(a), vb = val(b);
      if (typeof va === 'string') return va < vb ? -dir : va > vb ? dir : 0;
      return (va - vb) * dir;
    });
  }

  function readHash() {
    var h = window.location.hash.replace(/^#/, '');
    var parts = h ? h.split('&') : [];
    parts.forEach(function (p) {
      var kv = p.split('=');
      var k = decodeURIComponent(kv[0] || '');
      var v = decodeURIComponent(kv[1] || '');
      if (k === 'detail') state.selected = v || null;
      if (k === 'watchlist') state.watchOnly = v === '1';
      if (k === 'category') state.category = v || 'all';
      if (k === 'tab') state.tab = v || 'board';
    });
  }

  function writeHash() {
    var parts = [];
    if (state.selected) parts.push('detail=' + encodeURIComponent(state.selected));
    if (state.watchOnly) parts.push('watchlist=1');
    if (state.category !== 'all') parts.push('category=' + encodeURIComponent(state.category));
    if (state.tab !== 'board') parts.push('tab=' + state.tab);
    var next = parts.length ? '#' + parts.join('&') : '';
    if (window.location.hash !== next) history.replaceState(null, '', next || window.location.pathname + window.location.search);
  }

  function header() {
    var watch = DATA.rows.filter(function (r) { return r.watchlist; });
    var top = DATA.rows[0];
    return el('header', { class: 'top' }, [
      el('div', { class: 'brand' }, [
        el('span', { class: 'dot', 'aria-hidden': 'true' }),
        el('span', { class: 'brand-name', text: 'Token Radar · radar-2' }),
      ]),
      el('div', { class: 'top-meta' }, [
        el('span', {}, [document.createTextNode('Snapshot '), el('b', { text: DATA.as_of || '—' })]),
        el('span', {}, [document.createTextNode('Top implied '), el('b', { class: 'num', text: top ? money(top.implied_value_usd) : '—' })]),
        el('span', {}, [document.createTextNode('Watchlist '), el('b', { class: 'num', text: String(watch.length) + ' / ' + String(DATA.watchlist_size || watch.length) })]),
      ]),
    ]);
  }

  function lede() {
    return el('div', { class: 'lede' }, [
      el('div', {}, [
        el('h1', { text: 'Which token launch would be worth the most?' }),
        el('p', {}, [
          document.createTextNode('A radar over every protocol in the sealed DefiLlama snapshot that records no token. Each row states what its token would be worth if the protocol kept its record, and how to farm it. '),
          el('b', { text: 'The watchlist is the floor, never the ceiling: ' }),
          document.createTextNode('the board ranks all ' + DATA.board_size + ' rankable pre-token protocols, watchlist and below it alike.'),
        ]),
        el('p', {}, [
          document.createTextNode('Implied value = TVL × 0.30 × growth × age × breadth. '),
          el('b', { text: 'It is the entry\u2019s own claim, never a prediction' }),
          document.createTextNode(' of whether or when a token is issued.'),
        ]),
      ]),
      el('div', { class: 'facts' }, [
        el('div', { class: 'fact' }, [el('span', { text: 'Protocols ranked' }), el('b', { class: 'num', text: String(DATA.board_size) })]),
        el('div', { class: 'fact' }, [el('span', { text: 'Watchlist covered' }), el('b', { class: 'num', text: String(DATA.watchlist_size) + ' of ' + String(DATA.watchlist_size) })]),
        el('div', { class: 'fact' }, [el('span', { text: 'Live-token set aside' }), el('b', { class: 'num', text: String(DATA.live_size) })]),
        el('div', { class: 'fact' }, [el('span', { text: 'Watchlist floor' }), el('b', { class: 'num', text: money(DATA.floor_usd) })]),
        el('div', { class: 'fact' }, [el('span', { text: 'Model' }), el('b', { class: 'num', text: DATA.model_version || 'radar-2' })]),
      ]),
    ]);
  }

  function tabs() {
    function tab(key, label, n) {
      var kids = [document.createTextNode(label + ' ')];
      if (n > 0) kids.push(el('span', { class: 'n', text: String(n) }));
      return el('button', {
        type: 'button', class: 'tab', 'aria-pressed': state.tab === key ? 'true' : 'false',
        onclick: function () { state.tab = key; state.selected = null; writeHash(); render(); },
      }, kids);
    }
    return el('div', { class: 'tabs' }, [
      tab('board', 'Board', DATA.board_size),
      tab('live', 'Live token', DATA.live_size),
      tab('model', 'Model', 0),
    ]);
  }

  function controls() {
    var cats = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var chains = Array.from(new Set(DATA.rows.reduce(function (a, r) { return a.concat(r.chains); }, []))).sort();
    var search = el('input', {
      type: 'search', value: state.q, placeholder: 'Search name or slug…', 'aria-label': 'Search protocols',
      oninput: function (e) { state.q = e.target.value; render(); },
    });
    var catSel = el('select', {
      'aria-label': 'Category',
      onchange: function (e) { state.category = e.target.value; writeHash(); render(); },
    }, [el('option', { value: 'all', text: 'All categories' })].concat(cats.map(function (c) {
      return el('option', { value: c, text: c, selected: c === state.category ? 'selected' : null });
    })));
    var chainSel = el('select', {
      'aria-label': 'Chain',
      onchange: function (e) { state.chain = e.target.value; render(); },
    }, [el('option', { value: 'all', text: 'All chains' })].concat(chains.map(function (c) {
      return el('option', { value: c, text: c, selected: c === state.chain ? 'selected' : null });
    })));
    var watch = el('label', { class: 'toggle' }, [
      el('input', {
        type: 'checkbox', checked: state.watchOnly ? 'checked' : null,
        onchange: function (e) { state.watchOnly = e.target.checked; writeHash(); render(); },
      }),
      document.createTextNode('Watchlist only'),
    ]);
    return el('div', { class: 'controls' }, [
      el('div', { class: 'field' }, [el('label', { text: 'Search' }), search]),
      el('div', { class: 'field' }, [el('label', { text: 'Category' }), catSel]),
      el('div', { class: 'field' }, [el('label', { text: 'Chain' }), chainSel]),
      watch,
    ]);
  }

  function sortHeader(key, label, cls) {
    var arrow = state.sort === key ? (state.dir < 0 ? ' ↓' : ' ↑') : '';
    return el('th', { class: cls || '' }, [
      el('button', {
        type: 'button',
        text: label + arrow,
        onclick: function () {
          if (state.sort === key) state.dir = -state.dir;
          else { state.sort = key; state.dir = key === 'name' ? 1 : -1; }
          render();
        },
      }),
    ]);
  }

  function boardTable() {
    var all = viewRows();
    var list = sortedRows(filteredRows(all));
    var max = all.length ? all[0].implied_value_usd : 1;
    var head = el('tr', {}, [
      sortHeader('rank', '#'),
      sortHeader('name', 'Protocol'),
      sortHeader('tvl', 'TVL', 'r'),
      sortHeader('change', '7d', 'r'),
      sortHeader('age', 'Age', 'r'),
      sortHeader('implied', 'Implied value', 'r'),
    ]);
    var body = el('tbody', {});
    if (list.length === 0) {
      return el('div', { class: 'empty' }, [
        el('h2', { text: 'No protocol matches that filter' }),
        el('p', { text: 'Loosen the search or clear the filters to see the board again.' }),
        el('button', {
          class: 'btn primary', type: 'button', text: 'Clear filters',
          onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; state.watchOnly = false; writeHash(); render(); },
        }),
      ]);
    }
    list.forEach(function (r) {
      var rank = r.sandbox_rank || r.rank;
      var chg = r.change_7d;
      var row = el('tr', {
        class: state.selected === r.slug ? 'sel' : '',
        onclick: function () { state.selected = r.slug; writeHash(); render(); },
      }, [
        el('td', { class: 'num', text: String(rank) }),
        el('td', {}, [
          el('span', { class: 'name', text: r.name }),
          r.watchlist ? el('span', { class: 'badge', text: 'Watchlist' }) : null,
          el('div', { class: 'sub', text: (r.category || 'Other') + ' · ' + r.chains.slice(0, 3).join(', ') + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') }),
          el('div', { class: 'bar', 'aria-hidden': 'true' }, [el('i', { style: 'width:' + Math.max(1, Math.round((r.implied_value_usd / max) * 100)) + '%' })]),
        ]),
        el('td', { class: 'num r', text: money(r.tvl_usd) }),
        el('td', { class: 'num r ' + (chg === null ? '' : chg >= 0 ? 'up' : 'down'), text: pct(chg) }),
        el('td', { class: 'num r', text: age(r.age_days) }),
        el('td', { class: 'num r', text: money(r.implied_value_usd) }),
      ]);
      body.appendChild(row);
    });
    var wrap = el('div', {}, [
      el('div', { class: 'count' }, [
        document.createTextNode('Showing '),
        el('b', { text: String(list.length) }),
        document.createTextNode(' of ' + DATA.board_size + ' ranked protocols' + (state.sandbox ? ' · sandbox model' : '')),
      ]),
      el('table', { class: 'board' }, [el('thead', {}, [head]), body]),
    ]);
    return wrap;
  }

  function liveTable() {
    var head = el('tr', {}, [
      el('th', { text: 'Protocol' }),
      el('th', { class: 'r', text: 'TVL' }),
      el('th', { class: 'r', text: 'Market cap' }),
      el('th', { class: 'r', text: '7d' }),
    ]);
    var body = el('tbody', {});
    DATA.live.forEach(function (p) {
      body.appendChild(el('tr', {}, [
        el('td', {}, [
          el('span', { class: 'name', text: p.name }),
          el('div', { class: 'sub', text: (p.category || 'Other') + ' · ' + p.chains.slice(0, 3).join(', ') }),
        ]),
        el('td', { class: 'num r', text: money(p.tvl_usd) }),
        el('td', { class: 'num r', text: money(p.mcap_usd) }),
        el('td', { class: 'num r ' + (p.change_7d === null ? '' : p.change_7d >= 0 ? 'up' : 'down'), text: pct(p.change_7d) }),
      ]));
    });
    return el('div', {}, [
      el('p', { class: 'muted', text: 'These protocols already have a token that trades, so the board shows the market\u2019s own value for them and never ranks them as launches. They are set aside, not scored.' }),
      el('div', { style: 'height:12px' }),
      el('table', { class: 'board' }, [el('thead', {}, [head]), body]),
    ]);
  }

  function factorRow(label, value, share, note) {
    return el('div', { class: 'frow' }, [
      el('span', { text: label }),
      el('span', { class: 'num', text: value }),
      el('div', { class: 'fbar', 'aria-hidden': 'true' }, [el('i', { style: 'width:' + Math.round(share * 100) + '%' })]),
      el('span', { class: 'num', text: note }),
    ]);
  }

  function detail() {
    var row = null;
    viewRows().forEach(function (r) { if (r.slug === state.selected) row = r; });
    if (!row) return null;
    var m = DATA.model;
    var base = row.tvl_usd * m.base_multiple;
    var steps = row.farm_steps || [];
    return el('aside', { class: 'drawer', role: 'dialog', 'aria-label': row.name }, [
      el('button', {
        class: 'close', type: 'button', text: 'Close ✕',
        onclick: function () { state.selected = null; writeHash(); render(); },
      }),
      el('h2', { text: row.name }),
      el('p', { class: 'meta', text: 'Rank #' + (row.sandbox_rank || row.rank) + ' · ' + (row.category || 'Other') + ' · ' + row.chains.join(', ') + (row.watchlist ? ' · Watchlist' : '') }),
      el('div', { class: 'kv' }, [
        el('div', {}, [el('span', { text: 'Implied value' }), el('b', { text: money(row.implied_value_usd) })]),
        el('div', {}, [el('span', { text: 'TVL' }), el('b', { text: money(row.tvl_usd) })]),
        el('div', {}, [el('span', { text: '7-day change' }), el('b', { class: row.change_7d !== null && row.change_7d < 0 ? 'down' : 'up', text: pct(row.change_7d) })]),
        el('div', {}, [el('span', { text: 'Running with no token' }), el('b', { text: age(row.age_days) })]),
      ]),
      el('h3', { text: 'How the value is scored' }),
      el('div', { class: 'factors' }, [
        factorRow('Base · TVL × 0.30', money(base), 1, '× ' + m.base_multiple.toFixed(2)),
        factorRow('Growth · 7d', '× ' + row.growth_factor.toFixed(2), Math.min(row.growth_factor / 1.6, 1), pct(row.change_7d)),
        factorRow('Age · no token', '× ' + row.age_factor.toFixed(2), row.age_factor / 1.2, age(row.age_days)),
        factorRow('Breadth · chains', '× ' + row.breadth_factor.toFixed(2), row.breadth_factor / 1.2, String(row.chains.length) + ' chains'),
      ]),
      el('p', { class: 'muted', text: 'Implied value is the entry\u2019s own claim from the snapshot\u2019s figures. It does not predict whether or when ' + row.name + ' issues a token.' }),
      el('div', { style: 'height:18px' }),
      el('h3', { text: 'Farm plan · ' + steps.length + ' steps' }),
      el('ol', { class: 'steps' }, steps.map(function (s) {
        var parts = s.split(' Cost: ');
        var main = parts[0];
        var rest = parts.length > 1 ? parts.slice(1).join(' Cost: ') : '';
        return el('li', {}, [el('p', { text: main }), rest ? el('p', { class: 'cost', text: 'Cost: ' + rest }) : null]);
      })),
    ]);
  }

  function modelPanel() {
    var m = DATA.model;
    function slider(key, label, min, max, step, fmt) {
      var cur = state.sandbox && state.sandbox[key] !== undefined ? state.sandbox[key] : m[key];
      return el('div', { class: 'slider' }, [
        el('label', {}, [document.createTextNode(label), el('b', { text: fmt(cur) })]),
        el('input', {
          type: 'range', min: String(min), max: String(max), step: String(step), value: String(cur),
          'aria-label': label,
          oninput: function (e) {
            if (!state.sandbox) state.sandbox = { base_multiple: m.base_multiple, growth_weight: m.growth_weight, breadth_per_chain: m.breadth_per_chain };
            state.sandbox[key] = parseFloat(e.target.value);
            render();
          },
        }),
      ]);
    }
    return el('div', { class: 'modelbox' }, [
      el('h2', { text: 'The model · ' + (DATA.model_version || 'radar-2') }),
      el('p', { text: 'Every input is a figure from the sealed snapshot: TVL, seven-day growth, days running with no token, and chain count. No protocol name is ever special-cased; one function scores every row.' }),
      el('div', { class: 'formula', text: 'implied = TVL × 0.30 × growth × age × breadth\n growth  = 1 + clamp(change_7d, -50%, +150%) / 100 × 0.60\n age     = 0.70 + min(age_days, 1460) / 1460 × 0.50   (unknown age: 365d)\n breadth = 1 + 0.05 × min(chains − 1, 4)' }),
      el('h3', { text: 'Sandbox · move a dial and the board re-ranks' }),
      el('div', { class: 'sliders' }, [
        slider('base_multiple', 'Base multiple (TVL ×)', 0.1, 0.5, 0.01, function (v) { return '× ' + v.toFixed(2); }),
        slider('growth_weight', 'Growth weight', 0, 1, 0.05, function (v) { return v.toFixed(2); }),
        slider('breadth_per_chain', 'Breadth per extra chain', 0, 0.1, 0.01, function (v) { return '+' + Math.round(v * 100) + '%'; }),
      ]),
      el('div', { style: 'margin-top:14px' }, [
        el('button', {
          class: 'btn', type: 'button', text: 'Reset to the shipped model',
          onclick: function () { state.sandbox = null; state.tab = 'board'; render(); },
        }),
      ]),
      el('p', { class: 'note', text: 'The sandbox changes only this page\u2019s view. The shipped board in board.json is scored with the constants above; the sandbox shows what the model does, it does not rewrite the entry.' }),
    ]);
  }

  function footer() {
    return el('footer', { class: 'foot' }, [
      el('p', { text: 'Data: ' + (DATA.source || 'DefiLlama snapshot') + '. Snapshot as of ' + (DATA.as_of || '—') + '; the watchlist floor is ' + money(DATA.floor_usd) + ' of TVL.' }),
      el('p', { text: '“Records no token” means the snapshot\u2019s record carries no token, never that the protocol has none. A board\u2019s implied value is the entry\u2019s own claim, never a prediction of a launch.' }),
    ]);
  }

  function render() {
    app.textContent = '';
    var shell = el('div', { class: 'shell' }, [
      header(),
      lede(),
      tabs(),
    ]);
    if (state.tab === 'board') {
      shell.appendChild(controls());
      shell.appendChild(boardTable());
    } else if (state.tab === 'live') {
      shell.appendChild(liveTable());
    } else {
      shell.appendChild(modelPanel());
    }
    if (state.tab === 'board') shell.appendChild(modelPanel());
    shell.appendChild(footer());
    var drawer = state.selected ? detail() : null;
    if (drawer) shell.appendChild(drawer);
    app.appendChild(shell);
  }

  readHash();
  window.addEventListener('hashchange', function () {
    state.selected = null; state.watchOnly = false; state.category = 'all'; state.tab = 'board';
    readHash();
    render();
  });
  render();
})();
