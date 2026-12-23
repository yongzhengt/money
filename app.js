'use strict';

// [name, icon, hue of the soft colour behind the icon]. Names must match apps-script/Code.gs.
const CATEGORIES = {
  expense: [['Food & Drinks', '🍜', 55], ['Transport', '🚇', 250], ['Groceries', '🛒', 140], ['Shopping', '🛍️', 350], ['Bills & Utilities', '🧾', 95],
    ['Entertainment', '🎬', 300], ['Health', '💊', 25], ['Transfers', '💸', 190], ['Others', '📦', 75]],
  income: [['Salary', '💼', 160], ['Allowance', '🎓', 160], ['Refund', '↩️', 160], ['Transfer in', '💰', 160], ['Other income', '➕', 160]],
};
const ICON = Object.fromEntries([...CATEGORIES.expense, ...CATEGORIES.income]);
const HUE = Object.fromEntries([...CATEGORIES.expense, ...CATEGORIES.income].map(([c, , hue]) => [c, hue]));
const emo = (cat, fallback = '📦') => `<span class="emo" style="--h:${HUE[cat] ?? 75}">${ICON[cat] || fallback}</span>`;
const METHODS = ['PayLah!', 'PayNow', 'Card', 'Apple Pay', 'Cash', 'Bank transfer', 'Other'];
// Foreign codes must match CODES in apps-script/Code.gs.
const CURRENCIES = ['SGD', 'MYR', 'USD', 'THB', 'IDR', 'JPY', 'KRW', 'CNY', 'HKD', 'TWD', 'VND', 'PHP', 'INR', 'AUD', 'NZD', 'EUR', 'GBP', 'CHF', 'CAD'];
// For the Shortcut's optional Apple Intelligence "Use Model" step; Code.gs reads its JSON answer.
const AI_PROMPT = 'Below is text read from an iPhone screenshot of a payment, money transfer or payment notification in Singapore. '
  + 'Reply with only a JSON object and nothing else, like {"amount": 12.5, "payee": "Kopitiam", "type": "expense", "category": "Food & Drinks"}. '
  + 'Ignore ads, vouchers and promotions on the screen. '
  + 'amount: the money actually paid or received, as a number (not a balance, limit, reward or fee). payee: the shop or person paid, or who paid me. '
  + 'type: "expense" or "income". category: one of ' + [...CATEGORIES.expense, ...CATEGORIES.income].map(c => c[0]).join(', ') + '. '
  + "Use null for anything you can't tell. Text: ";

const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => 'S$' + Number(n || 0).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sum = list => list.reduce((a, t) => a + (Number(t.amount) || 0), 0);
const pad = n => String(n).padStart(2, '0');
const monthKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const dayKey = d => `${monthKey(d)}-${pad(d.getDate())}`;
const localDateTime = d => `${dayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const parseLocal = s => { const [y, m, d, h = 0, mi = 0] = s.split(/[-T:]/).map(Number); return new Date(y, m - 1, d, h, mi); };

const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

const state = {
  settings: store.get('mt.settings', { url: '', key: '', budget: 0 }),
  budgets: store.get('mt.budgets', {}), // monthly limit per category, e.g. { Transport: 80 }
  txns: store.get('mt.cache', []),
  month: monthKey(new Date()),
  filter: null, // a category name, or null for everything
  view: 'days', // 'days', 'months' or 'years'
  day: dayKey(new Date()), // 'YYYY-MM-DD', or null for the whole month
  busy: 0,
};

/* ───────────────────────── data: your Google Sheet, or demo data on this phone ───────────────────────── */

const remote = {
  async call(query, body) {
    const { url, key } = state.settings;
    let res;
    try {
      res = body
        // text/plain keeps this a "simple" request, which Apps Script accepts from another site.
        ? await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, key }) })
        : await fetch(url + '?' + new URLSearchParams({ ...query, key }));
    } catch {
      throw new Error('Couldn’t reach your sheet. Check your connection, and that the web app is deployed with access “Anyone”.');
    }
    let data;
    try { data = await res.json(); } catch { throw new Error('Unexpected reply. Check the Web app URL (it should end in /exec).'); }
    if (!data.ok) throw new Error(data.error || 'Request failed');
    return data;
  },
  list() { return this.call({ action: 'list' }); },
  ping() { return this.call({ action: 'ping' }); },
  save(body) { return this.call(null, body); },
};

const demo = {
  load() {
    let all = store.get('mt.demo', null);
    if (!all) { all = seedDemo(); store.set('mt.demo', all); }
    return all;
  },
  async list() { return { transactions: this.load() }; },
  async ping() { return { message: 'Demo mode' }; },
  async save({ action, id, key, ...fields }) {
    const all = this.load();
    let t = null;
    if (action === 'add') { t = { id: 'd' + Date.now().toString(36), app: 'Manual', raw: '', ...fields }; all.push(t); }
    if (action === 'update') { t = all.find(x => x.id === id); Object.assign(t, fields); }
    if (action === 'delete') all.splice(all.findIndex(x => x.id === id), 1);
    store.set('mt.demo', all);
    return { transaction: t, id };
  },
};

const api = () => (state.settings.url === 'demo' ? demo : remote);

async function refresh(quiet) {
  if (!state.settings.url) return render();
  busy(1);
  try {
    const data = await api().list();
    state.txns = data.transactions || [];
    store.set('mt.cache', state.txns);
  } catch (err) {
    if (!quiet) toast(err.message);
  } finally {
    busy(-1);
    render();
  }
}

function busy(delta) {
  state.busy += delta;
  $('#refreshBtn').classList.toggle('spin', state.busy > 0);
}

/* ───────────────────────── rendering ───────────────────────── */

function render() {
  const connected = !!state.settings.url;
  $('#welcome').hidden = connected;
  $('#dash').hidden = !connected;
  $('#fab').hidden = !connected;
  $('#demoNote').hidden = state.settings.url !== 'demo';

  const [y, m] = state.month.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  $('#monthLabel').textContent = first.toLocaleDateString('en-SG', { month: 'long', year: 'numeric' });
  $('#nextM').disabled = state.month >= monthKey(new Date());
  if (!connected) return;

  const inMonth = state.txns.filter(t => (t.date || '').startsWith(state.month));
  const spent = sum(inMonth.filter(t => t.type !== 'income'));
  const income = sum(inMonth.filter(t => t.type === 'income'));
  const net = income - spent;
  const spentIn = prefix => sum(state.txns.filter(t => t.type !== 'income' && (t.date || '').startsWith(prefix)));
  const monthName = first.toLocaleDateString('en-SG', { month: 'long' });
  // The big number is what the list below shows: the chosen day, or the whole month.
  const day = state.day && dayLabel(state.day); // "Today", "Yesterday" or "Tue, 22 Dec"
  $('#shownLabel').textContent = 'Spent ' + (!day ? 'in ' + monthName : /day$/.test(day) ? day.toLowerCase() : 'on ' + day);
  $('#shown').textContent = money(state.day ? spentIn(state.day) : spent);
  $('#spentLabel').textContent = monthName;
  $('#spent').textContent = money(spent);
  $('#yearLabel').textContent = y;
  $('#spentYear').textContent = money(spentIn(y + '-'));
  const inMonthName = ' in ' + first.toLocaleDateString('en-SG', { month: 'short' });
  $('#incomeLabel').textContent = 'Income' + inMonthName;
  $('#netLabel').textContent = 'Net' + inMonthName;
  $('#income').textContent = money(income);
  $('#net').textContent = (net < 0 ? '−' : '+') + money(Math.abs(net));

  renderBudget(spent, first);
  renderReview();
  renderCategories(inMonth, spent);
  $(`input[name=view][value=${state.view}]`).checked = true;
  $('#daysView').hidden = state.view !== 'days';
  $('#months').hidden = state.view === 'days';
  if (state.view === 'days') { renderDays(inMonth); renderList(inMonth); }
  else renderMonths();
}

const defaultDay = () => (state.month === monthKey(new Date()) ? dayKey(new Date()) : null);
const shortMoney = n => (n ? 'S$' + Math.round(n).toLocaleString('en-SG') : '–');
const dayLabel = k => (k === dayKey(new Date()) ? 'Today' : k === dayKey(new Date(Date.now() - 864e5)) ? 'Yesterday'
  : parseLocal(k).toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short' }));

// A strip of the month's days, each with its spending; the list below shows the chosen day.
function renderDays(inMonth) {
  const [y, m] = state.month.split('-').map(Number);
  const last = state.month === monthKey(new Date()) ? new Date().getDate() : new Date(y, m, 0).getDate();
  const spentBy = {};
  for (const t of inMonth) if (t.type !== 'income') spentBy[t.date.slice(0, 10)] = (spentBy[t.date.slice(0, 10)] || 0) + (Number(t.amount) || 0);
  const max = Math.max(0, ...Object.values(spentBy));
  let chips = '';
  for (let d = 1; d <= last; d++) {
    const k = `${state.month}-${pad(d)}`;
    const amt = spentBy[k] || 0;
    chips += `<button class="day-chip${state.day === k ? ' on' : ''}" data-day="${k}" aria-pressed="${state.day === k}" aria-label="${dayLabel(k)}: ${money(amt)} spent">
      <span class="dow">${parseLocal(k).toLocaleDateString('en-SG', { weekday: 'short' })}</span><span class="dnum">${d}</span>
      <span class="dbar">${amt ? `<i style="--h:${(amt / max).toFixed(3)}"></i>` : ''}</span><span class="damt">${shortMoney(amt)}</span></button>`;
  }
  const total = Object.values(spentBy).reduce((a, b) => a + b, 0);
  $('#days').innerHTML = `<button class="day-chip all${state.day ? '' : ' on'}" data-day="" aria-pressed="${!state.day}" aria-label="Whole month: ${money(total)} spent">
      <span class="dow">Month</span><span class="dnum">All</span><span class="dbar"></span><span class="damt">${shortMoney(total)}</span></button>
    <div class="day-strip" id="dayStrip">${chips}</div>`;
  const strip = $('#dayStrip');
  const on = $('.day-chip.on', strip);
  strip.scrollLeft = on ? on.offsetLeft - (strip.clientWidth - on.offsetWidth) / 2 : strip.scrollWidth;
}

// One row per month, or per year in the yearly view.
function renderMonths() {
  const yearly = state.view === 'years';
  const size = yearly ? 4 : 7; // of 'YYYY-MM'
  $('#monthsTitle').textContent = yearly ? 'Year by year' : 'Month by month';
  $('#monthsCol').textContent = yearly ? 'Year' : 'Month';
  const now = monthKey(new Date());
  const by = { [now.slice(0, size)]: { spent: 0, income: 0, latest: now } };
  for (const t of state.txns) {
    const month = (t.date || '').slice(0, 7);
    if (!month) continue;
    const row = by[month.slice(0, size)] ??= { spent: 0, income: 0, latest: month };
    row[t.type === 'income' ? 'income' : 'spent'] += Number(t.amount) || 0;
    if (month > row.latest) row.latest = month;
  }
  $('#monthRows').innerHTML = Object.keys(by).sort().reverse().map(k => {
    const { spent, income, latest } = by[k];
    const net = income - spent;
    const [y, m] = k.split('-').map(Number);
    const label = yearly ? k : new Date(y, m - 1, 1).toLocaleDateString('en-SG', { month: 'short', year: 'numeric' });
    return `<tr data-month="${latest}"${k === state.month.slice(0, size) ? ' class="on"' : ''}><th scope="row"><button>${label}</button></th>
      <td>${money(spent)}</td><td>${money(income)}</td><td${net >= 0 ? ' class="in"' : ''}>${net < 0 ? '−' : '+'}${money(Math.abs(net))}</td></tr>`;
  }).join('');
}

// Compared in cents, so a rounding error never tips an exactly spent budget over.
const budgetLevel = (spent, budget) => (Math.round(spent * 100) > Math.round(budget * 100) ? 'crit' : spent / budget >= 0.8 ? 'warn' : 'ok');

function renderBudget(spent, first) {
  const budget = Number(state.settings.budget) || 0;
  const el = $('#budget');
  el.hidden = !budget;
  if (!budget) return;
  const used = spent / budget;
  const level = budgetLevel(spent, budget);
  el.dataset.level = level;
  $('.meter-fill', el).style.width = Math.min(used, 1) * 100 + '%';
  const meter = $('.meter', el);
  meter.setAttribute('aria-valuemax', budget);
  meter.setAttribute('aria-valuenow', spent.toFixed(2));

  let daysText = '';
  if (state.month === monthKey(new Date())) {
    const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    const left = last - new Date().getDate() + 1;
    daysText = ` · ${left} day${left === 1 ? '' : 's'} to go`;
  }
  $('.meter-text', el).innerHTML = level === 'crit'
    ? `<span class="status-icon">⚠︎</span> Over budget by <b>${money(spent - budget)}</b> (budget ${money(budget)})`
    : `${level === 'warn' ? '<span class="status-icon">⚠︎</span> ' + Math.round(used * 100) + '% used · ' : ''}<b>${money(budget - spent)}</b> left of ${money(budget)}${daysText}`;
}

function renderReview() {
  const n = state.txns.filter(t => t.status === 'review').length;
  const b = $('#reviewBanner');
  b.hidden = !n;
  b.innerHTML = `<span class="status-icon">⚠︎</span> ${n} payment${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} checking <span class="chev">›</span>`;
}

function renderCategories(inMonth, spent) {
  const totals = {};
  for (const t of inMonth) {
    if (t.type === 'income' || !(Number(t.amount) > 0)) continue;
    const c = t.category || 'Others';
    totals[c] ??= { amount: 0, count: 0 };
    totals[c].amount += Number(t.amount) || 0;
    totals[c].count++;
  }
  for (const c in state.budgets) totals[c] ??= { amount: 0, count: 0 }; // a budget shows even before you spend
  const has = c => (state.budgets[c] ? 1 : 0);
  const rows = Object.entries(totals).sort((a, b) => has(b[0]) - has(a[0]) || b[1].amount - a[1].amount);
  const max = Math.max(0, ...rows.map(r => r[1].amount));
  $('#cats').innerHTML = rows.map(([cat, v]) => {
    const share = spent ? Math.round((v.amount / spent) * 100) : 0;
    const budget = state.budgets[cat];
    const level = budget ? budgetLevel(v.amount, budget) : '';
    const left = budget ? `${money(Math.abs(budget - v.amount))} ${level === 'crit' ? 'over' : 'left'}` : '';
    const tip = `${cat}: ${money(v.amount)}${budget ? ` of ${money(budget)} budget, ${left}` : ''}, ${share}% of spending, ${v.count} payment${v.count === 1 ? '' : 's'}`;
    const bar = budget
      ? `<span class="meter"><span class="meter-fill" style="width:${Math.min(v.amount / budget, 1) * 100}%"></span></span><span class="bar-val">${level === 'ok' ? '' : '<span class="status-icon">⚠︎</span> '}${left}</span>`
      : `<span class="bar" style="--p:${max ? (v.amount / max).toFixed(4) : 0}"></span><span class="bar-val">${money(v.amount)}</span>`;
    return `<button class="cat-row${state.filter === cat ? ' active' : ''}" data-cat="${esc(cat)}" data-level="${level}" title="${esc(tip)}" aria-label="${esc(tip)}. Tap to show only these.">
      ${emo(cat)}<span class="cat-name">${esc(cat)}${budget ? `<span class="cat-of"><b>${money(v.amount)}</b> of ${money(budget)}</span>` : ''}</span>
      <span class="bar-area">${bar}</span>
    </button>`;
  }).join('') || '<p class="hint">Nothing spent this month.</p>';
}

function renderList(inMonth) {
  let items = inMonth;
  if (state.filter) items = items.filter(t => (t.category || 'Others') === state.filter);
  if (state.day) items = items.filter(t => (t.date || '').startsWith(state.day));
  items = [...items].sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  const bar = $('#filterBar');
  bar.hidden = !state.filter;
  bar.innerHTML = state.filter ? `<button class="chip-x" id="clearFilter">${ICON[state.filter] || ''} ${esc(state.filter)} ✕</button>` : '';

  if (!items.length) {
    const when = state.day ? (dayLabel(state.day) === 'Today' ? 'today' : 'on ' + dayLabel(state.day)) : 'this month';
    $('#list').innerHTML = `<p class="empty">${state.filter ? `Nothing in this category ${when}.` : `No payments ${when}.<br>Double-tap the back of your iPhone on a payment screen, or tap + to add one.`}</p>`;
    return;
  }

  const groups = new Map();
  for (const t of items) {
    const k = (t.date || '').slice(0, 10);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  let html = '';
  for (const [k, list] of groups) {
    const label = dayLabel(k);
    const daySpent = sum(list.filter(t => t.type !== 'income'));
    html += `<h3 class="day"><span>${label}</span><span>${daySpent ? money(daySpent) + ' spent' : ''}</span></h3><ul class="txns">`;
    html += list.map(rowHtml).join('') + '</ul>';
  }
  $('#list').innerHTML = html;
}

function rowHtml(t) {
  const income = t.type === 'income';
  const time = t.date && t.date.length > 10 ? parseLocal(t.date).toLocaleTimeString('en-SG', { hour: 'numeric', minute: '2-digit' }) : '';
  const sub = [t.category, t.method, time].filter(Boolean).join(' · ');
  return `<li><button class="txn" data-id="${esc(t.id)}">
    ${emo(t.category, income ? '➕' : '📦')}
    <span class="txn-main">
      <span class="txn-name">${esc(t.merchant || 'Unknown payee')}${t.status === 'review' ? '<span class="flag">⚠︎ Check</span>' : ''}</span>
      <span class="txn-sub">${esc(sub)}</span>
    </span>
    <span class="txn-amt${income ? ' in' : ''}">${income ? '+' : '−'}${money(t.amount)}</span>
  </button></li>`;
}

/* ───────────────────────── add / edit ───────────────────────── */

let editing = null;
let rates = null; // { day, per: { MYR: 3.21, … } }: how much one S$ buys

// Shows what a foreign amount comes to in S$, fetching the day's rates the first time.
async function showRate() {
  const el = $('#editForm').elements;
  const hint = $('#rateHint');
  hint.hidden = el.currency.value === 'SGD';
  if (hint.hidden) return;
  const out = $('b', hint);
  if (rates?.day !== dayKey(new Date())) {
    out.textContent = 'Getting the exchange rate…';
    try {
      const data = await (await fetch('https://open.er-api.com/v6/latest/SGD')).json();
      rates = { day: dayKey(new Date()), per: data.rates };
      if (!rates.per.MYR) throw 0;
    } catch {
      rates = null;
      out.textContent = 'Couldn’t get the exchange rate. Pick SGD and enter the S$ amount.';
      return;
    }
  }
  if (el.currency.value !== 'SGD') out.textContent = `≈ ${money(parseAmount(el.amount.value) / rates.per[el.currency.value])} at today’s rate`;
}

const parseAmount = v => parseFloat(String(v).replace(/[^\d.]/g, '')) || 0;

function openEdit(t) {
  editing = t || null;
  const f = $('#editForm');
  const el = f.elements;
  f.reset(); // back to SGD: saved amounts are always in S$
  $('#rateHint').hidden = true;
  const d = t || { type: 'expense', date: localDateTime(new Date()), method: 'PayNow' };
  el.type.value = d.type === 'income' ? 'income' : 'expense';
  el.amount.value = d.amount ? Number(d.amount).toFixed(2) : '';
  el.merchant.value = d.merchant || '';
  el.payMethod.value = METHODS.includes(d.method) ? d.method : 'Other';
  el.date.value = (d.date || localDateTime(new Date())).slice(0, 16);
  el.note.value = d.note || '';
  renderCategoryChips(el.type.value, d.category);
  $('#payeeLabel').textContent = el.type.value === 'income' ? 'Received from' : 'Paid to';
  $('#editTitle').textContent = !t ? 'Add payment' : t.status === 'review' ? 'Check payment' : 'Edit payment';
  $('#deleteBtn').hidden = !t;
  $('#rawBox').hidden = !(t && t.raw);
  $('#rawBox pre').textContent = (t && t.raw) || '';
  $('#rawBox').open = !!(t && t.status === 'review');

  const names = [...new Set(state.txns.map(x => x.merchant).filter(Boolean))].sort();
  $('#merchantList').innerHTML = names.map(n => `<option value="${esc(n)}">`).join('');
  $('#editDlg').showModal();
  // The sheet couldn't get a rate ("HKD 73.21 (no exchange rate: …)"): convert it here, so Save is enough.
  const foreign = !d.amount && el.note.value.match(/^([A-Z]{3}) ([\d.]+) \(no exchange rate/);
  if (foreign && CURRENCIES.includes(foreign[1])) {
    [, el.currency.value, el.amount.value] = foreign;
    el.note.value = '';
    showRate();
  }
  if (!t) setTimeout(() => el.amount.focus(), 50);
}

function renderCategoryChips(type, selected) {
  const list = CATEGORIES[type] || CATEGORIES.expense;
  if (!list.some(([c]) => c === selected)) selected = null;
  $('#catChips').innerHTML = list.map(([c, icon]) =>
    `<label><input type="radio" name="category" value="${esc(c)}"${c === selected ? ' checked' : ''}><span>${icon} ${esc(c)}</span></label>`).join('');
}

async function saveEdit(e) {
  e.preventDefault();
  const el = e.target.elements;
  let amount = parseAmount(el.amount.value);
  let note = el.note.value.trim();
  const currency = el.currency.value;
  if (currency !== 'SGD') {
    if (!rates) { toast('No exchange rate yet. Try again, or enter the S$ amount.'); showRate(); return; }
    const rate = 1 / rates.per[currency];
    note = [`${currency} ${amount.toFixed(2)} at ${Number(rate.toPrecision(4))}`, note].filter(Boolean).join(' · ');
    amount *= rate;
  }
  amount = Math.round(amount * 100) / 100;
  if (!(amount > 0)) { toast('Enter an amount'); el.amount.focus(); return; }
  const type = el.type.value;
  const fields = {
    type,
    amount,
    merchant: el.merchant.value.trim(),
    category: el.category?.value || (type === 'income' ? 'Other income' : 'Others'),
    method: el.payMethod.value,
    date: el.date.value || localDateTime(new Date()),
    note,
    status: 'ok',
  };
  const was = editing;
  $('#editDlg').close();

  // Show the change straight away, then confirm with the sheet.
  let temp = null;
  if (was) Object.assign(was, fields, { raw: '' });
  else { temp = { id: 'tmp' + Date.now(), app: 'Manual', ...fields }; state.txns.push(temp); }
  state.month = fields.date.slice(0, 7);
  if (state.day) state.day = fields.date.slice(0, 10); // jump to the day you saved it on
  render();

  try {
    const res = await api().save(was ? { action: 'update', id: was.id, ...fields } : { action: 'add', ...fields });
    if (temp && res.transaction) Object.assign(temp, res.transaction);
    store.set('mt.cache', state.txns);
    render(); // the row now carries the sheet's id, so tapping it edits the right payment
    toast(was ? 'Saved' : 'Added');
  } catch (err) {
    toast('Not saved: ' + err.message);
    refresh(true);
  }
}

async function deleteEditing() {
  const t = editing;
  if (!t || !confirm(`Delete ${money(t.amount)}${t.merchant ? ' · ' + t.merchant : ''}?`)) return;
  $('#editDlg').close();
  state.txns = state.txns.filter(x => x !== t);
  render();
  try {
    await api().save({ action: 'delete', id: t.id });
    store.set('mt.cache', state.txns);
    toast('Deleted');
  } catch (err) {
    toast('Not deleted: ' + err.message);
    refresh(true);
  }
}

/* ───────────────────────── category budgets ───────────────────────── */

function openBudgets() {
  $('#budgetFields').innerHTML = CATEGORIES.expense.map(([c, icon]) =>
    `<label class="budget-field"><span>${icon} ${esc(c)}</span><input name="${esc(c)}" value="${state.budgets[c] || ''}" inputmode="decimal" placeholder="No limit" autocomplete="off"></label>`).join('');
  $('#budgetsDlg').showModal();
}

function saveBudgets(e) {
  e.preventDefault();
  state.budgets = {};
  for (const [cat, value] of new FormData(e.target)) {
    const n = parseFloat(value.replace(/[^\d.]/g, ''));
    if (n > 0) state.budgets[cat] = n;
  }
  store.set('mt.budgets', state.budgets);
  $('#budgetsDlg').close();
  render();
  toast('Saved');
}

/* ───────────────────────── settings ───────────────────────── */

function openSettings() {
  const el = $('#settingsForm').elements;
  el.url.value = state.settings.url === 'demo' ? '' : state.settings.url || '';
  el.key.value = state.settings.key || '';
  el.budget.value = state.settings.budget || '';
  status(state.settings.url === 'demo' ? 'Demo mode is on. Enter your Web app URL and key to switch to your sheet.' : '');
  $('#settingsDlg').showModal();
}

function status(msg, kind) {
  const p = $('#connStatus');
  p.textContent = msg;
  p.className = 'hint' + (kind ? ' ' + kind : '');
}

// mt.theme: '' follows the phone, 'light' or 'dark' overrides it. mt.colour: '' is blue, 'mono' is black & white.
function applyTheme() {
  const theme = localStorage.getItem('mt.theme') || '';
  const colour = localStorage.getItem('mt.colour') || '';
  document.documentElement.style.colorScheme = theme;
  document.documentElement.dataset.colour = colour;
  $('#settingsForm').elements.theme.value = theme;
  $('#settingsForm').elements.colour.value = colour;
  $('meta[name=theme-color]').content = getComputedStyle(document.body).backgroundColor;
}

async function saveSettings(e) {
  e.preventDefault();
  const el = e.target.elements;
  const url = el.url.value.trim();
  const key = el.key.value.trim();
  const budget = parseFloat(String(el.budget.value).replace(/[^\d.]/g, '')) || 0;
  const keepDemo = !url && state.settings.url === 'demo';

  if (url && !keepDemo) {
    if (!/^https:\/\/script\.google(usercontent)?\.com\/.+\/exec$/.test(url)) return status('The Web app URL should start with https://script.google.com/ and end in /exec.', 'err');
    if (!key) return status('Paste the secret key from the Apps Script log.', 'err');
    status('Connecting…');
    const prev = state.settings;
    state.settings = { url, key, budget };
    try {
      await remote.ping();
    } catch (err) {
      state.settings = prev;
      return status(err.message, 'err');
    }
    if (prev.url === 'demo' || prev.url !== url) { state.txns = []; state.filter = null; }
  } else {
    state.settings = { ...state.settings, budget, url: keepDemo ? 'demo' : '', key: keepDemo ? '' : key };
  }
  store.set('mt.settings', state.settings);
  $('#settingsDlg').close();
  toast(state.settings.url === 'demo' ? 'Saved' : state.settings.url ? 'Connected ✅' : 'Saved');
  refresh();
}

function useDemo() {
  state.settings = { url: 'demo', key: '', budget: state.settings.budget || 1500 };
  store.set('mt.settings', state.settings);
  $('#settingsDlg').open && $('#settingsDlg').close();
  refresh();
}

async function copyShortcutLink() {
  const el = $('#settingsForm').elements;
  const url = el.url.value.trim();
  const key = el.key.value.trim();
  if (!url || !key) return status('Fill in the Web app URL and secret key first.', 'err');
  const link = `${url}?key=${encodeURIComponent(key)}&reply=text`;
  try {
    await navigator.clipboard.writeText(link);
    status('Copied. Paste it into “Get Contents of URL” in your Shortcut.', 'ok');
  } catch {
    prompt('Copy this link:', link);
  }
}

/* ───────────────────────── demo data ───────────────────────── */

function seedDemo() {
  const now = new Date();
  const at = (daysAgo, h, m) => { const d = new Date(now); d.setDate(d.getDate() - daysAgo); d.setHours(h, m, 0, 0); return localDateTime(d); };
  const rows = [
    [0, 8, 12, 'expense', 4.8, 'Ya Kun Kaya Toast', 'Food & Drinks', 'PayLah!'],
    [0, 12, 34, 'expense', 5.5, 'Kopitiam', 'Food & Drinks', 'PayLah!'],
    [0, 18, 40, 'expense', 14.2, 'Grab', 'Transport', 'Apple Pay'],
    [1, 9, 5, 'expense', 2.1, 'SimplyGo', 'Transport', 'Card'],
    [1, 13, 2, 'expense', 12.8, 'Ahmad Bin Ali', 'Transfers', 'PayNow'],
    [1, 19, 30, 'expense', 62.35, 'Fairprice Finest', 'Groceries', 'Card'],
    [2, 12, 15, 'expense', 3.5, 'Ah Hock Fried Hokkien Mee', 'Food & Drinks', 'PayNow'],
    [2, 20, 10, 'income', 15, 'Ben Ong', 'Transfer in', 'PayLah!'],
    [3, 21, 0, 'expense', 45.9, 'Shopee', 'Shopping', 'Card'],
    [4, 12, 40, 'expense', 8.2, 'Gong Cha', 'Food & Drinks', 'PayLah!'],
    [5, 10, 0, 'expense', 38, 'Singtel', 'Bills & Utilities', 'Card'],
    [6, 19, 45, 'expense', 26, 'Golden Village', 'Entertainment', 'Apple Pay'],
    [7, 8, 30, 'expense', 2.1, 'SimplyGo', 'Transport', 'Card'],
    [8, 13, 10, 'expense', 18.6, 'Watsons', 'Health', 'Apple Pay'],
    [9, 12, 30, 'expense', 6.5, 'Koufu', 'Food & Drinks', 'PayNow'],
    [10, 9, 0, 'income', 1200, 'Part-time pay', 'Salary', 'Bank transfer'],
    [11, 19, 0, 'expense', 89.9, 'Uniqlo', 'Shopping', 'Card'],
    [12, 12, 20, 'expense', 7.2, 'McDonald’s', 'Food & Drinks', 'Apple Pay'],
    [14, 18, 0, 'expense', 20, 'John Tan', 'Transfers', 'PayNow'],
    [33, 12, 0, 'expense', 5.2, 'Kopitiam', 'Food & Drinks', 'PayLah!'],
    [36, 19, 0, 'expense', 54.1, 'Sheng Siong', 'Groceries', 'Card'],
    [40, 10, 0, 'income', 1200, 'Part-time pay', 'Salary', 'Bank transfer'],
  ];
  const list = rows.map(([d, h, m, type, amount, merchant, category, method], i) =>
    ({ id: 'd' + i, date: at(d, h, m), type, amount, merchant, category, method, app: '', note: '', status: 'ok', raw: '' }));
  list.push({
    id: 'dreview', date: at(0, 15, 3), type: 'expense', amount: 0, merchant: '', category: 'Others', method: 'PayNow',
    app: 'DBS/POSB', note: '', status: 'review', raw: 'digibank\nTransfer Submitted\nPayNow\nScheduled for 23 Dec',
  });
  return list;
}

/* ───────────────────────── small helpers & wiring ───────────────────────── */

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

function shiftMonth(delta) {
  const [y, m] = state.month.split('-').map(Number);
  state.month = monthKey(new Date(y, m - 1 + delta, 1));
  state.filter = null;
  state.day = defaultDay();
  render();
  scrollTo({ top: 0 });
}

$('#editForm').elements.payMethod.innerHTML = METHODS.map(m => `<option>${m}</option>`).join('');
$('#editForm').elements.currency.innerHTML = CURRENCIES.map(c => `<option>${c}</option>`).join('');
$('#editForm').addEventListener('submit', saveEdit);
$('#editForm').addEventListener('input', e => { if (e.target.name === 'amount' || e.target.name === 'currency') showRate(); });
$('#editForm').addEventListener('change', e => {
  if (e.target.name !== 'type') return;
  const keep = e.target.form.elements.category?.value;
  renderCategoryChips(e.target.value, keep);
  $('#payeeLabel').textContent = e.target.value === 'income' ? 'Received from' : 'Paid to';
});
$('#deleteBtn').addEventListener('click', deleteEditing);
$('#settingsForm').addEventListener('submit', saveSettings);
$('#budgetsBtn').addEventListener('click', openBudgets);
$('#budgetsForm').addEventListener('submit', saveBudgets);
$('#copyLink').addEventListener('click', copyShortcutLink);
$('#copyPrompt').addEventListener('click', async e => {
  const btn = e.currentTarget;
  try { await navigator.clipboard.writeText(AI_PROMPT); } catch { prompt('Copy this prompt:', AI_PROMPT); return; }
  btn.textContent = 'Copied ✓';
  setTimeout(() => { btn.textContent = 'Copy the prompt'; }, 2000);
});
$('#demoBtn').addEventListener('click', useDemo);
$('#welcomeDemo').addEventListener('click', useDemo);
$('#settingsBtn').addEventListener('click', openSettings);
$('#refreshBtn').addEventListener('click', () => refresh());
$('#prevM').addEventListener('click', () => shiftMonth(-1));
$('#nextM').addEventListener('click', () => shiftMonth(1));
$('#fab').addEventListener('click', () => openEdit());
$('#reviewBanner').addEventListener('click', () => {
  const t = state.txns.find(x => x.status === 'review');
  if (t) openEdit(t);
});

document.addEventListener('click', e => {
  if (e.target.closest('[data-close]')) e.target.closest('dialog').close();
  if (e.target.closest('[data-open-settings]')) openSettings();
  if (e.target.closest('#clearFilter')) { state.filter = null; render(); }
  const chip = e.target.closest('.day-chip');
  if (chip) { state.day = chip.dataset.day || null; render(); }
  const mrow = e.target.closest('tr[data-month]');
  if (mrow) {
    const yearly = state.view === 'years';
    state.month = mrow.dataset.month;
    state.view = yearly ? 'months' : 'days'; // a year opens its months, a month its days
    state.filter = null;
    state.day = defaultDay();
    render();
    if (!yearly) scrollTo({ top: 0 });
  }
  const row = e.target.closest('.txn');
  if (row) {
    const t = state.txns.find(x => String(x.id) === row.dataset.id);
    t ? openEdit(t) : refresh();
  }
  const cat = e.target.closest('.cat-row');
  if (cat) {
    state.filter = state.filter === cat.dataset.cat ? null : cat.dataset.cat;
    state.view = 'days';
    state.day = null; // a category shows the whole month
    render();
    if (state.filter) $('#filterBar').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});
// Tapping the dim area outside a sheet closes it.
for (const dlg of document.querySelectorAll('dialog')) {
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
}
// Coming back to the app (e.g. after Back Tap logged a payment) pulls the latest from the sheet.
document.addEventListener('change', e => {
  if (e.target.name === 'view') { state.view = e.target.value; render(); }
  if (e.target.name === 'theme' || e.target.name === 'colour') { localStorage.setItem('mt.' + e.target.name, e.target.value); applyTheme(); }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(true); });

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');

applyTheme();
render();
refresh(true);
if (location.hash === '#add' && state.settings.url) openEdit();
if (location.hash === '#settings') openSettings();
