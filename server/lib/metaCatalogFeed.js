// Meta (Facebook / Instagram) product catalog feed. Meta's Commerce Manager reads this CSV on a
// schedule (hourly or daily), so new products, price changes and sold-out items reach the
// catalog without anyone editing it in Meta.
//
// Rules (same as the online store, see src/lib/productAvailability.ts):
//   - products hidden from the online store (visible === false) are left out;
//   - sold-out products stay in the feed as "out of stock" (Meta stops advertising them);
//   - ids are the Firestore product ids — the same ids the Meta Pixel sends (content_ids),
//     so pixel events match catalog items.
// Only public storefront data is included (what any visitor can already see). Prices are ILS.

import { resolveProductInventory } from './posSaleCorrection.js';

export const FEED_CURRENCY = 'ILS';
export const FEED_BRAND = 'Catchy';
const MAX_PRODUCTS = 5000;
const MAX_TITLE = 150;
const MAX_DESCRIPTION = 5000;

export const FEED_COLUMNS = [
  'id',
  'title',
  'description',
  'availability',
  'condition',
  'price',
  'sale_price',
  'link',
  'image_link',
  'additional_image_link',
  'brand',
  'product_type',
];

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const money = (n) => `${(Math.round((Number(n) || 0) * 100) / 100).toFixed(2)} ${FEED_CURRENCY}`;
const isHttpUrl = (u) => typeof u === 'string' && /^https?:\/\//i.test(u.trim());
const DATA_IMAGE_RE = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,/i;

const imageList = (data) => (Array.isArray(data.images) ? data.images : [data.image]);

/** Path that serves an image stored inside the product record (older products keep base64 data URLs). */
export const productImagePath = (id, index) => `/feeds/product-image/${encodeURIComponent(id)}/${index}`;

/** Public image URLs Meta can fetch: web links as they are, embedded images through productImagePath. */
function images(id, data, baseUrl) {
  const out = [];
  imageList(data).forEach((u, i) => {
    if (typeof u !== 'string') return;
    const s = u.trim();
    if (isHttpUrl(s)) out.push(s);
    else if (DATA_IMAGE_RE.test(s)) out.push(baseUrl + productImagePath(id, i));
  });
  return [...new Set(out)];
}

/**
 * The image at `index` of a product that is shown online: { redirect } for a web link,
 * { contentType, body } for an embedded one, null otherwise (hidden product, bad index).
 */
export function productImageForFeed(data, index) {
  if (!data || data.visible === false || !Number.isInteger(index) || index < 0) return null;
  const raw = imageList(data)[index];
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (isHttpUrl(s)) return { redirect: s };
  const m = DATA_IMAGE_RE.exec(s);
  if (!m) return null;
  const contentType = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  return { contentType, body: Buffer.from(s.slice(m[0].length), 'base64') };
}

/** One feed row for a product, or null when it must not be advertised (hidden, no price, no image). */
export function productToFeedRow(id, data, baseUrl) {
  if (!id || !data || data.visible === false) return null;
  const price = Number(data.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const imgs = images(id, data, baseUrl);
  if (!imgs.length) return null;

  const title = (str(data.name) || str(data.nameAr) || 'Catchy product').slice(0, MAX_TITLE);
  const compareAt = Number(data.compareAtPrice);
  const onSale = (data.onSale === true || data.sale === true) && Number.isFinite(compareAt) && compareAt > price;
  const inv = resolveProductInventory(data);
  const categories = [str(data.category), ...(Array.isArray(data.collections) ? data.collections.map(str) : [])].filter(Boolean);

  return {
    id,
    title,
    description: (str(data.description) || title).slice(0, MAX_DESCRIPTION),
    availability: inv.stock > 0 ? 'in stock' : 'out of stock',
    condition: 'new',
    // Meta: `price` is the regular price; `sale_price` the discounted one when on sale.
    price: money(onSale ? compareAt : price),
    sale_price: onSale ? money(price) : '',
    link: `${baseUrl}/product/${encodeURIComponent(id)}`,
    image_link: imgs[0],
    additional_image_link: imgs.slice(1, 11).join(','),
    brand: FEED_BRAND,
    product_type: categories[0] ?? '',
  };
}

function csvCell(value) {
  const s = String(value ?? '').replace(/\r?\n|\r/g, ' ');
  return /[",]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function feedToCsv(rows) {
  const lines = [FEED_COLUMNS.join(',')];
  for (const row of rows) lines.push(FEED_COLUMNS.map((c) => csvCell(row[c])).join(','));
  // UTF-8 BOM so Arabic titles open correctly in spreadsheet apps too; Meta accepts it.
  return '﻿' + lines.join('\n') + '\n';
}

/** Builds the whole feed from Firestore products. */
export async function buildMetaCatalogCsv(db, baseUrl) {
  const snap = await db.collection('products').limit(MAX_PRODUCTS).get();
  const rows = snap.docs.map((d) => productToFeedRow(d.id, d.data() ?? {}, baseUrl)).filter(Boolean);
  return { csv: feedToCsv(rows), count: rows.length };
}
