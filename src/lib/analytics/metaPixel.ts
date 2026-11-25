// Meta (Facebook / Instagram) Pixel for the storefront. Tells Meta which shopping steps a
// visitor took (page view, product view, add to cart, checkout, purchase) so ads can be
// measured by real sales and shown to likely buyers.
//
// Off unless ALL of these hold: VITE_META_PIXEL_ID is set, this is a production build, and
// the browser has not asked not to be tracked (same rule as tracker.ts). Admin and POS
// screens never send events. Prices are ILS.

import { isTrackedPath, trackingAllowed } from './tracker';

export const PIXEL_CURRENCY = 'ILS';
/** A purchase is reported only while its order is this fresh (an old confirmation link is not a new sale). */
export const PURCHASE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PURCHASE_KEY = 'catchy.px.purchase.';

type PixelParams = Record<string, unknown>;
export type PixelSend = (event: string, params?: PixelParams, eventId?: string) => void;

export type PixelLine = { id: string; price: number; quantity: number };
export type PixelOrder = {
  id: string;
  total: number;
  items: { productId: string; price: number; quantity: number }[];
  status?: string;
  source?: string;
  createdAt?: Date | null;
};

export type MetaPixelDeps = {
  send: PixelSend;
  /** Current pathname, so events fired from shared code (the cart) are skipped on admin/POS screens. */
  pathname: () => string;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  now: () => number;
};

/** Meta pixel ids are long digit strings; anything else is treated as "not configured". */
export function parsePixelId(raw: string | undefined | null): string | null {
  const id = (raw ?? '').trim();
  return /^\d{10,20}$/.test(id) ? id : null;
}

const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

function contents(lines: PixelLine[]) {
  const valid = lines.filter((l) => l.id && l.quantity > 0);
  return {
    content_ids: valid.map((l) => l.id),
    contents: valid.map((l) => ({ id: l.id, quantity: l.quantity, item_price: money(l.price) })),
    content_type: 'product',
    num_items: valid.reduce((n, l) => n + l.quantity, 0),
    value: money(valid.reduce((sum, l) => sum + l.price * l.quantity, 0)),
    currency: PIXEL_CURRENCY,
  };
}

export function createMetaPixel(deps: MetaPixelDeps) {
  let lastPath: string | null = null;
  let lastViewed: string | null = null;
  const onStorefront = () => isTrackedPath(deps.pathname());

  return {
    /** Call on every route change; one PageView per real pathname change (filters/queries don't count). */
    pageView(pathname: string) {
      if (!isTrackedPath(pathname) || pathname === lastPath) return false;
      lastPath = pathname;
      lastViewed = null;
      deps.send('PageView');
      return true;
    },

    viewContent(product: { id: string; name?: string; price: number }) {
      if (!onStorefront() || !product.id || lastViewed === product.id) return false;
      lastViewed = product.id;
      deps.send('ViewContent', {
        content_ids: [product.id],
        content_type: 'product',
        content_name: product.name ?? '',
        value: money(product.price),
        currency: PIXEL_CURRENCY,
      });
      return true;
    },

    /** `line.quantity` = how many were actually added (after stock limits). */
    addToCart(line: PixelLine & { name?: string }) {
      if (!onStorefront() || !line.id || line.quantity <= 0) return false;
      deps.send('AddToCart', { ...contents([line]), content_name: line.name ?? '' });
      return true;
    },

    initiateCheckout(lines: PixelLine[]) {
      if (!onStorefront() || !lines.length) return false;
      deps.send('InitiateCheckout', contents(lines));
      return true;
    },

    /**
     * Once per order per browser. eventID = "purchase.<orderId>" so a future server-side
     * (Conversions API) copy of the same sale is merged by Meta, not double counted.
     */
    purchase(order: PixelOrder) {
      if (!onStorefront() || !order.id) return false;
      if (order.source === 'pos' || order.status === 'cancelled') return false;
      if (order.createdAt && deps.now() - order.createdAt.getTime() > PURCHASE_MAX_AGE_MS) return false;
      const key = PURCHASE_KEY + order.id;
      try {
        if (deps.storage.getItem(key)) return false;
        deps.storage.setItem(key, String(deps.now()));
      } catch {
        /* storage blocked: still report the sale once for this page */
      }
      const lines = order.items.map((i) => ({ id: i.productId, price: i.price, quantity: i.quantity }));
      deps.send('Purchase', { ...contents(lines), value: money(order.total) }, `purchase.${order.id}`);
      return true;
    },
  };
}

export type MetaPixel = ReturnType<typeof createMetaPixel>;

// ---- browser glue -------------------------------------------------------------------

type Fbq = ((...args: unknown[]) => void) & {
  callMethod?: (...args: unknown[]) => void;
  queue: unknown[];
  push?: unknown;
  loaded?: boolean;
  version?: string;
  disablePushState?: boolean;
  allowDuplicatePageViews?: boolean;
};
type PixelWindow = Window & { fbq?: Fbq; _fbq?: Fbq };

/** Meta's standard loader, written out (same behaviour as the snippet Events Manager gives you). */
function installFbq(w: PixelWindow, pixelId: string): Fbq {
  if (!w.fbq) {
    const fbq = function (...args: unknown[]) {
      if (fbq.callMethod) fbq.callMethod(...args);
      else fbq.queue.push(args);
    } as Fbq;
    fbq.push = fbq;
    fbq.loaded = true;
    fbq.version = '2.0';
    fbq.queue = [];
    w.fbq = fbq;
    if (!w._fbq) w._fbq = fbq;
    const s = w.document.createElement('script');
    s.async = true;
    s.src = 'https://connect.facebook.net/en_US/fbevents.js';
    w.document.head.appendChild(s);
  }
  // The pixel would otherwise add its own PageView on every history change (catalog filters
  // included); we send exactly one per real page change instead. Without allowDuplicatePageViews
  // the pixel drops every PageView after the first one in this single-page app.
  w.fbq.disablePushState = true;
  w.fbq.allowDuplicatePageViews = true;
  w.fbq('init', pixelId);
  return w.fbq;
}

let instance: MetaPixel | null | undefined;

/** The page's pixel, or null when it is off. Safe to call anywhere; never throws. */
export function metaPixel(): MetaPixel | null {
  if (instance !== undefined) return instance;
  instance = null;
  try {
    const pixelId = parsePixelId(import.meta.env.VITE_META_PIXEL_ID);
    if (!pixelId || !import.meta.env.PROD || typeof window === 'undefined' || !trackingAllowed()) return instance;
    const fbq = installFbq(window as PixelWindow, pixelId);
    instance = createMetaPixel({
      send: (event, params, eventId) => {
        try {
          fbq('track', event, params ?? {}, eventId ? { eventID: eventId } : undefined);
        } catch {
          /* tracking must never break the page */
        }
      },
      pathname: () => window.location.pathname,
      storage: {
        getItem: (k) => {
          try { return window.localStorage.getItem(k); } catch { return null; }
        },
        setItem: (k, v) => {
          try { window.localStorage.setItem(k, v); } catch { /* storage blocked */ }
        },
      },
      now: () => Date.now(),
    });
  } catch {
    instance = null;
  }
  return instance;
}
