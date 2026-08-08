const state = { config: null, catalog: null, cart: new Map() };

const el = (id) => document.getElementById(id);
const money = (amount, currency) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(amount);

async function getJson(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.message || res.statusText), { body, status: res.status });
  return body;
}

function renderConfig(config) {
  const env = String(config.appEnv || 'unknown').toLowerCase();
  const banner = el('env-banner');
  banner.dataset.env = env;
  banner.textContent = `${config.appName} • env: ${env} • api: ${config.apiBaseUrl} • promos: ${
    config.features.promos ? 'on' : 'off'
  } • reviews: ${config.features.reviews ? 'on' : 'off'}`;

  el('store-name').textContent = config.appName;
  el('support-link').href = `mailto:${config.supportEmail}`;
  el('footer-build').textContent = `build: ${config.buildSha}`;
  el('footer-env').textContent = `env: ${env}`;
  document.title = `${config.appName} — ${env}`;
}

function renderCatalog(filter = 'all') {
  const { items, currency, promosEnabled, reviewsEnabled } = state.catalog;
  const grid = el('product-grid');
  grid.textContent = '';

  for (const p of items.filter((p) => filter === 'all' || p.category === filter)) {
    const li = document.createElement('li');
    li.className = 'card';
    li.innerHTML = `
      <span class="thumb" aria-hidden="true">${p.emoji}</span>
      ${promosEnabled ? '<span class="promo-tag">Promo price</span>' : ''}
      <h3>${p.name}</h3>
      <span class="cat">${p.category}</span>
      <p class="blurb">${p.blurb}</p>
      ${reviewsEnabled && p.rating ? `<span class="rating">★ ${p.rating} / 5</span>` : ''}
      <span class="price">${money(p.price, currency)}${
        p.listPrice ? `<span class="list-price">${money(p.listPrice, currency)}</span>` : ''
      }</span>`;

    const button = document.createElement('button');
    button.className = 'add';
    if (p.stock === 0) {
      button.disabled = true;
      button.textContent = 'Sold out';
    } else {
      button.textContent = 'Add to cart';
      button.addEventListener('click', () => addToCart(p));
    }
    li.append(button);
    grid.append(li);
  }
}

function renderCategories() {
  const select = el('category-filter');
  for (const category of [...new Set(state.catalog.items.map((p) => p.category))].sort()) {
    select.append(new Option(category, category));
  }
  select.addEventListener('change', () => renderCatalog(select.value));
}

function addToCart(product) {
  const line = state.cart.get(product.id) ?? { ...product, qty: 0 };
  line.qty = Math.min(line.qty + 1, Math.min(10, product.stock));
  state.cart.set(product.id, line);
  renderCart();
  openCart(true);
}

function renderCart() {
  const currency = state.catalog?.currency;
  const list = el('cart-items');
  list.textContent = '';
  let total = 0;

  for (const line of state.cart.values()) {
    total += line.price * line.qty;
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `${line.name} × ${line.qty}`;
    const right = document.createElement('span');
    right.textContent = money(line.price * line.qty, currency);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${line.name}`);
    remove.addEventListener('click', () => {
      state.cart.delete(line.id);
      renderCart();
    });
    li.append(label, right, remove);
    list.append(li);
  }

  el('cart-count').textContent = String([...state.cart.values()].reduce((n, l) => n + l.qty, 0));
  el('cart-total').textContent = state.cart.size ? money(total, currency) : '—';
  el('checkout').disabled = state.cart.size === 0;
}

function openCart(open) {
  el('cart-panel').hidden = !open;
  el('cart-toggle').setAttribute('aria-expanded', String(open));
}

async function checkout() {
  const result = el('checkout-result');
  result.dataset.state = 'pending';
  result.textContent = 'Contacting payment gateway…';

  try {
    const order = await postJson('/api/checkout', {
      items: [...state.cart.values()].map((l) => ({ id: l.id, qty: l.qty })),
    });
    result.dataset.state = 'ok';
    result.textContent = `Order ${order.orderId} placed for ${money(order.total, order.currency)}. Gateway credential fingerprint ${order.gateway.credentialFingerprint} (${order.gateway.environment}).`;
    state.cart.clear();
    renderCart();
  } catch (err) {
    result.dataset.state = 'error';
    result.textContent =
      err.body?.error === 'payment_not_configured'
        ? 'Checkout blocked: payment secrets were not provisioned in this environment.'
        : `Checkout failed: ${err.body?.error ?? err.message}`;
  }
}

async function postJson(path, payload) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.message || res.statusText), { body, status: res.status });
  return body;
}

async function renderEnvReport() {
  const caption = el('env-caption');
  const tbody = el('env-table').querySelector('tbody');
  tbody.textContent = '';

  try {
    const report = await getJson('/api/env-report');
    const provisioned = report.variables.filter((v) => v.provided).length;
    caption.textContent = `${provisioned}/${report.variables.length} variables provisioned • checked ${new Date(
      report.checkedAt
    ).toLocaleTimeString()} • node ${report.runtime.node}${
      report.missing.length ? ` • missing: ${report.missing.join(', ')}` : ''
    }`;

    for (const v of report.variables) {
      const tr = document.createElement('tr');
      const value = v.secret
        ? v.provided
          ? `${v.value} · fp ${v.fingerprint}`
          : 'not set'
        : v.value ?? 'not set';
      tr.innerHTML = `
        <th scope="row"><code>${v.name}</code>${v.required ? ' *' : ''}</th>
        <td>${value}</td>
        <td>${v.source}</td>
        <td class="status status-${v.status}">${v.status}</td>`;
      tbody.append(tr);
    }
  } catch (err) {
    caption.textContent = `Could not load env report: ${err.message}`;
  }
}

async function init() {
  el('cart-toggle').addEventListener('click', () => openCart(el('cart-panel').hidden));
  el('checkout').addEventListener('click', checkout);
  el('refresh-report').addEventListener('click', renderEnvReport);

  const [config, catalog] = await Promise.all([getJson('/api/config'), getJson('/api/products')]);
  state.config = config;
  state.catalog = catalog;

  renderConfig(config);
  renderCategories();
  renderCatalog();
  renderCart();
  await renderEnvReport();
}

init().catch((err) => {
  el('env-banner').textContent = `Startup failed: ${err.message}`;
});
