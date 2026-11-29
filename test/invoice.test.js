const assert = require('node:assert/strict');
const { test } = require('node:test');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');

function recordOrder(items, coupon = '') {
  const db = { nextOrderId: 1, orders: [] };
  const totals = pricing.computeTotals(items, coupon);
  const order = orders.add(db, { ...totals, items, coupon, date: '2021-11-01' });
  return { order, totals };
}

test('invoice agrees with the billed total for an undiscounted default-rate item', () => {
  const { order } = recordOrder([{ name: 'Tea', price: 50, qty: 2 }]);
  assert.equal(order.total, 118);
  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 100,
    discount: 0,
    tax: 18,
    cgst: 9,
    sgst: 9,
    total: 118,
    rows: [{ name: 'Tea', sku: '-', hsn: '-', qty: 2, price: 50, gstPercent: 18, line: 100, lineTax: 18 }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('printed invoice matches the recorded discounted total and mixed-slab GST', () => {
  const { order } = recordOrder([
    { name: 'Rice', hsn: '1006', price: 150, qty: 2 },
    { name: 'Ghee', hsn: '0405', price: 200, qty: 1 }
  ], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.total, order.total);
  assert.equal(figures.tax, order.tax);
  const html = invoice.render(order);
  assert.match(html, /5%<\/td><td class="r">₹13\.50<\/td>/);
  assert.match(html, /12%<\/td><td class="r">₹21\.60<\/td>/);
  assert.match(html, /Total GST\)<\/td><td class="r">₹35\.10<\/td>/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹485\.10<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('checkout and invoice agree on discounted line amounts and the GST split', () => {
  // Checkout snapshots copy HSN and omit gstRate.
  const { order, totals } = recordOrder([
    { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 150, qty: 2 },
    { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 200, qty: 1 }
  ], 'SAVE10');
  assert.deepEqual(totals.lines, [
    { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 300, discount: 30, taxable: 270, tax: 13.5, net: 283.5 },
    { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 200, discount: 20, taxable: 180, tax: 21.6, net: 201.6 }
  ]);
  assert.deepEqual(
    [order.subtotal, order.discount, order.tax, totals.cgst, totals.sgst, order.total],
    [500, 50, 35.1, 17.55, 17.55, 485.1]
  );
  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 500,
    discount: 50,
    tax: 35.1,
    cgst: 17.55,
    sgst: 17.55,
    total: 485.1,
    rows: [
      { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 150, gstPercent: 5, line: 300, lineTax: 13.5 },
      { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 200, gstPercent: 12, line: 200, lineTax: 21.6 }
    ]
  });
});

test('invoice honors the checkout percentage coupon cap', () => {
  const { order } = recordOrder([{ name: 'Tea', price: 2000, qty: 1 }], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([order.discount, order.tax, order.total], [150, 333, 2183]);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [150, 333, 2183]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice preserves the charge on an order with an ineligible stored flat coupon', () => {
  const items = [{ name: 'Tea', price: 100, qty: 1 }];
  const { order } = recordOrder(items);
  const figures = invoice.computeInvoiceFigures({ ...order, coupon: 'FLAT50' });
  assert.equal(pricing.computeTotals(items, 'FLAT50').discount, 0);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [0, 18, 118]);
});

test('invoice handles percentage, decimal, and zero GST rates like checkout', () => {
  const { order, totals } = recordOrder([
    { name: 'Percentage rate', price: 100, qty: 1, gstRate: 5 },
    { name: 'Decimal rate', price: 100, qty: 1, gstRate: 0.12 },
    { name: 'Zero rate', price: 100, qty: 1, gstRate: 0 }
  ]);
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(totals.lines.map(line => [line.gstPercent, line.tax]), [[5, 5], [12, 12], [0, 0]]);
  assert.deepEqual(figures.rows.map(row => [row.gstPercent, row.lineTax]), [[5, 5], [12, 12], [0, 0]]);
  assert.deepEqual([order.tax, order.total, figures.tax, figures.total], [17, 317, 17, 317]);
});

test('invoice GST sums the same rounded line amounts as checkout', () => {
  const { order, totals } = recordOrder([
    { name: 'Sample A', price: 0.03, qty: 1 },
    { name: 'Sample B', price: 0.03, qty: 1 }
  ]);
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([order.tax, totals.cgst, totals.sgst, order.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [0.02, 0.01, 0.01, 0.08]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice prefers recorded amounts, including zero, for the summary', () => {
  const order = {
    items: [{ name: 'Rice', hsn: '1006', price: 100, qty: 1 }],
    subtotal: '90.00',
    discount: '90.00',
    tax: 0,
    total: 0
  };
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(
    [figures.subtotal, figures.discount, figures.tax, figures.cgst, figures.sgst, figures.total],
    [90, 90, 0, 0, 0, 0]
  );
  assert.match(invoice.render(order), /Recalculated line GST \(₹5\.00\) differs from recorded GST \(₹0\.00\)/);
});

test('invoice uses checkout figures when the order has no recorded summary', () => {
  const figures = invoice.computeInvoiceFigures({
    items: [{ name: 'Rice', hsn: '1006', price: 100, qty: 1 }],
    coupon: 'WELCOME'
  });
  assert.deepEqual(
    [figures.subtotal, figures.discount, figures.tax, figures.cgst, figures.sgst, figures.total],
    [100, 5, 4.75, 2.38, 2.37, 99.75]
  );
});
