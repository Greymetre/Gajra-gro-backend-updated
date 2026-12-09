/*
 * One-time cleanup after the beneficiary fix: customers whose redemption was rejected because of the Cashfree
 * beneficiary ("not registered with the partner bank", "does not exist", name differs, ...) still have that broken
 * beneficiary at Cashfree, so their next redemption could fail once more. This deletes those beneficiaries at
 * Cashfree and clears the id saved on the customer, so the next redemption adds the account afresh.
 *
 * Which customers: a Rejected IMPS / UPI redemption in the last --days days (default 30) whose reason mentions
 * the beneficiary. Skipped: customers with a later Success redemption of the same kind (their beneficiary works)
 * and customers with a payout still in process (UNDER PROCESS) of the same kind.
 * Which beneficiaries: the id saved on the customer, the old fixed id (AccountId<customerId> / UPI_Id<customerId>),
 * and for bank payouts the one Cashfree has for the rejected redemption's account + IFSC.
 *
 * Dry run by default: Cashfree is only read (beneficiary lookups), nothing is deleted or written.
 * Prints customer ids, redemption ref numbers, beneficiary ids and HTTP status / Cashfree error codes only:
 * no account numbers, UPI ids, names or keys.
 *
 * Usage (from the backend folder, on the server whose IP is whitelisted in Cashfree, .env with DB_URL,
 * CASHFREE_CLIENT_ID and CASHFREE_CLIENT_SECRET):
 *   node scripts/reset-broken-beneficiaries.js                # dry run, last 30 days
 *   node scripts/reset-broken-beneficiaries.js --days 60      # dry run, last 60 days
 *   node scripts/reset-broken-beneficiaries.js --apply        # deletes the beneficiaries and clears the saved ids
 */
require('dotenv').config();
const axios = require('axios');
const { MongoClient } = require('mongodb');

const APPLY = process.argv.includes('--apply');
const daysArg = process.argv.indexOf('--days');
const DAYS = daysArg > -1 ? Number(process.argv[daysArg + 1]) : 30;
const CASHFREE_PAYOUT_URL = 'https://api.cashfree.com/payout';
const TIMEOUT = 30000;

const headers = () => ({
  'x-client-id': process.env.CASHFREE_CLIENT_ID,
  'x-client-secret': process.env.CASHFREE_CLIENT_SECRET,
  'X-Api-Version': '2024-01-01',
  'Content-Type': 'application/json',
});

// Same rules as src/common/utils/cashfree-beneficiary.ts
const normalizeAccountNo = (v) => String(v ?? '').replace(/\s+/g, '').toUpperCase();
const normalizeIfsc = (v) => String(v ?? '').replace(/\s+/g, '').toUpperCase();
const isValidAccountNo = (v) => /^[A-Z0-9]{4,25}$/.test(v);
const isValidIfsc = (v) => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(v);

const BENEFICIARY_REASON = /beneficiary|bene_/i;
const BANK_TYPES = ['IMPS', 'Neft', 'NEFT'];

// HTTP status + Cashfree error code only; never the message, the request or the response body
const failure = (error) => `${error?.response?.status || 'no response'} ${error?.response?.data?.code || ''}`.trim();

// null when Cashfree has no such beneficiary (or it is already deleted)
async function findBeneficiary(params) {
  try {
    const { data } = await axios.get(`${CASHFREE_PAYOUT_URL}/beneficiary`, { params, headers: headers(), timeout: TIMEOUT });
    const status = String(data?.beneficiary_status || '').toUpperCase();
    return status === 'DELETED' ? null : { id: String(data?.beneficiary_id || ''), status };
  } catch (error) {
    if (error?.response?.status === 404) return null;
    throw new Error(`beneficiary lookup failed: ${failure(error)}`);
  }
}

async function deleteBeneficiary(id) {
  try {
    await axios.delete(`${CASHFREE_PAYOUT_URL}/beneficiary`, { params: { beneficiary_id: id }, headers: headers(), timeout: TIMEOUT });
    return { ok: true };
  } catch (error) {
    if (error?.response?.status === 404) return { ok: true };
    return { ok: false, reason: failure(error) };
  }
}

async function main() {
  if (!process.env.DB_URL) throw new Error('DB_URL missing in .env');
  if (!process.env.CASHFREE_CLIENT_ID || !process.env.CASHFREE_CLIENT_SECRET) throw new Error('Cashfree keys missing in .env');
  if (!Number.isFinite(DAYS) || DAYS <= 0) throw new Error('--days must be a positive number');

  const since = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000);
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'}: beneficiary rejections since ${since.toISOString()}\n`);

  const client = new MongoClient(process.env.DB_URL);
  await client.connect();
  try {
    const db = client.db();
    const redemptions = db.collection('redemptions');
    const customers = db.collection('customers');

    const rejected = await redemptions.find(
      { status: 'Rejected', type: { $in: [...BANK_TYPES, 'UPI'] }, createdAt: { $gte: since }, 'payment.details': BENEFICIARY_REASON },
      { projection: { customerid: 1, type: 1, refno: 1, createdAt: 1, 'payment.accountNo': 1, 'payment.ifsc': 1 } },
    ).sort({ createdAt: -1 }).toArray();

    // one entry per customer and kind (bank / UPI); rejected is newest first, so the first one is the latest
    const groups = new Map();
    for (const r of rejected) {
      const isUpi = r.type === 'UPI';
      const key = `${r.customerid}:${isUpi ? 'upi' : 'bank'}`;
      if (!groups.has(key)) groups.set(key, { customerid: r.customerid, isUpi, latest: r, refnos: [] });
      groups.get(key).refnos.push(r.refno);
    }
    console.log(`${rejected.length} rejected redemption(s), ${groups.size} customer payout method(s) to check\n`);

    const totals = { reset: 0, skipped: 0, failed: 0, deleted: 0 };
    for (const group of groups.values()) {
      const { customerid, isUpi, latest } = group;
      const types = isUpi ? ['UPI'] : BANK_TYPES;
      const label = `customer ${customerid} (${isUpi ? 'UPI' : 'bank'}, ref ${group.refnos.join(', ')})`;

      const inProcess = await redemptions.countDocuments({ customerid, type: { $in: types }, status: 'UNDER PROCESS' });
      if (inProcess) { console.log(`skip ${label}: a payout is still in process`); totals.skipped++; continue; }
      const paidLater = await redemptions.countDocuments({ customerid, type: { $in: types }, status: 'Success', createdAt: { $gt: latest.createdAt } });
      if (paidLater) { console.log(`skip ${label}: paid successfully after the rejection`); totals.skipped++; continue; }

      const customer = await customers.findOne({ _id: customerid }, { projection: { benifresiry: 1 } });
      if (!customer) { console.log(`skip ${label}: customer not found`); totals.skipped++; continue; }
      const field = isUpi ? 'upiBeneficiaryId' : 'bankAccountBeneficiaryId';
      const savedId = String(customer?.benifresiry?.[field] || '');

      try {
        const candidates = new Set([savedId, `${isUpi ? 'UPI_Id' : 'AccountId'}${customerid}`].filter(Boolean));
        const found = new Map();
        for (const id of candidates) {
          const beneficiary = await findBeneficiary({ beneficiary_id: id });
          if (beneficiary) found.set(beneficiary.id || id, beneficiary.status);
        }
        if (!isUpi) {
          const accountNo = normalizeAccountNo(latest?.payment?.accountNo);
          const ifsc = normalizeIfsc(latest?.payment?.ifsc);
          if (isValidAccountNo(accountNo) && isValidIfsc(ifsc)) {
            const beneficiary = await findBeneficiary({ bank_account_number: accountNo, bank_ifsc: ifsc });
            if (beneficiary?.id) found.set(beneficiary.id, beneficiary.status);
          }
        }

        const list = [...found.entries()].map(([id, status]) => `${id} [${status || '-'}]`).join(', ') || 'none at Cashfree';
        if (!APPLY) {
          console.log(`would reset ${label}: delete ${list}${savedId ? `; clear saved id ${savedId}` : ''}`);
          totals.reset++;
          continue;
        }

        let allDeleted = true;
        for (const id of found.keys()) {
          const result = await deleteBeneficiary(id);
          if (result.ok) totals.deleted++;
          else { allDeleted = false; console.log(`  could not delete ${id}: ${result.reason}`); }
        }
        // the saved id is cleared only if it is still the one read above
        if (savedId) await customers.updateOne({ _id: customerid, [`benifresiry.${field}`]: savedId }, { $set: { [`benifresiry.${field}`]: '' } });
        console.log(`${allDeleted ? 'reset' : 'partly reset'} ${label}: deleted ${list}`);
        if (allDeleted) totals.reset++; else totals.failed++;
      } catch (error) {
        console.log(`failed ${label}: ${error.message}`);
        totals.failed++;
      }
    }

    console.log(`\n${APPLY ? 'Reset' : 'Would reset'}: ${totals.reset}, skipped: ${totals.skipped}, failed: ${totals.failed}${APPLY ? `, beneficiaries deleted: ${totals.deleted}` : ''}`);
    if (!APPLY && totals.reset) console.log('Run again with --apply to delete them.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  // message only: an error object could carry the request headers with the Cashfree secret
  console.error(`Stopped: ${error?.message}`);
  process.exit(1);
});
