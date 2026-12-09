import axios from 'axios';
import * as crypto from 'crypto';

// Single place for every Cashfree Payout call used by redemptions.
// Nothing here logs request/response bodies or axios errors: those carry bank details
// and, for axios errors, the request headers with the Cashfree client secret.

const CASHFREE_PAYOUT_URL = 'https://api.cashfree.com/payout';
const CASHFREE_PAYOUT_V1_URL = 'https://payout-api.cashfree.com/payout/v1';
const REQUEST_TIMEOUT_MS = 30000;

const v2Headers = () => ({
    'x-client-id': process.env.CASHFREE_CLIENT_ID,
    'x-client-secret': process.env.CASHFREE_CLIENT_SECRET,
    'X-Api-Version': '2024-01-01',
    'Content-Type': 'application/json',
});

// Short, log-safe description of a failed Cashfree call
export const cashfreeErrorMessage = (error: any): string => {
    const data = error?.response?.data;
    const message = data?.message || data?.status_description || error?.message || 'Unknown error';
    return error?.response?.status ? `${error.response.status} ${message}` : String(message);
};

export type CashfreeTransferMode = 'banktransfer' | 'upi';

export interface InitiateTransferResult {
    // true: Cashfree has the transfer (new, or already created earlier with this id)
    accepted: boolean;
    // true: Cashfree definitely refused it, so the redemption can be rejected and points returned.
    // false with accepted=false means the outcome is unknown (timeout / network) and the status cron decides.
    rejected: boolean;
    message: string;
    // Cashfree error code of a refused transfer (e.g. beneficiary_not_found), '' otherwise
    code: string;
}

export const initiateCashfreeTransfer = async (
    transferId: string,
    beneficiaryId: string,
    amount: number,
    mode: CashfreeTransferMode,
): Promise<InitiateTransferResult> => {
    try {
        await axios.post(
            `${CASHFREE_PAYOUT_URL}/transfers`,
            {
                transfer_id: transferId,
                transfer_amount: amount,
                transfer_mode: mode,
                beneficiary_details: { beneficiary_id: beneficiaryId },
            },
            { headers: v2Headers(), timeout: REQUEST_TIMEOUT_MS },
        );
        return { accepted: true, rejected: false, message: '', code: '' };
    } catch (error) {
        const status = error?.response?.status;
        const code = String(error?.response?.data?.code || '');
        // Same transfer_id sent twice: Cashfree already has it, the status cron will track it
        if (status === 409) return { accepted: true, rejected: false, message: '', code: '' };
        if (status && status >= 400 && status < 500) {
            return { accepted: false, rejected: true, message: cashfreeErrorMessage(error), code };
        }
        return { accepted: false, rejected: false, message: cashfreeErrorMessage(error), code: '' };
    }
};

export interface TransferStatusResult {
    found: boolean;
    status: string;
    utr: string;
    addedOn: string;
    fundSource: string;
    description: string;
    // Cashfree reason code, e.g. BENE_NOT_REGISTERED for a FAILED transfer
    code: string;
    // beneficiary the transfer was sent to
    beneficiaryId: string;
    // full Cashfree transfer object, used to keep the Cashfree transfer report in sync
    raw?: any;
}

// Returns found=false only when Cashfree says the transfer does not exist; throws on other errors
export const getCashfreeTransferStatus = async (transferId: string): Promise<TransferStatusResult> => {
    try {
        const { data } = await axios.get(`${CASHFREE_PAYOUT_URL}/transfers`, {
            params: { transfer_id: transferId },
            headers: v2Headers(),
            timeout: REQUEST_TIMEOUT_MS,
        });
        return {
            found: true,
            status: String(data?.status || '').toUpperCase(),
            utr: data?.transfer_utr || '',
            addedOn: data?.added_on || '',
            fundSource: data?.fundsource_id || '',
            description: data?.status_description || data?.message || '',
            code: String(data?.status_code || ''),
            beneficiaryId: String(data?.beneficiary_details?.beneficiary_id || ''),
            raw: data,
        };
    } catch (error) {
        if (error?.response?.status === 404) {
            return { found: false, status: '', utr: '', addedOn: '', fundSource: '', description: '', code: '', beneficiaryId: '' };
        }
        throw new Error(`Cashfree status check failed: ${cashfreeErrorMessage(error)}`);
    }
};

// v1 tokens live a few minutes. Only the balance check reuses one (for 2 minutes), so the page does not
// log in to Cashfree on every refresh; long-running calls (statement sync) always take a fresh token.
let v1TokenCache: { token: string; at: number } | null = null;
const getV1Token = async (timeout = REQUEST_TIMEOUT_MS, reuse = false): Promise<string | null> => {
    if (reuse && v1TokenCache && Date.now() - v1TokenCache.at < 2 * 60 * 1000) return v1TokenCache.token;
    try {
        const { data } = await axios.post(`${CASHFREE_PAYOUT_V1_URL}/authorize`, {}, {
            headers: {
                'x-client-id': process.env.CASHFREE_CLIENT_ID,
                'x-client-secret': process.env.CASHFREE_CLIENT_SECRET,
                'X-Api-Version': '2023-08-01',
                'Content-Type': 'application/json',
            },
            timeout,
        });
        const token = data?.status === 'SUCCESS' ? data?.data?.token : null;
        if (token) v1TokenCache = { token, at: Date.now() };
        return token;
    } catch (error) {
        console.error('Cashfree authorize failed:', cashfreeErrorMessage(error));
        return null;
    }
};

// True when Cashfree refused a transfer because of the beneficiary itself (not registered with the partner bank,
// does not exist, name differs, ...). Such a beneficiary is removed so the next redemption adds it again.
export const isBeneficiaryFailure = (code: string, description = ''): boolean =>
    /bene/i.test(code || '') || (!code && /beneficiary/i.test(description || ''));

export interface CashfreeBeneficiary {
    id: string;
    // VERIFIED, INITIATED, INVALID, FAILED, CANCELLED, DELETED
    status: string;
    bankAccountNumber: string;
    bankIfsc: string;
    vpa: string;
}

const toBeneficiary = (data: any): CashfreeBeneficiary => ({
    id: String(data?.beneficiary_id || ''),
    status: String(data?.beneficiary_status || '').toUpperCase(),
    bankAccountNumber: String(data?.beneficiary_instrument_details?.bank_account_number || ''),
    bankIfsc: String(data?.beneficiary_instrument_details?.bank_ifsc || data?.beneficiary_instrument_details?.ifsc || ''),
    vpa: String(data?.beneficiary_instrument_details?.vpa || ''),
});

// Beneficiary by its id, or by bank account number + IFSC. null when Cashfree has none; throws on other errors
// (the error message never carries the account number or the request).
export const getCashfreeBeneficiary = async (
    query: { beneficiaryId: string } | { bankAccountNumber: string; bankIfsc: string },
): Promise<CashfreeBeneficiary | null> => {
    const params = 'beneficiaryId' in query
        ? { beneficiary_id: query.beneficiaryId }
        : { bank_account_number: query.bankAccountNumber, bank_ifsc: query.bankIfsc };
    try {
        const { data } = await axios.get(`${CASHFREE_PAYOUT_URL}/beneficiary`, { params, headers: v2Headers(), timeout: REQUEST_TIMEOUT_MS });
        return toBeneficiary(data);
    } catch (error) {
        if (error?.response?.status === 404) return null;
        // status and Cashfree error code only: the message could repeat the account number that was looked up
        throw new Error(`Cashfree beneficiary lookup failed: ${error?.response?.status || 'no response'} ${error?.response?.data?.code || ''}`.trim());
    }
};

export interface BeneficiaryInput {
    beneId: string;
    name: string;
    phone?: string;
    bankAccount?: string;
    ifsc?: string;
    vpa?: string;
}

export interface CreateBeneficiaryResult {
    ok: boolean;
    // Cashfree already has this beneficiary id, or this bank account + IFSC under another id
    alreadyExists: boolean;
    status: string;
    message: string;
}

export const createCashfreeBeneficiary = async (beneficiary: BeneficiaryInput): Promise<CreateBeneficiaryResult> => {
    const body: any = {
        beneficiary_id: beneficiary.beneId,
        beneficiary_name: beneficiary.name,
        beneficiary_instrument_details: beneficiary.vpa
            ? { vpa: beneficiary.vpa }
            : { bank_account_number: beneficiary.bankAccount, bank_ifsc: beneficiary.ifsc },
    };
    if (beneficiary.phone) {
        body.beneficiary_contact_details = { beneficiary_phone: beneficiary.phone, beneficiary_country_code: '+91' };
    }
    try {
        const { data } = await axios.post(`${CASHFREE_PAYOUT_URL}/beneficiary`, body, { headers: v2Headers(), timeout: REQUEST_TIMEOUT_MS });
        return { ok: true, alreadyExists: false, status: toBeneficiary(data).status, message: '' };
    } catch (error) {
        const status = error?.response?.status;
        if (!status) return { ok: false, alreadyExists: false, status: '', message: 'Unable to connect to Cashfree. Please try again later.' };
        return {
            ok: false,
            alreadyExists: status === 409,
            status: '',
            message: String(error?.response?.data?.message || 'Unable to add beneficiary').slice(0, 300),
        };
    }
};

export const deleteCashfreeBeneficiary = async (beneficiaryId: string): Promise<void> => {
    try {
        await axios.delete(`${CASHFREE_PAYOUT_URL}/beneficiary`, {
            params: { beneficiary_id: beneficiaryId },
            headers: v2Headers(),
            timeout: REQUEST_TIMEOUT_MS,
        });
    } catch (error) {
        console.error('Cashfree delete beneficiary failed:', cashfreeErrorMessage(error));
    }
};

// Current balance of the Payouts account (v1 getBalance). Amounts are in rupees.
// Short timeout: the CRM page waits on this call.
const BALANCE_TIMEOUT_MS = 8000;
export const getCashfreeBalance = async (): Promise<{ balance: number; availableBalance: number }> => {
    const token = await getV1Token(BALANCE_TIMEOUT_MS, true);
    if (!token) throw new Error('Unable to authorize with Cashfree (check API keys / server IP whitelisting)');
    let data: any;
    try {
        ({ data } = await axios.get(`${CASHFREE_PAYOUT_V1_URL}/getBalance`, {
            headers: { Authorization: `Bearer ${token}` },
            timeout: BALANCE_TIMEOUT_MS,
        }));
    } catch (error) {
        if (error?.response?.status === 401 || error?.response?.status === 403) v1TokenCache = null;
        throw new Error(`Cashfree balance failed: ${cashfreeErrorMessage(error)}`);
    }
    const balance = Number(data?.data?.balance);
    const availableBalance = Number(data?.data?.availableBalance ?? data?.data?.balance);
    if (data?.status !== 'SUCCESS' || !Number.isFinite(balance)) {
        throw new Error(`Cashfree balance failed: ${data?.subCode || ''} ${data?.message || ''}`.trim());
    }
    return { balance, availableBalance: Number.isFinite(availableBalance) ? availableBalance : balance };
};

// Cashfree takes "yyyy-mm-dd hh:mm:ss" in IST for the account statement range
const istDateTime = (date: Date): string => {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(date).reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {} as Record<string, string>);
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}:${parts.second}`;
};

// Reads the account statement (credits and debits of the Payouts account) between start and end page by page,
// handing each page to onPage as it arrives so callers can save progressively. Keep the range short (a day):
// Cashfree returns only a few rows per page.
let accountStatementPageLimit: number | null = 100;
export const fetchCashfreeAccountStatement = async (
    start: Date,
    end: Date,
    onPage: (rows: any[]) => Promise<void>,
): Promise<number> => {
    const token = await getV1Token();
    if (!token) throw new Error('Unable to authorize with Cashfree (check API keys / server IP whitelisting)');
    let cursor: string | undefined;
    let total = 0;
    for (let page = 0; page < 2000; page++) {
        const request = (limit: number | null) => axios.get(`${CASHFREE_PAYOUT_V1_URL}/accountStatement`, {
            params: { startTime: istDateTime(start), endTime: istDateTime(end), ...(limit ? { limit } : {}), ...(cursor ? { cursor } : {}) },
            headers: { Authorization: `Bearer ${token}` },
            timeout: REQUEST_TIMEOUT_MS,
        });
        let data: any;
        try {
            ({ data } = await request(accountStatementPageLimit));
            // Cashfree may refuse a page size it does not support: retry once with its default page size
            if (data?.status !== 'SUCCESS' && accountStatementPageLimit) {
                const retry = await request(null);
                if (retry.data?.status === 'SUCCESS') accountStatementPageLimit = null;
                data = retry.data;
            }
        } catch (error) {
            throw new Error(`Cashfree account statement failed: ${cashfreeErrorMessage(error)}`);
        }
        if (data?.status !== 'SUCCESS') {
            throw new Error(`Cashfree account statement failed: ${data?.subCode || ''} ${data?.message || ''}`.trim());
        }
        const rows = Array.isArray(data?.data?.batches) ? data.data.batches : [];
        total += rows.length;
        if (rows.length) await onPage(rows);
        const next = data?.data?.nextCursor;
        if (!data?.data?.hasNext || !next || next === cursor) break;
        cursor = next;
    }
    return total;
};

// Payout webhook V2: base64(HMAC-SHA256(timestamp + raw body, client secret)) must equal x-webhook-signature.
// Cashfree signs with the oldest active client secret; if that differs from CASHFREE_CLIENT_SECRET,
// put it in CASHFREE_WEBHOOK_SECRET.
export const verifyCashfreeWebhookSignature = (rawBody: Buffer | undefined, signature: any, timestamp: any): boolean => {
    const secret = process.env.CASHFREE_WEBHOOK_SECRET || process.env.CASHFREE_CLIENT_SECRET;
    if (!rawBody || !signature || !timestamp || !secret) return false;
    const expected = Buffer.from(
        crypto.createHmac('sha256', secret).update(String(timestamp) + rawBody.toString('utf8')).digest('base64'),
    );
    const received = Buffer.from(String(signature));
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
};
