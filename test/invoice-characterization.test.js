'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const pricing = require('../lib/pricing');
const tax = require('../lib/tax');
const coupons = require('../lib/coupons');
const orders = require('../lib/orders');
const ledger = require('../lib/ledger');
const invoice = require('../lib/invoice');
const reports = require('../lib/reports');

// Characterization and invoice regression coverage; unchanged defects stay labelled.
// All fixtures are synthetic; no store, server, or database file is loaded.
function item(id, name, hsn, price, qty = 1) {
  return { id, name, sku: `TEST-${id}`, hsn, price, qty };
}

function mixedCart() {
  return [item(1, 'Rice', '1006', 150, 2),
    item(2, 'Ghee', '0405', 200), item(3, 'Tea', '0902', 100)];
}

function memoryDb() {
  return {
    nextOrderId: 1001, orders: [], products: [], customers: [],
    settlements: [], auditLog: []
  };
}

// Exercise the real pricing and order modules with the same stored fields
// as the order route. This is a module-level test, not an HTTP route test.
function recordOrder(db, items, coupon = '', extra = {}) {
  const code = coupons.normalizeCode(coupon);
  const billed = pricing.computeTotals(items, code);
  assert.equal(coupons.validate(code, billed.subtotal).valid, true);
  const order = orders.add(db, {
    date: '17/11/2021', customer: 'Test customer', items, coupon: code,
    subtotal: billed.subtotal, discount: billed.discount,
    tax: billed.tax, total: billed.total, ...extra
  });
  return { billed, order };
}

function figures({ subtotal, discount, tax, cgst, sgst, total }) {
  return { subtotal, discount, tax, cgst, sgst, total };
}

function checkFigures(actual, subtotal, discount, gst, cgst, sgst, total) {
  assert.deepEqual(figures(actual), { subtotal, discount, tax: gst, cgst, sgst, total });
}

function checkInvoiceTotal(html, amount) {
  assert.ok(html.includes(`<tr class="grand"><td>Invoice Total</td><td class="r">₹${amount}</td></tr>`));
}

test('18% GST without a coupon: billing and invoice agree', () => {
  const { billed, order } = recordOrder(memoryDb(), [item(1, 'Tea', '0902', 100, 2)]);
  checkFigures(billed, 200, 0, 36, 18, 18, 236);
  const inv = invoice.computeInvoiceFigures(order);
  checkFigures(inv, 200, 0, 36, 18, 18, 236);
  assert.deepEqual(inv.rows, [{ name: 'Tea', sku: 'TEST-1', hsn: '0902', qty: 2,
    price: 100, gstPercent: 18, line: 200, lineTax: 36 }]);
  const html = invoice.render(order);
  checkInvoiceTotal(html, '236.00');
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
});

test('billing resolves 5%, 12%, 18% HSN slabs and falls back to 18%', () => {
  const billed = pricing.computeTotals([...mixedCart(), item(4, 'Other', '9999', 100)], '');
  assert.deepEqual(billed.lines.map(x => [x.gstPercent, x.tax]), [[5, 15], [12, 24], [18, 18], [18, 18]]);
  checkFigures(billed, 700, 0, 75, 37.5, 37.5, 775);
});

test('billing apportions SAVE10 before calculating line GST and stores original amounts', () => {
  const db = memoryDb();
  const { billed, order } = recordOrder(db, mixedCart(), ' save10 ');
  checkFigures(billed, 600, 60, 51.3, 25.65, 25.65, 591.3);
  assert.equal(billed.taxable, 540);
  assert.deepEqual(billed.lines.map(x => [x.gross, x.discount, x.taxable, x.gstPercent, x.tax, x.net]), [
    [300, 30, 270, 5, 13.5, 283.5], [200, 20, 180, 12, 21.6, 201.6], [100, 10, 90, 18, 16.2, 106.2]
  ]);
  assert.equal(order.coupon, 'SAVE10');
  assert.equal(order.subtotal, 600);
  assert.equal(order.discount, 60);
  assert.equal(order.tax, 51.3);
  assert.equal(order.total, 591.3);
  assert.equal(orders.get(db, 1001), order);
  assert.equal(Object.hasOwn(order, 'lines'), false);
});

test('invoice resolves HSN slabs on stored lines without gstRate', () => {
  const { billed, order } = recordOrder(memoryDb(), mixedCart());
  checkFigures(billed, 600, 0, 57, 28.5, 28.5, 657);
  const inv = invoice.computeInvoiceFigures(order);
  checkFigures(inv, 600, 0, 57, 28.5, 28.5, 657);
  assert.deepEqual(inv.rows.map(x => [x.hsn, x.gstPercent, x.lineTax]), [
    ['1006', 5, 15], ['0405', 12, 24], ['0902', 18, 18]
  ]);
});

test('mixed HSN and SAVE10 produce matching billed and invoice figures', () => {
  const { billed, order } = recordOrder(memoryDb(), mixedCart(), 'SAVE10');
  checkFigures(billed, 600, 60, 51.3, 25.65, 25.65, 591.3);
  const inv = invoice.computeInvoiceFigures(order);
  checkFigures(inv, 600, 60, 51.3, 25.65, 25.65, 591.3);
  const before = structuredClone(order);
  const html = invoice.render(order);
  checkInvoiceTotal(html, '591.30');
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹51\.30/);
  assert.match(html, /Coupon Discount \(SAVE10\).*?-₹60\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
  assert.deepEqual(order, before);
});

test('percent coupon matches discount and GST even when old total already matched', () => {
  const db = memoryDb();
  const { billed, order } = recordOrder(db, [item(1, 'Tea', '0902', 600)], 'SAVE10');
  checkFigures(billed, 600, 60, 97.2, 48.6, 48.6, 637.2);
  checkFigures(invoice.computeInvoiceFigures(order), 600, 60, 97.2, 48.6, 48.6, 637.2);
  const html = invoice.render(order);
  checkInvoiceTotal(html, '637.20');
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{ orderId: 1001, date: '17/11/2021', customer: 'Test customer', coupon: 'SAVE10',
      ledgerSubtotal: 600, ledgerDiscount: 60, ledgerTax: 97.2, ledgerTotal: 637.2,
      invoiceDiscount: 60, invoiceTax: 97.2, invoiceTotal: 637.2, delta: 0, matched: true }]
  });
});

test('invoice respects SAVE10 maximum discount', () => {
  const { billed, order } = recordOrder(memoryDb(), [item(1, 'Tea', '0902', 2000)], 'SAVE10');
  checkFigures(billed, 2000, 150, 333, 166.5, 166.5, 2183);
  checkFigures(invoice.computeInvoiceFigures(order), 2000, 150, 333, 166.5, 166.5, 2183);
  const html = invoice.render(order);
  checkInvoiceTotal(html, '2183.00');
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
});

test('invoice applies flat coupon before GST', () => {
  const { billed, order } = recordOrder(memoryDb(), [item(1, 'Tea', '0902', 500)], 'FLAT50');
  checkFigures(billed, 500, 50, 81, 40.5, 40.5, 531);
  checkFigures(invoice.computeInvoiceFigures(order), 500, 50, 81, 40.5, 40.5, 531);
});

test('invoice applies current eligibility rules to inactive or below-minimum coupons', () => {
  // These are direct legacy order fixtures, not orders accepted by the current route.
  const items = [item(1, 'Tea', '0902', 200)];
  assert.equal(coupons.validate('DIWALI20', 200).valid, false);
  assert.equal(coupons.validate('SAVE10', 200).valid, false);
  checkFigures(pricing.computeTotals(items, 'DIWALI20'), 200, 0, 36, 18, 18, 236);
  checkFigures(pricing.computeTotals(items, 'SAVE10'), 200, 0, 36, 18, 18, 236);
  checkFigures(invoice.computeInvoiceFigures({ items, coupon: 'DIWALI20' }), 200, 0, 36, 18, 18, 236);
  checkFigures(invoice.computeInvoiceFigures({ items, coupon: 'SAVE10' }), 200, 0, 36, 18, 18, 236);
});

test('invoice handles numeric percentage, decimal and zero gstRate consistently with billing', () => {
  // Explicit gstRate fields model legacy/imported lines, not the current POST route.
  const items = [
    { ...item(1, 'Percent', '1006', 100), gstRate: 5 },
    { ...item(2, 'Decimal', '1006', 100), gstRate: 0.05 },
    { ...item(3, 'Zero', '1006', 100), gstRate: 0 }
  ];
  const billed = pricing.computeTotals(items, '');
  assert.deepEqual(billed.lines.map(x => [x.gstPercent, x.tax]), [[5, 5], [5, 5], [0, 0]]);
  checkFigures(billed, 300, 0, 10, 5, 5, 310);
  const inv = invoice.computeInvoiceFigures({ items });
  assert.deepEqual(inv.rows.map(x => [x.gstPercent, x.lineTax]), [[5, 5], [5, 5], [0, 0]]);
  checkFigures(inv, 300, 0, 10, 5, 5, 310);
});

test('billing assigns an odd GST cent to CGST and the remainder to SGST', () => {
  assert.deepEqual(tax.splitCgstSgst(0.01), { cgst: 0.01, sgst: 0 });
  assert.deepEqual(tax.splitCgstSgst(1.03), { cgst: 0.52, sgst: 0.51 });
});

test('invoice sums rounded line GST just like billing', () => {
  const { billed, order } = recordOrder(memoryDb(), [item(1, 'Tea A', '0902', 0.03), item(2, 'Tea B', '0902', 0.03)]);
  checkFigures(billed, 0.06, 0, 0.02, 0.01, 0.01, 0.08);
  assert.deepEqual(billed.lines.map(x => x.tax), [0.01, 0.01]);
  const inv = invoice.computeInvoiceFigures(order);
  checkFigures(inv, 0.06, 0, 0.02, 0.01, 0.01, 0.08);
  assert.deepEqual(inv.rows.map(x => x.lineTax), [0.01, 0.01]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice:/);
});

test('CURRENT BEHAVIOUR: independently rounded billing line discounts can exceed cart discount', () => {
  const items = [item(1, 'A', '0902', 0.1), item(2, 'B', '0902', 0.1), item(3, 'C', '0902', 0.1)];
  const billed = pricing.computeTotals(items, 'WELCOME');
  checkFigures(billed, 0.3, 0.02, 0.06, 0.03, 0.03, 0.34);
  assert.equal(billed.taxable, 0.28);
  assert.deepEqual(billed.lines.map(x => [x.discount, x.taxable, x.tax, x.net]), [
    [0.01, 0.09, 0.02, 0.11], [0.01, 0.09, 0.02, 0.11], [0.01, 0.09, 0.02, 0.11]
  ]);
});

test('Khata charge, stored order and printed invoice total agree', () => {
  const db = memoryDb();
  db.customers.push({ id: 7, name: 'Credit customer', creditLimit: 5000,
    openingBalance: 0, totalBilled: 0, totalSettled: 0 });
  const items = mixedCart();
  const billed = pricing.computeTotals(items, 'SAVE10');
  assert.equal(ledger.chargeOrderToKhata(db, 7, billed.total).ok, true);
  const { order } = recordOrder(db, items, 'SAVE10', { paymentMode: 'khata', customerId: 7, customer: 'Credit customer' });
  assert.equal(db.customers[0].totalBilled, 591.3);
  assert.equal(db.customers[0].balance, 591.3);
  assert.equal(order.total, 591.3);
  assert.equal(invoice.computeInvoiceFigures(order).total, 591.3);
  assert.equal(reports.getDashboardSummary(db).totalKhataReceivable, 591.3);
});

test('reconciliation matches current orders and skips cancelled orders', () => {
  const db = memoryDb();
  recordOrder(db, mixedCart(), 'SAVE10');
  recordOrder(db, [item(1, 'Tea', '0902', 2000)], 'SAVE10');
  recordOrder(db, [item(1, 'Tea', '0902', 600)], 'SAVE10');
  recordOrder(db, [item(1, 'Tea', '0902', 100)]); // matched
  recordOrder(db, mixedCart(), '', { status: 'cancelled' });
  const recon = reports.getGstReconciliation(db);
  assert.equal(recon.totalChecked, 4);
  assert.equal(recon.mismatchCount, 0);
  assert.equal(recon.totalDelta, 0);
  assert.deepEqual(recon.rows.map(x => [x.orderId, x.delta, x.matched]), [
    [1001, 0, true], [1002, 0, true], [1003, 0, true], [1004, 0, true]
  ]);
  const dashboard = reports.getDashboardSummary(db);
  assert.equal(dashboard.reconciliationMismatchCount, 0);
  assert.equal(dashboard.reconciliationTotalDelta, 0);
  assert.equal(dashboard.grossRevenue, 3529.5);
  assert.equal(dashboard.totalTaxCollected, 499.5);
  assert.equal(dashboard.totalDiscountGiven, 270);
});

test('REGRESSION: printed invoice matches billed total, coupon discount, HSN GST and reconciliation', () => {
  const db = memoryDb();
  const { order } = recordOrder(db, mixedCart(), 'SAVE10');
  const before = structuredClone(order);
  const inv = invoice.computeInvoiceFigures(order);
  checkFigures(inv, 600, 60, 51.3, 25.65, 25.65, 591.3);
  assert.deepEqual(inv.rows.map(x => [x.gstPercent, x.line, x.lineTax]), [
    [5, 300, 13.5], [12, 200, 21.6], [18, 100, 16.2]
  ]);
  const html = invoice.render(order);
  checkInvoiceTotal(html, '591.30');
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹51\.30/);
  assert.match(html, /Coupon Discount \(SAVE10\).*?-₹60\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice:/);
  assert.equal(reports.getGstReconciliation(db).mismatchCount, 0);
  assert.deepEqual(order, before);
});


test('reconciliation still detects recorded total and tax differences and excludes cancelled orders', () => {
  const db = memoryDb();
  const items = [item(1, 'Tea', '0902', 100)];
  recordOrder(db, items, '', { total: 110 }); // recalculated 118: +8
  recordOrder(db, items, '', { total: 121 }); // recalculated 118: -3
  recordOrder(db, items, '', { tax: 17 }); // same total, tax mismatch
  recordOrder(db, items);
  recordOrder(db, items, '', { total: 1, status: 'cancelled' });
  const recon = reports.getGstReconciliation(db);
  assert.equal(recon.totalChecked, 4);
  assert.equal(recon.mismatchCount, 3);
  assert.equal(recon.totalDelta, 11);
  assert.deepEqual(recon.rows.map(x => [x.delta, x.matched]), [[8, false], [-3, false], [0, false], [0, true]]);
  assert.match(invoice.render(db.orders[0]), /by \+₹8\.00\./);
  assert.match(invoice.render(db.orders[1]), /by -₹3\.00\./);
  assert.doesNotMatch(invoice.render(db.orders[2]), /Accountant Reconciliation Notice:/);
});

test('CURRENT BEHAVIOUR: historical invoice may diverge if coupon configuration changes after billing', () => {
  const config = require('../config');
  const { order } = recordOrder(memoryDb(), mixedCart(), 'SAVE10');
  const original = config.coupons.SAVE10.active;
  try {
    config.coupons.SAVE10.active = false;
    const inv = invoice.computeInvoiceFigures(order);
    checkFigures(inv, 600, 0, 57, 28.5, 28.5, 657);
    assert.equal(order.total, 591.3);
    assert.match(invoice.render(order), /by \+₹65\.70\./);
  } finally {
    config.coupons.SAVE10.active = original;
  }
});
