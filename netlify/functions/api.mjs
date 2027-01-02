import { getStore } from '@netlify/blobs';

export const config = { path: ['/api', '/p/:id'] };
const safe = v => String(v || '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const image = dataUrl => {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(dataUrl || '');
  return m ? new Response(Buffer.from(m[2], 'base64'), { headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=86400' } }) : new Response('Not found', { status: 404 });
};

// Prottek product er link: Facebook e oi product er naam o chhobi dekhay, tarpor website e niye jay
async function productPage(url, store) {
  const db = await store.get('db', { type: 'json' });
  const id = decodeURIComponent(url.pathname.slice(3));
  const p = db && db.products.find(x => x.id === id);
  if (!p) return Response.redirect(url.origin + '/', 302);
  const photo = String(p.image).startsWith('data:') ? `/api?photo=${encodeURIComponent(p.id)}` : p.image;
  const v = p.variants[0];
  const title = `${p.name}${v ? ' - Tk ' + (v.discountPrice || v.price) : ''} | ${db.settings.storeName}`;
  const target = `/?p=${encodeURIComponent(p.id)}`;
  return new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${safe(title)}</title>
<meta property="og:type" content="website"><meta property="og:title" content="${safe(title)}">
<meta property="og:description" content="${safe(p.description)}"><meta property="og:image" content="${safe(new URL(photo, url.origin).href)}">
<meta property="og:url" content="${safe(url.origin + url.pathname)}">
<script>location.replace(${JSON.stringify(target)} + location.hash)</script></head>
<body><a href="${safe(target)}">${safe(p.name)}</a></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
const json = o => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default async (request) => {
  try {
    const store = getStore({ name: 'shop', consistency: 'strong' });
    const url = new URL(request.url);
    const images = () => getStore({ name: 'shop-images', consistency: 'strong' });
    if (url.pathname.startsWith('/p/')) return await productPage(url, store);
    if (url.searchParams.has('img')) return image(await images().get(url.searchParams.get('img')));
    if (url.searchParams.has('photo')) {
      const data = await store.get('db', { type: 'json' });
      return image(data?.products.find(x => x.id === url.searchParams.get('photo'))?.image);
    }
    const req = request.method === 'POST' ? await request.json() : null;
    const adminPass = process.env.ADMIN_PASS;

    // Duijon eksathe order dile jeno kono order hariye na jay, tai abar try kore
    for (let attempt = 0; attempt < 6; attempt++) {
      const entry = await store.getWithMetadata('db', { type: 'json' });
      const db = entry ? entry.data : null;
      const write = async next => (await store.setJSON('db', next, entry ? { onlyIfMatch: entry.etag } : { onlyIfNew: true })).modified;

      if (!req) return json(publicData_(db));
      if (req.action === 'order') {
        const before = db ? db.rev : 0;
        const result = placeOrder_(db, req);
        if (!result.ok || db.rev === before || await write(db)) return json(result);
        continue;
      }
      const pass = db ? db.settings.adminPass : adminPass;
      if (!pass) return json({ ok: false, error: 'ADMIN_PASS is not set in Netlify.' });
      if (req.pass !== pass) return json({ ok: false, error: 'Wrong password!' });
      if (req.action === 'upload') {
        if (!/^data:image\/jpeg;base64,/.test(req.data || '') || req.data.length > 2000000) return json({ ok: false, error: 'The photo is too large or invalid.' });
        const id = crypto.randomUUID();
        await images().set(id, req.data);
        return json({ ok: true, url: `/api?img=${id}` });
      }
      if (req.action === 'load') return json({ ok: true, db });
      if (req.action === 'save') {
        if (db && req.db.rev !== db.rev) return json({ ok: false, conflict: true, db });
        const next = req.db;
        next.rev = (db ? db.rev : 0) + 1;
        next.settings.adminPass = next.settings.adminPass || pass;
        if (await write(next)) return json({ ok: true, rev: next.rev });
        continue;
      }
      return json({ ok: false, error: 'Unknown request' });
    }
    return json({ ok: false, error: 'Server busy, please try again.' });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
};

// Customer ra password, cost price, onno order dekhte pabe na
function publicData_(db) {
  if (!db) return { ok: true, empty: true };
  const settings = Object.assign({}, db.settings);
  delete settings.adminPass;
  const products = db.products.map(p => Object.assign({}, p, {
    variants: p.variants.map(v => { const x = Object.assign({}, v); delete x.cost; return x; })
  }));
  return { ok: true, settings: settings, products: products };
}
function placeOrder_(db, req) {
  if (!db) return { ok: false, error: 'The store is not ready yet.' };
  const same = db.orders.find(o => o.requestId === req.requestId);
  if (same) return { ok: true, order: same, data: publicData_(db) };

  const text = (v, max) => String(v || '').trim().slice(0, max || 200);
  const c = req.customer || {};
  if (!text(c.name) || !text(c.phone) || !text(c.address)) return { ok: false, error: 'Please enter name, phone and address.' };
  if (!req.items || !req.items.length) return { ok: false, error: 'Your bag is empty.' };

  // Price ar stock server theke hishab hoy
  const items = [];
  for (const it of req.items) {
    const p = db.products.find(x => x.id === it.productId);
    const v = p && p.variants.find(x => x.id === it.variantId);
    const qty = Math.floor(Number(it.qty));
    if (!v || !(qty > 0) || v.stock < qty) return { ok: false, error: 'Out of stock: ' + (p ? p.name : 'product'), data: publicData_(db) };
    v.stock -= qty;
    items.push({ productId: p.id, variantId: v.id, name: p.name, image: String(p.image).indexOf('data:') === 0 ? '' : p.image,
      color: v.color, size: v.size, price: v.discountPrice || v.price, cost: v.cost, qty: qty });
  }
  const s = db.settings;
  const subtotal = items.reduce((t, i) => t + i.price * i.qty, 0);
  let delivery = Number(c.zone === 'INSIDE_DHAKA' ? s.insideDhakaCharge : s.outsideDhakaCharge);
  if (Number(s.freeDeliveryOver) && subtotal >= Number(s.freeDeliveryOver)) delivery = 0;

  const now = new Date();
  const order = {
    id: 'ORD-' + new Date(now.getTime() + 6 * 3600000).toISOString().slice(2, 10).replace(/-/g, '') + '-' + crypto.randomUUID().slice(0, 5).toUpperCase(),
    requestId: text(req.requestId), createdAt: now.toISOString(),
    customerName: text(c.name), phone: text(c.phone, 30), whatsapp: text(c.whatsapp || c.phone, 30),
    address: text(c.address, 500), zone: c.zone, paymentMethod: text(c.paymentMethod, 30), txId: text(c.txId, 60),
    note: text(c.note, 500), items: items, subtotal: subtotal, delivery: delivery, total: subtotal + delivery,
    status: 'PENDING', stockDeducted: true
  };
  db.orders.unshift(order);
  db.rev += 1;
  return { ok: true, order: order, data: publicData_(db) };
}
