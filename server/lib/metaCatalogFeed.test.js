import { describe, it, expect } from 'vitest';
import { buildMetaCatalogCsv, feedToCsv, FEED_COLUMNS, productImageForFeed, productToFeedRow } from './metaCatalogFeed.js';

const BASE = 'https://shop.example';
const img = (n) => `https://res.cloudinary.com/demo/image/upload/p${n}.jpg`;

describe('productToFeedRow', () => {
  it('maps a regular in-stock product', () => {
    const row = productToFeedRow('p1', {
      name: 'فستان سهرة', description: 'Long dress', price: 170, stock: 3,
      images: [img(1), img(2), 'not-a-url'], category: 'dresses',
    }, BASE);
    expect(row).toEqual({
      id: 'p1',
      title: 'فستان سهرة',
      description: 'Long dress',
      availability: 'in stock',
      condition: 'new',
      price: '170.00 ILS',
      sale_price: '',
      link: 'https://shop.example/product/p1',
      image_link: img(1),
      additional_image_link: img(2),
      brand: 'Catchy',
      product_type: 'dresses',
    });
  });

  it('uses compare-at as the regular price and the current price as sale_price when on sale', () => {
    const row = productToFeedRow('p2', { name: 'Shoes', price: 120, compareAtPrice: 150, onSale: true, stock: 1, images: [img(1)] }, BASE);
    expect(row).toMatchObject({ price: '150.00 ILS', sale_price: '120.00 ILS' });
    // compare-at without the sale flag is not a sale
    expect(productToFeedRow('p3', { name: 'X', price: 120, compareAtPrice: 150, stock: 1, images: [img(1)] }, BASE)).toMatchObject({ price: '120.00 ILS', sale_price: '' });
  });

  it('marks sold-out products (including all sizes / colours at 0) as out of stock', () => {
    expect(productToFeedRow('p4', { name: 'X', price: 50, stock: 0, images: [img(1)] }, BASE).availability).toBe('out of stock');
    expect(productToFeedRow('p5', { name: 'X', price: 50, sizeStock: { S: 0, M: 2 }, images: [img(1)] }, BASE).availability).toBe('in stock');
  });

  it('leaves out hidden products and ones without a price or image', () => {
    expect(productToFeedRow('h', { name: 'X', price: 50, stock: 1, images: [img(1)], visible: false }, BASE)).toBeNull();
    expect(productToFeedRow('n', { name: 'X', price: 0, stock: 1, images: [img(1)] }, BASE)).toBeNull();
    expect(productToFeedRow('i', { name: 'X', price: 50, stock: 1, images: [] }, BASE)).toBeNull();
  });

  it('falls back to the Arabic name and to the title for a missing description', () => {
    const row = productToFeedRow('p6', { nameAr: 'حذاء', price: 80, stock: 1, image: img(1) }, BASE);
    expect(row).toMatchObject({ title: 'حذاء', description: 'حذاء', image_link: img(1) });
  });
});

describe('feedToCsv', () => {
  it('writes a header and quotes commas, quotes and newlines', () => {
    const csv = feedToCsv([{ id: 'p1', title: 'Dress, "red"', description: 'line1\nline2', price: '1.00 ILS' }]);
    const [header, line] = csv.replace('﻿', '').trim().split('\n');
    expect(header).toBe(FEED_COLUMNS.join(','));
    expect(line.startsWith('p1,"Dress, ""red""",line1 line2,')).toBe(true);
  });
});

describe('buildMetaCatalogCsv', () => {
  it('reads products from Firestore and keeps only advertisable ones', async () => {
    const docs = [
      { id: 'a', data: () => ({ name: 'A', price: 10, stock: 1, images: [img(1)] }) },
      { id: 'b', data: () => ({ name: 'B', price: 10, stock: 1, images: [img(1)], visible: false }) },
    ];
    const db = { collection: () => ({ limit: () => ({ get: async () => ({ docs }) }) }) };
    const { csv, count } = await buildMetaCatalogCsv(db, BASE);
    expect(count).toBe(1);
    expect(csv).toContain('a,A,A,in stock,new,10.00 ILS,,https://shop.example/product/a');
    expect(csv).not.toContain('https://shop.example/product/b');
  });
});

describe('embedded (base64) product photos', () => {
  const dataUrl = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64');

  it('lists them in the feed through the store\'s own image address', () => {
    const row = productToFeedRow('old1', { name: 'X', price: 50, stock: 1, images: [dataUrl, img(2)] }, BASE);
    expect(row.image_link).toBe('https://shop.example/feeds/product-image/old1/0');
    expect(row.additional_image_link).toBe(img(2));
  });

  it('serves the decoded image, redirects web links, and refuses hidden products / bad indexes', () => {
    const data = { images: [dataUrl, img(2)] };
    expect(productImageForFeed(data, 0)).toEqual({ contentType: 'image/jpeg', body: Buffer.from('fake-jpeg') });
    expect(productImageForFeed(data, 1)).toEqual({ redirect: img(2) });
    expect(productImageForFeed(data, 2)).toBeNull();
    expect(productImageForFeed(data, -1)).toBeNull();
    expect(productImageForFeed(data, NaN)).toBeNull();
    expect(productImageForFeed({ ...data, visible: false }, 0)).toBeNull();
    expect(productImageForFeed({ images: ['javascript:alert(1)'] }, 0)).toBeNull();
  });
});
