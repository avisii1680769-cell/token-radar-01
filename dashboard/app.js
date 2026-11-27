(function () {
  'use strict';
  const D = window.RADAR;
  const app = document.getElementById('board');
  if (!D) { app.textContent = 'Snapshot data is missing. Run main.ts and open out/dashboard/index.html.'; return; }
  const state = { tab: 'ranked', q: '', category: '', chain: '', watch: false, sort: 'rank', dir: 1 };
  const money = n => n == null || !Number.isFinite(n) ? 'Not reported'
    : Math.abs(n) >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B'
    : Math.abs(n) >= 1e6 ? '$' + (n / 1e6).toFixed(1) + 'M'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);
  const pct = n => n == null ? 'Not reported' : (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  const age = n => n == null ? 'Unknown' : n.toLocaleString('en-US') + 'd';
  const category = r => r.category || 'Unclassified';
  const times = n => n.toFixed(3) + '×';
  const sourceRows = () => state.tab === 'ranked' ? D.rows : D.live;
  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === 'text') n.textContent = value;
      else if (key.startsWith('on')) n.addEventListener(key.slice(2), value);
      else if (value != null) n.setAttribute(key, value);
    }
    for (const c of children.flat()) if (c != null) n.append(typeof c === 'string' ? document.createTextNode(c) : c);
    return n;
  }
  function filtered() {
    const query = state.q.trim().toLowerCase();
    return sourceRows().filter(r => (!state.category || category(r) === state.category)
      && (!state.chain || r.chains.includes(state.chain)) && (!state.watch || r.is_watchlist)
      && [r.name, r.slug, category(r), ...r.chains].join(' ').toLowerCase().includes(query));
  }
  function ordered() {
    return filtered().sort((a, b) => {
      const av = state.sort === 'mcap_usd' && a.market_cap_status !== 'available' ? null : a[state.sort];
      const bv = state.sort === 'mcap_usd' && b.market_cap_status !== 'available' ? null : b[state.sort];
      const tie = (a.rank || 0) - (b.rank || 0) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
      if (av == null || bv == null) return av == null && bv == null ? tie : av == null ? 1 : -1;
      return (av - bv) * state.dir || tie;
    });
  }
  function metric(label, value, note) {
    return el('div', { class: 'metric' }, el('span', { class: 'eyebrow', text: label }),
      el('strong', { text: value }), el('span', { class: 'muted', text: note }));
  }
  function reset() {
    state.q = ''; state.category = ''; state.chain = ''; state.watch = false;
    document.getElementById('q').value = '';
    document.getElementById('category').value = '';
    document.getElementById('chain').value = '';
    document.getElementById('watch-only').checked = false;
    drawTable();
  }
  function select(id, label, values, all) {
    const input = el('select', { id, onchange: e => { state[id] = e.target.value; drawTable(); } },
      el('option', { value: '', text: all }), values.map(v => el('option', { value: v, text: v })));
    return el('label', { class: 'field' }, el('span', { text: label }), input);
  }
  const search = el('input', { type: 'search', id: 'q', placeholder: 'Name, category or chain…',
    oninput: e => { state.q = e.target.value; drawTable(); } });
  const filters = el('section', { class: 'filters', 'aria-label': 'Filter protocols' },
    el('label', { class: 'field search' }, el('span', { text: 'Search protocols' }), search),
    select('category', 'Category', [], 'All categories'), select('chain', 'Chain', [], 'All chains'),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', id: 'watch-only',
      onchange: e => { state.watch = e.target.checked; drawTable(); } }), 'Watchlist only'),
    el('button', { class: 'reset', type: 'button', text: 'Reset filters', onclick: reset }));
  function setOptions(id, values, all) {
    document.getElementById(id).replaceChildren(el('option', { value: '', text: all }),
      ...values.map(v => el('option', { value: v, text: v })));
  }
  function switchTab(tab) {
    state.tab = tab; state.sort = tab === 'ranked' ? 'rank' : 'mcap_usd'; state.dir = tab === 'ranked' ? 1 : -1;
    for (const button of document.querySelectorAll('[data-tab]')) button.setAttribute('aria-pressed', String(button.dataset.tab === tab));
    document.getElementById('watch-only').disabled = tab !== 'ranked';
    const rows = sourceRows();
    setOptions('category', [...new Set(rows.map(category))].sort(), 'All categories');
    setOptions('chain', [...new Set(rows.flatMap(r => r.chains))].sort(), 'All chains');
    reset();
  }
  function heading(key, label) {
    const selected = state.sort === key;
    const direction = selected ? state.dir === 1 ? 'ascending' : 'descending' : 'none';
    return el('th', { scope: 'col', 'aria-sort': direction }, el('button', {
      type: 'button', 'data-sort': key, 'aria-label': label + ', ' + direction,
      onclick: () => {
        state.dir = selected ? -state.dir : key === 'rank' ? 1 : -1; state.sort = key; drawTable();
        document.querySelector('[data-sort="' + key + '"]').focus({ preventScroll: true });
      },
    }, label, el('span', { class: 'sort-arrow', 'aria-hidden': 'true', text: selected ? state.dir === 1 ? ' ↑' : ' ↓' : ' ↕' })));
  }
  function identity(r) {
    return el('div', { class: 'identity', 'data-protocol': r.slug },
      el('span', { class: 'monogram', 'aria-hidden': 'true', text: r.name.slice(0, 2).toUpperCase() }),
      el('div', {}, el('strong', { text: r.name }), el('span', { class: 'muted', text: category(r) + ' · ' + (r.chains.slice(0, 2).join(', ') || 'Chain unreported')
        + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') })));
  }
  function cap(r) {
    return r.market_cap_status === 'available' ? money(r.mcap_usd)
      : r.market_cap_status === 'missing' ? 'Not reported' : 'Invalid record';
  }
  function drawTable() {
    const ranked = state.tab === 'ranked', rows = ordered();
    document.getElementById('result-count').textContent = rows.length + ' / ' + sourceRows().length + ' protocols';
    document.getElementById('view-note').textContent = ranked
      ? 'No token recorded in the snapshot · Select a protocol for its full research plan'
      : 'Recorded-token reference set · Excluded from every rank and implied value';
    const region = document.getElementById('results');
    if (!rows.length) {
      region.replaceChildren(el('div', { class: 'empty' }, el('h3', { text: 'No matching protocols' }),
        el('p', { text: 'Try a broader search or clear the active filters.' })));
      return;
    }
    const topValue = Math.max(...D.rows.map(r => r.implied_value_usd));
    const body = el('tbody', {}, rows.map(r => el('tr', { 'data-slug': r.slug, tabindex: '0',
      'aria-label': 'Open ' + r.name + ' details', onclick: () => openDetail(r),
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r); } },
    },
    el('td', { class: 'rank', text: ranked ? String(r.rank).padStart(2, '0') : '—' }),
    el('td', {}, identity(r)),
    el('td', { class: 'numeric', text: money(r.tvl_usd) }),
    el('td', { class: 'numeric ' + (r.change_7d == null ? 'muted' : r.change_7d >= 0 ? 'positive' : 'negative'), text: pct(r.change_7d) }),
    el('td', { class: 'numeric', text: age(r.age_days) }),
    el('td', { class: 'numeric value' }, el('strong', { text: ranked ? money(r.implied_value_usd) : cap(r) }),
      ranked ? el('div', { class: 'value-track', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(1, r.implied_value_usd / topValue * 100) + '%' })) : null),
    el('td', {}, el('span', { class: 'badge ' + (r.is_watchlist ? 'watched' : ''), text: ranked
      ? r.is_watchlist ? 'Watchlist' : 'Discovery' : 'Recorded' })))));
    region.replaceChildren(el('table', {},
      el('caption', { class: 'sr-only', text: ranked ? 'Ranked radar. Column buttons sort the board. Values are model scenarios.' : 'Recorded tokens; positive market caps only, missing and invalid records labeled explicitly.' }),
      el('thead', {}, el('tr', {}, ranked ? heading('rank', 'Rank') : el('th', { scope: 'col', text: 'Set' }),
        el('th', { scope: 'col', text: 'Protocol / category / chains' }), heading('tvl_usd', 'TVL'),
        heading('change_7d', '7d change'), heading('age_days', 'Age'),
        ranked ? heading('implied_value_usd', 'Implied value') : heading('mcap_usd', 'Market cap'),
        el('th', { scope: 'col', text: 'Coverage' }))), body));
  }
  const dialog = el('dialog', { id: 'detail', 'aria-labelledby': 'detail-title' });
  let previousFocus;
  dialog.addEventListener('close', () => { if (previousFocus && previousFocus.isConnected) previousFocus.focus({ preventScroll: true }); });
  function fact(label, value) { return el('div', { class: 'fact' }, el('dt', { text: label }), el('dd', { text: value })); }
  function openDetail(r) {
    previousFocus = document.activeElement;
    const f = r.model;
    dialog.dataset.slug = r.slug;
    const facts = el('dl', { class: 'facts' }, fact('TVL', money(r.tvl_usd)), fact('7d TVL change', pct(r.change_7d)),
      fact('Age since listing', age(r.age_days)), fact('Category', category(r)),
      fact('Chains', r.chains.join(', ') || 'Not reported'), fact('First listed', r.listed_at || 'Unknown'));
    const left = el('aside', { class: 'detail-facts' }, el('h3', { text: 'Snapshot inputs' }), facts);
    let right;
    if (f) {
      const factorRows = [ ['Category residual', f.category_multiple], ['Weekly momentum', f.growth_multiplier],
        ['Listing maturity', f.maturity_multiplier], ['Chain diversity', f.diversity_multiplier],
        ['TVL scale', f.scale_multiplier], ['Observation quality', f.observation_multiplier] ];
      const rebuilt = Math.max(1, Math.min(1e14, Math.round(r.tvl_usd * factorRows.reduce((x, item) => x * item[1], 1))));
      left.append(el('h3', { text: 'Valuation factors' }), el('dl', { class: 'factor-list' }, factorRows.map(([label, value]) =>
        el('div', { 'data-factor': label }, el('dt', { text: label }), el('dd', { text: times(value), title: String(value) })))),
      el('p', { class: 'muted small', text: f.category_peers + ' category peers · ' + Math.round(f.category_weight * 100)
        + '% local weight, remainder pooled. ' + f.calibration_peers + ' positive-cap peers overall.' }),
      el('p', { class: 'audit', text: rebuilt === r.implied_value_usd ? 'Factor reconstruction matches board.json' : 'Warning: factors differ from board.json' }),
      el('p', { class: 'muted small', text: 'TVL × all six factors, rounded to whole dollars and capped at $100T. Missing age uses '
        + D.calibration.references.age + 'd; missing growth uses zero with an observation discount. Age is listing history, not proof of token absence.' }));
      right = el('section', { class: 'plan' }, el('div', { class: 'section-label' }, el('h3', { text: 'Conditional farm plan' }),
        el('span', { class: 'muted', text: r.farm_steps.length + ' steps · costs & time included' })),
        el('p', { class: 'plan-note', text: 'Verify current features and eligibility before acting. No launch, points program or allocation is established by this snapshot.' }),
        el('ol', { class: 'steps' }, r.farm_steps.map(s => el('li', { text: s }))));
    } else {
      left.append(el('h3', { text: 'Recorded token' }), el('p', { text: 'Market cap: ' + cap(r) }),
        el('p', { class: 'muted', text: 'Symbol: ' + (r.symbol || 'Not reported') + ' · Token ID: ' + (r.gecko_id || 'Not reported') }));
      right = el('section', { class: 'plan' }, el('h3', { text: 'Reference set only' }),
        el('p', { text: 'This snapshot records a token marker. This protocol is excluded from the ranked radar and has no implied valuation or pre-token farm plan.' }),
        el('p', { class: 'muted', text: 'Only positive recorded market caps are displayed as amounts and used for calibration. Missing caps are unavailable; zero or negative sentinel values are invalid records. Snapshot figures are not current market quotes.' }));
    }
    dialog.replaceChildren(el('header', { class: 'detail-head' }, el('div', {},
      el('span', { class: 'eyebrow', text: f ? 'Protocol dossier / Rank ' + r.rank : 'Recorded-token reference' }),
      el('h2', { id: 'detail-title', text: r.name })),
      el('div', { class: 'detail-value' }, el('strong', { text: f ? money(r.implied_value_usd) : cap(r) }),
        el('span', { class: 'muted', text: f ? 'Peer scenario: ' + money(f.low_value_usd) + ' – ' + money(f.high_value_usd) : 'Snapshot market cap' })),
      el('button', { class: 'close', type: 'button', text: 'Close ×', 'aria-label': 'Close details', onclick: () => dialog.close() })),
      el('div', { class: 'detail-body' }, left, right));
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
  }
  app.replaceChildren(el('div', { class: 'shell' },
    el('header', { class: 'masthead' }, el('a', { class: 'brand', href: '#board' },
      el('span', { class: 'radar-mark', 'aria-hidden': 'true' }), 'TOKEN / RADAR'),
      el('div', { class: 'snapshot' }, el('span', { class: 'online-dot' }), 'OFFLINE SNAPSHOT', el('b', { text: D.as_of }))),
    el('section', { class: 'intro' }, el('div', {}, el('span', { class: 'eyebrow', text: 'RESEARCH TERMINAL / 02' }),
      el('h1', {}, 'Before the token.', el('em', { text: ' Start with the evidence.' }))),
      el('p', { text: 'Snapshot-relative valuations. Conditional farm plans. No launch predictions or promised rewards.' })),
    el('section', { class: 'metrics', 'aria-label': 'Coverage summary' },
      metric('Ranked protocols', D.board_size, 'No token recorded · CEX excluded'),
      metric('Watchlist covered', D.watchlist_size + ' / ' + D.watchlist_size, money(D.floor_usd) + ' TVL floor'),
      metric('Beyond watchlist', D.outside_watchlist_size, D.below_floor_size + ' board rows below the TVL floor'),
      metric('Recorded tokens', D.live_size, 'Separate reference set · never ranked')),
    el('div', { class: 'toolbar' }, el('nav', { class: 'tabs', 'aria-label': 'Protocol datasets' },
      el('button', { type: 'button', 'data-tab': 'ranked', 'aria-pressed': 'true', text: 'Ranked radar', onclick: () => switchTab('ranked') }),
      el('button', { type: 'button', 'data-tab': 'live', 'aria-pressed': 'false', text: 'Recorded tokens · ' + D.live_size, onclick: () => switchTab('live') })),
      el('span', { class: 'model-tag', text: D.calibration.peer_count + ' calibration peers / sealed data' })),
    filters,
    el('section', { class: 'board-panel', 'aria-label': 'Protocol board' },
      el('div', { class: 'table-info' }, el('span', { id: 'view-note' }), el('strong', { id: 'result-count', 'aria-live': 'polite' })),
      el('div', { id: 'results', class: 'table-scroll' })),
    el('details', { class: 'method' }, el('summary', { text: 'Model notes / peer-calibrated, not a price target' }),
      el('p', { text: D.methodology }),
      el('p', { text: 'Only ' + D.calibration.peer_count + ' positive-cap, non-CEX records calibrate the model. Category log medians shrink toward the pooled median with prior strength '
        + D.model.category_prior + '. Listing age is measured at ' + D.as_of + '. 7d change is a percentage, not a fraction. Scenario ranges reflect peer dispersion; they are not confidence intervals. The board reserves every watchlist member, then fills by modeled value. Discovery means outside the watchlist, including rows above its floor.' })),
    el('footer', {}, el('span', { text: 'TOKEN / RADAR — reproducible snapshot research' }),
      el('span', { text: D.model_version + ' · No external requests' }))), dialog);
  app.setAttribute('aria-busy', 'false');
  switchTab('ranked');
})();
