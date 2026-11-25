import { describe, expect, it } from 'vitest';
import { createMetaPixel, parsePixelId, PURCHASE_MAX_AGE_MS, type PixelOrder } from './metaPixel';

type Sent = { event: string; params?: Record<string, unknown>; eventId?: string };

function setup(path = '/') {
  const sent: Sent[] = [];
  const store = new Map<string, string>();
  let pathname = path;
  const now = Date.parse('2026-11-26T12:00:00Z');
  const px = createMetaPixel({
    send: (event, params, eventId) => sent.push({ event, params, eventId }),
    pathname: () => pathname,
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    now: () => now,
  });
  return { px, sent, store, now, go: (p: string) => { pathname = p; } };
}

const order = (over: Partial<PixelOrder> = {}): PixelOrder => ({
  id: 'ord1',
  total: 135,
  items: [
    { productId: 'p1', price: 50, quantity: 2 },
    { productId: 'p2', price: 20, quantity: 1 },
  ],
  status: 'pending',
  source: 'web',
  createdAt: new Date(Date.parse('2026-11-26T11:59:00Z')),
  ...over,
});

describe('parsePixelId', () => {
  it('accepts digit ids and rejects anything else', () => {
    expect(parsePixelId(' 1234567890123456 ')).toBe('1234567890123456');
    expect(parsePixelId('')).toBeNull();
    expect(parsePixelId(undefined)).toBeNull();
    expect(parsePixelId('abc123')).toBeNull();
    expect(parsePixelId('123')).toBeNull();
  });
});

describe('meta pixel events', () => {
  it('sends one PageView per storefront pathname change, none for admin/POS', () => {
    const { px, sent } = setup();
    expect(px.pageView('/catalog')).toBe(true);
    expect(px.pageView('/catalog')).toBe(false); // same path (e.g. filter change)
    expect(px.pageView('/admin/orders')).toBe(false);
    expect(px.pageView('/pos')).toBe(false);
    expect(px.pageView('/product/p1')).toBe(true);
    expect(sent.map((s) => s.event)).toEqual(['PageView', 'PageView']);
  });

  it('sends ViewContent once per product view with ILS price', () => {
    const { px, sent } = setup('/product/p1');
    px.viewContent({ id: 'p1', name: 'Dress', price: 89.9 });
    px.viewContent({ id: 'p1', name: 'Dress', price: 89.9 });
    expect(sent).toEqual([
      {
        event: 'ViewContent',
        params: { content_ids: ['p1'], content_type: 'product', content_name: 'Dress', value: 89.9, currency: 'ILS' },
        eventId: undefined,
      },
    ]);
  });

  it('values AddToCart by the quantity actually added, and skips it on POS screens', () => {
    const { px, sent, go } = setup('/product/p1');
    px.addToCart({ id: 'p1', name: 'Dress', price: 50, quantity: 2 });
    expect(sent[0].event).toBe('AddToCart');
    expect(sent[0].params).toMatchObject({ content_ids: ['p1'], value: 100, currency: 'ILS', contents: [{ id: 'p1', quantity: 2, item_price: 50 }] });
    expect(px.addToCart({ id: 'p1', price: 50, quantity: 0 })).toBe(false);
    go('/pos');
    expect(px.addToCart({ id: 'p1', price: 50, quantity: 1 })).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('sums the cart for InitiateCheckout', () => {
    const { px, sent } = setup('/catalog');
    px.initiateCheckout([
      { id: 'p1', price: 50, quantity: 2 },
      { id: 'p2', price: 20, quantity: 1 },
    ]);
    expect(sent[0]).toMatchObject({ event: 'InitiateCheckout', params: { value: 120, num_items: 3, content_ids: ['p1', 'p2'], currency: 'ILS' } });
    expect(px.initiateCheckout([])).toBe(false);
  });

  it('reports a Purchase once per order with the order total and a stable event id', () => {
    const { px, sent } = setup('/orders/confirmation/ord1');
    expect(px.purchase(order())).toBe(true);
    expect(px.purchase(order())).toBe(false); // refresh / revisit
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      event: 'Purchase',
      eventId: 'purchase.ord1',
      params: { value: 135, currency: 'ILS', num_items: 3, content_ids: ['p1', 'p2'] },
    });
  });

  it('skips POS sales, cancelled orders and old orders', () => {
    const { px, sent, now } = setup('/orders/confirmation/x');
    expect(px.purchase(order({ id: 'a', source: 'pos' }))).toBe(false);
    expect(px.purchase(order({ id: 'b', status: 'cancelled' }))).toBe(false);
    expect(px.purchase(order({ id: 'c', createdAt: new Date(now - PURCHASE_MAX_AGE_MS - 1) }))).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
