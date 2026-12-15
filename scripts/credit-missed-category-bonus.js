/*
 * One-time fix: damage entries approved in the CRM without the mechanic category bonus (Silver / Gold / Platinum ...),
 * because a scheme row was ticked on approval (16 Nov - 15 Dec 2026) or the bonus was not live yet (1 - 5 Oct 2026).
 * Adds the missing bonus as its own transaction, as a normal scan does.
 *
 * Decisions (15 Dec 2026):
 *  - not credited: coupons submitted before the scheme started, and entries that also missed a Booster scheme
 *  - Diamond (no longer a category) is credited at 175%, like Gold
 * The bonus goes on the date of the original entry, so monthly totals and the mechanic category stay right.
 * Every added transaction has invoiceNo "CATBONUS-<id of the original transaction>". No notification is sent.
 * Safe to run more than once: entries that already have the bonus are skipped.
 *
 * Usage (from the backend folder, on the server, .env with DB_URL):
 *   node scripts/credit-missed-category-bonus.js                          # preview: changes nothing
 *   node scripts/credit-missed-category-bonus.js --apply --expect=4700    # credits, only if the total is still 4700
 */
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MongoClient } = require('mongodb');

const APPLY = process.argv.includes('--apply');
const EXPECT = Number((process.argv.find((a) => a.startsWith('--expect=')) || '').split('=')[1]);
const OUT = process.env.OUT || path.join(os.homedir(), 'bonus-preview.csv');
const PERCENT_OVERRIDE = { Diamond: 175 };
const IST = 330 * 60 * 1000;

const S = String;
const up = (x) => S(x || '').trim().toUpperCase();
const ist = (d) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 16).replace('T', ' ');
const schemeDay = (d) => { const x = new Date(new Date(d).getTime() + IST); x.setUTCHours(0, 0, 0, 0); return x; };
const live = (s, d) => new Date(s.startedAt) <= schemeDay(d) && new Date(s.endedAt) >= schemeDay(d);
const lineOf = (s, pid) => (s.schemeDetail || []).find((d) => (d.products || []).some((p) => S(p) === S(pid)));
const isCategoryScheme = (s) => s.basedOn === 'Percentage' && (s.categoryPercentages || []).length > 0;
const uniqueIds = (list, key) => [...new Map(list.filter((t) => t[key]).map((t) => [S(t[key]), t[key]])).values()];

async function findMissed(db) {
  const get = (c, q, projection) => db.collection(c).find(q, { projection }).toArray();
  const schemes = await get('loyaltyschemes', {});
  const cats = schemes.filter((s) => isCategoryScheme(s) && s.active);
  if (!cats.length) throw new Error('No active category scheme found');
  const from = new Date(Math.min(...cats.map((s) => new Date(s.startedAt).getTime())) - IST);

  const damage = await get('invalidcoupons', { statusType: 'Approved', createdAt: { $gte: from } }, { couponCode: 1, customerid: 1, createdAt: 1, isBackDated: 1 });
  const byCode = new Map();
  const byCustomer = new Map();
  damage.forEach((i) => {
    if (up(i.couponCode)) byCode.set(S(i.customerid) + up(i.couponCode), i);
    byCustomer.set(S(i.customerid), (byCustomer.get(S(i.customerid)) || []).concat(i));
  });
  const codes = [...new Set(damage.flatMap((i) => [i.couponCode, up(i.couponCode)]).filter(Boolean))];

  // app scans have no createdBy; damage entries are approved by a CRM user
  const found = await get('transactions', {
    transactionType: 'Cr', createdAt: { $gte: from }, coupon: { $nin: [null, ''] },
    $or: [{ createdBy: { $ne: null } }, { coupon: { $in: codes } }],
  }, { coupon: 1 });
  const coupons = [...new Set(found.map((t) => t.coupon))];
  const tx = [];
  for (let i = 0; i < coupons.length; i += 1000) {
    tx.push(...await get('transactions', { transactionType: 'Cr', coupon: { $in: coupons.slice(i, i + 1000) } }));
  }
  const groups = new Map();
  tx.forEach((t) => { const k = S(t.customerid) + up(t.coupon); groups.set(k, (groups.get(k) || []).concat(t)); });
  const customers = new Map((await get('customers', { _id: { $in: uniqueIds(tx, 'customerid') } },
    { firmName: 1, contactPerson: 1, mobile: 1, customerType: 1, loyaltyCategory: 1, loyaltyCategoryHistory: 1 })).map((c) => [S(c._id), c]));
  const products = new Map((await get('products', { _id: { $in: uniqueIds(tx, 'productid') } }, { productNo: 1, name: 1 })).map((p) => [S(p._id), p]));

  const rows = [];
  const skipped = [];
  for (const [key, group] of groups) {
    const first = group.find((x) => x.createdBy) || group[0];
    const at = new Date(first.createdAt);
    const customer = customers.get(S(first.customerid));
    if (!customer) continue;
    // the coupon code is often corrected on approval and the damage entry keeps the old one: then it is the mechanic's
    // entry approved at the same time, unless that entry's own code has its own transaction
    const gap = (i) => Math.abs(new Date(i.createdAt).getTime() - at.getTime());
    const entry = byCode.get(key) || (first.createdBy && (byCustomer.get(S(first.customerid)) || [])
      .filter((i) => gap(i) < 120000 && !(up(i.couponCode) && groups.has(S(i.customerid) + up(i.couponCode))))
      .sort((x, y) => gap(x) - gap(y))[0]);
    if (!entry && !first.createdBy) continue;

    const change = (customer.loyaltyCategoryHistory || []).find((x) => new Date(x.changedAt) > at);
    const category = change ? change.from : (customer.loyaltyCategory || {}).category;
    const base = group.filter((x) => !cats.some((s) => S(s._id) === S(x.schemeid))).reduce((a, x) => a + (Number(x.points) || 0), 0);

    for (const scheme of cats) {
      if (!live(scheme, at) || !(scheme.customerType || []).includes(customer.customerType) || !lineOf(scheme, first.productid)) continue;
      if (group.some((x) => S(x.schemeid) === S(scheme._id))) continue;
      const percent = PERCENT_OVERRIDE[category] || Number((scheme.categoryPercentages.find((c) => c.category === category) || {}).percentage) || 0;
      const bonus = percent > 100 ? Math.round((base * (percent - 100)) / 100) : 0;
      if (bonus <= 0) continue;

      const submitted = entry && !entry.isBackDated ? entry._id.getTimestamp() : at;
      const booster = schemes.some((b) => b.active && !isCategoryScheme(b) && b.schemeTag === 'Booster' && live(b, at)
        && (b.customerType || []).includes(customer.customerType) && Number((lineOf(b, first.productid) || {}).points) > 0
        && !group.some((x) => S(x.schemeid) === S(b._id)));
      const row = { first, customer, scheme, category, percent, base, bonus, at, entryType: entry ? 'Damage entry' : 'Admin entry', product: products.get(S(first.productid)) || {} };
      if (!live(scheme, submitted)) skipped.push({ ...row, reason: 'submitted before the scheme' });
      else if (booster) skipped.push({ ...row, reason: 'Booster also missed' });
      else rows.push(row);
    }
  }
  rows.sort((a, b) => a.at.getTime() - b.at.getTime());
  return { rows, skipped, from };
}

const total = (list) => list.reduce((a, r) => a + r.bonus, 0);
function printBy(title, list, keyOf) {
  console.log(`\n${title}`);
  [...new Set(list.map(keyOf))].sort().forEach((k) => {
    const part = list.filter((r) => keyOf(r) === k);
    console.log(`  ${k}: ${part.length} entries, ${total(part)} points`);
  });
}

function writeCsv(rows) {
  const cell = (v) => {
    let s = S(v === undefined || v === null ? '' : v);
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = ['Date', 'Coupon', 'Mechanic', 'Mobile', 'Category', 'Percent', 'GG No', 'Product', 'Points Given', 'Bonus To Give', 'Correct Total', 'Entry Type'];
  const lines = rows.map((r) => [ist(r.at), r.first.coupon, r.customer.firmName || r.customer.contactPerson, r.customer.mobile, r.category,
    r.percent, r.product.productNo, r.product.name, r.base, r.bonus, r.base + r.bonus, r.entryType].map(cell).join(','));
  fs.writeFileSync(OUT, '﻿' + [header.join(','), ...lines].join('\n'), { mode: 0o600 });
}

async function credit(db, row) {
  const transactions = db.collection('transactions');
  for (let attempt = 0; ; attempt++) {
    const exists = await transactions.findOne({ coupon: row.first.coupon, customerid: row.first.customerid, schemeid: row.scheme._id });
    if (exists) return false;
    const last = await transactions.find({}, { projection: { refno: 1 } }).sort({ refno: -1 }).limit(1).toArray();
    try {
      await transactions.insertOne({
        refno: ((last[0] && last[0].refno) || 0) + 1,
        coupon: row.first.coupon,
        productid: row.first.productid,
        customerid: row.first.customerid,
        customerType: row.customer.customerType,
        schemeid: row.scheme._id,
        points: row.bonus,
        pointType: row.scheme.schemeName,
        transactionType: 'Cr',
        invoiceNo: `CATBONUS-${row.first._id}`,
        redemStatus: 0,
        redemBalance: 0,
        transactionDetail: [],
        active: true,
        createdAt: row.first.createdAt,
        ...(row.first.createdBy ? { createdBy: row.first.createdBy } : {}),
      });
      return true;
    } catch (error) {
      if (!error || error.code !== 11000 || attempt >= 4) throw error; // refno taken meanwhile: retry
    }
  }
}

async function main() {
  if (!process.env.DB_URL) throw new Error('DB_URL not set (.env)');
  const client = await MongoClient.connect(process.env.DB_URL);
  try {
    const db = client.db();
    const { rows, skipped, from } = await findMissed(db);
    console.log(`TO CREDIT: ${rows.length} entries | ${new Set(rows.map((r) => S(r.customer._id))).size} mechanics | ${total(rows)} points`);
    console.log(`NOT CREDITED (decision): ${skipped.length} entries | ${total(skipped)} points`);
    if (!rows.length) { console.log('Nothing to do.'); return; }
    printBy('By category', rows, (r) => `${r.category} ${r.percent}%`);
    printBy('By month and entry type', rows, (r) => `${ist(r.at).slice(0, 7)} ${r.entryType}`);
    printBy('Not credited', skipped, (r) => r.reason);

    // points given by hand (no coupon) could already cover some of these entries
    const manual = await db.collection('transactions').find({
      customerid: { $in: uniqueIds(rows.map((r) => r.first), 'customerid') }, transactionType: 'Cr',
      createdAt: { $gte: from }, coupon: { $in: [null, ''] }, pointType: { $not: /^welcome point$/i },
    }, { projection: { points: 1, pointType: 1 } }).toArray();
    console.log(`\nCredits without a coupon to these mechanics since the scheme started (check by hand): ${manual.length}`);
    [...new Set(manual.map((m) => m.pointType))].forEach((p) => {
      const part = manual.filter((m) => m.pointType === p);
      console.log(`  ${p}: ${part.length}, ${part.reduce((a, m) => a + (Number(m.points) || 0), 0)} points`);
    });

    if (!APPLY) {
      writeCsv(rows);
      console.log(`\nFull list: ${OUT}`);
      console.log('PREVIEW ONLY, nothing changed.');
      return;
    }
    if (EXPECT !== total(rows)) throw new Error(`--expect=${EXPECT} does not match the current total ${total(rows)}. Nothing changed; run the preview again.`);
    let done = 0;
    let points = 0;
    for (const row of rows) {
      if (await credit(db, row)) { done++; points += row.bonus; }
    }
    console.log(`\nCREDITED: ${done} entries, ${points} points`);
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('ERROR:', e.message || e);
  process.exit(1);
});
