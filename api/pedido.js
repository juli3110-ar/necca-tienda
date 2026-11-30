import { randomBytes } from 'node:crypto';
import { json, blobReady, loadState, transferPrice, PAGOS, PROVINCIAS, cp4, shipQuote, sizeLeft, updateStock } from './_lib.js';
import { saveOrder, findOrder } from './_orders.js';
import { readToken } from './_users.js';
import { sendMail, orderMailForCustomer, orderMailForOwner } from './_mail.js';

const SIZES = ['XS', 'S', 'M', 'L', 'XL', '34', '36', '38', '40', '42', '44', '46'];
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

// Anyone: check how an order is going (shown after paying).
export async function GET(request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!blobReady()) return json({ error: 'missing_blob' }, 500);
  const o = await findOrder(id);
  if (!o) return json({ error: 'not_found', message: 'No encontramos ese pedido.' }, 404);
  return json({ id: o.id, estado: o.estado, total: o.total, pago: o.pago });
}

// Anyone: create an order from the bag. Prices are always recalculated here.
export async function POST(request) {
  if (!blobReady()) return json({ error: 'missing_blob', message: 'La tienda todavía no puede recibir pedidos.' }, 500);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_json', message: 'El pedido llegó incompleto. Probá de nuevo.' }, 400); }

  const pago = Object.keys(PAGOS).includes(body.pago) ? body.pago : null;
  const entrega = body.entrega === 'envio' ? 'envio' : body.entrega === 'retiro' ? 'retiro' : null;
  const nombre = str(body.nombre, 80);
  const direccion = str(body.direccion, 120);
  const detalle = str(body.detalle, 80);
  const provincia = PROVINCIAS.includes(body.provincia) ? body.provincia : '';
  const ciudad = str(body.ciudad, 60);
  const cp = cp4(body.cp);
  if (!pago || !entrega) return json({ error: 'missing', message: 'Elegí cómo lo recibís y cómo pagás.' }, 400);
  if (nombre.length < 2) return json({ error: 'missing', message: 'Escribí tu nombre.' }, 400);
  if (entrega === 'envio' && (direccion.length < 4 || ciudad.length < 2 || !provincia || !cp)) return json({ error: 'missing', message: 'Completá provincia, código postal, ciudad y dirección.' }, 400);
  if (entrega === 'retiro' && body.retiroOk !== true) return json({ error: 'missing', message: 'Confirmá que vas a retirar tu pedido en Rosario, o elegí Envío.' }, 400);
  if (pago === 'efectivo' && entrega !== 'retiro') return json({ error: 'bad_pay', message: 'El efectivo es solo para retiro.' }, 400);

  let state;
  try { state = await loadState(); } catch { return json({ error: 'read_failed', message: 'No se pudo leer el catálogo. Probá de nuevo.' }, 502); }

  const items = [];
  for (const l of (Array.isArray(body.items) ? body.items : []).slice(0, 30)) {
    const p = state.products.find(x => x.id === l.id);
    const qty = Math.max(1, Math.min(10, Math.round(Number(l.qty) || 0)));
    if (!p) continue;
    if (l.size === 'ENC') {
      if (p.noEnc) return json({ error: 'no_enc', message: p.name + ' no se puede encargar por ahora. Sacalo de tu bolsa para seguir.' }, 409);
      const med = {};
      const baseId = str(l.med && l.med.baseId, 40);
      const base = baseId ? (state.bases || []).find(b => b.id === baseId) : null;
      if (baseId && !base) return json({ error: 'no_base', message: 'La base que elegiste para ' + p.name + ' ya no está disponible. Sacala de tu bolsa y elegí otra.' }, 409);
      if (base) {
        const T = { bajo: 'tiro bajo', medio: 'tiro medio', alto: 'tiro alto' };
        med.talle = base.talle;
        med.base = [base.code ? 'Base ' + base.code : 'Base', base.color, T[base.tiro], base.corte].filter(Boolean).join(' · ');
        const m = ['cintura', 'cadera', 'tiro', 'largo'].filter(k => base.jm && base.jm[k]).map(k => k + ' ' + base.jm[k]).join(', ');
        if (m) med.base += ' (' + m + ' cm)';
        med.base = med.base.slice(0, 160);
      }
      for (const k of ['cintura', 'cadera', 'entrepierna', 'altura', 'busto', 'talle']) { const v = str(l.med && l.med[k], 12); if (v && !(base && k === 'talle')) med[k] = v; }
      const nota = str(l.med && l.med.nota, 140); if (nota) med.nota = nota;
      if (!base && Object.keys(med).filter(k => k !== 'talle' && k !== 'nota').length < 2) return json({ error: 'missing', message: 'Para el encargo de ' + p.name + ' faltan tus medidas.' }, 400);
      const names0 = (Array.isArray(p.colors) && p.colors.length ? p.colors.map(c => c.n) : [p.color]).filter(Boolean);
      items.push({ id: p.id, nombre: p.name, color: names0.includes(l.color) ? l.color : (names0[0] || ''), talle: 'Por encargo', encargo: true, medidas: med, cantidad: 1, precio: p.price });
      continue;
    }
    if (!SIZES.includes(l.size)) continue;
    const names = (Array.isArray(p.colors) && p.colors.length ? p.colors.map(c => c.n) : [p.color]).filter(Boolean);
    const col = names.includes(l.color) ? l.color : (names[0] || '');
    items.push({ id: p.id, nombre: p.name, color: col, talle: l.size, cantidad: qty, precio: p.price });
  }
  if (!items.length) return json({ error: 'empty', message: 'Tu bolsa está vacía o esas prendas ya no están.' }, 400);
  for (const i of items) {
    if (i.encargo) continue;
    const p = state.products.find(x => x.id === i.id);
    const want = items.filter(x => x.id === i.id && x.talle === i.talle).reduce((a, x) => a + x.cantidad, 0);
    const left = sizeLeft(p, i.talle);
    if (want > left) return json({ error: 'no_stock', message: left > 0 ? `De ${i.nombre} talle ${i.talle} queda${left === 1 ? '' : 'n'} ${left}. Cambiá la cantidad en tu bolsa.` : `${i.nombre} en talle ${i.talle} se agotó. Sacalo de tu bolsa para seguir.` }, 409);
  }

  const subtotal = items.reduce((s, i) => s + i.precio * i.cantidad, 0);
  const descuento = pago === 'transferencia' ? subtotal - transferPrice(subtotal) : 0;
  const sucOk = Boolean(state.ship && state.ship.sucPago === false) || Boolean(state.ship && state.ship.suc && Object.values(state.ship.suc).some(v => Number(v) > 0));
  const q = entrega === 'envio' ? shipQuote(state, provincia, cp, body.modo === 'sucursal' && sucOk ? 'sucursal' : 'domicilio') : null;
  const modo = q ? (q.suc ? 'sucursal' : 'domicilio') : '';
  const envio = q ? q.price : 0;
  const envioGratis = Boolean(q && q.free);
  if (pago === 'online' && entrega === 'envio' && !envio && !envioGratis) return json({ error: 'no_ship', message: 'Para tu zona el envío se coordina aparte. Escribinos por WhatsApp.' }, 400);
  const total = subtotal - descuento + envio;

  const id = Date.now().toString(36).toUpperCase().slice(-5) + randomBytes(2).toString('hex').toUpperCase();
  const order = {
    id, key: randomBytes(12).toString('hex'),
    fecha: new Date().toISOString(),
    estado: pago === 'online' ? 'pendiente' : 'a_confirmar',
    cuenta: (() => { try { return readToken(request) || ''; } catch { return ''; } })(),
    nombre, entrega, direccion, detalle, ciudad: entrega === 'envio' ? ciudad : '', provincia: entrega === 'envio' ? provincia : '', cp: entrega === 'envio' ? cp : '', modo, pago,
    items, subtotal, descuento, envio, envioGratis, total
  };

  if (pago !== 'online') {
    try { await updateStock(items, -1); order.stock = true; } catch (e) { console.error('stock', e && e.message); }
    await saveOrder(order);
    const owner = (process.env.OWNER_EMAIL || process.env.OWNER_EMAI) || state.contact.email;
    const mails = [];
    if (owner) mails.push(sendMail({ to: owner, ...orderMailForOwner(order, false) }));
    if (order.cuenta) mails.push(sendMail({ to: order.cuenta, ...orderMailForCustomer(order, false) }));
    await Promise.all(mails);
    return json({ ok: true, id, total, pago });
  }

  const token = process.env.MP_ACCESS_TOKEN;
  if (!token) return json({ error: 'no_mp', message: 'El pago online todavía no está activado. Escribinos por WhatsApp y lo coordinamos.' }, 500);

  const origin = new URL(request.url).origin;
  const mpItems = items.map(i => ({
    id: i.id,
    title: `${i.nombre}${i.color ? ' · ' + i.color : ''} · Talle ${i.talle}`.slice(0, 250),
    quantity: i.cantidad,
    unit_price: i.precio,
    currency_id: 'ARS'
  }));
  if (envio > 0) mpItems.push({ id: 'envio', title: `${modo === 'sucursal' ? 'Envío a sucursal del Correo' : 'Envío'} a ${ciudad}, ${provincia}`.slice(0, 250), quantity: 1, unit_price: envio, currency_id: 'ARS' });

  const pref = {
    items: mpItems,
    payer: { name: nombre },
    external_reference: id,
    statement_descriptor: 'KAVANTIA',
    back_urls: {
      success: `${origin}/?pago=ok&pedido=${id}`,
      pending: `${origin}/?pago=pendiente&pedido=${id}`,
      failure: `${origin}/?pago=error&pedido=${id}`
    },
    auto_return: 'approved',
    notification_url: `${origin}/api/mp-webhook`,
    metadata: { pedido: id, entrega, direccion, detalle, ciudad, provincia, cp }
  };

  let mp;
  try {
    const res = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-idempotency-key': order.key },
      body: JSON.stringify(pref)
    });
    mp = await res.json();
    if (!res.ok || !mp.init_point) {
      console.error('mp preference', res.status, JSON.stringify(mp).slice(0, 300));
      return json({ error: 'mp_failed', message: 'Mercado Pago no respondió bien. Probá de nuevo en un momento.' }, 502);
    }
  } catch (err) {
    console.error('mp preference fetch', err && err.message);
    return json({ error: 'mp_failed', message: 'No pudimos conectar con Mercado Pago. Probá de nuevo.' }, 502);
  }
  order.mp_preferencia = mp.id;
  await saveOrder(order);
  return json({ ok: true, id, total, pago, pagar: mp.init_point });
}
