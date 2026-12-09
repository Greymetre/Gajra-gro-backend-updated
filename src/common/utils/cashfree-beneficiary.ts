import { Model } from 'mongoose';
import { createCashfreeBeneficiary, deleteCashfreeBeneficiary, getCashfreeBeneficiary } from './cashfree-payout';

// Payout beneficiaries of redemptions. The customer keeps the id of the last beneficiary used
// (benifresiry.bankAccountBeneficiaryId / upiBeneficiaryId), but the redemption's own account decides who is paid:
// a saved beneficiary is used only when Cashfree confirms it is for that same account / UPI id.
// Nothing here logs account numbers, UPI ids or Cashfree responses.

const UNUSABLE_STATUSES = new Set(['INVALID', 'FAILED', 'CANCELLED', 'DELETED']);

export const normalizeAccountNo = (value: any): string => String(value ?? '').replace(/\s+/g, '').toUpperCase();
export const normalizeIfsc = (value: any): string => String(value ?? '').replace(/\s+/g, '').toUpperCase();
export const normalizeVpa = (value: any): string => String(value ?? '').trim().toLowerCase();

export const isValidAccountNo = (value: string): boolean => /^[A-Z0-9]{4,25}$/.test(value);
export const isValidIfsc = (value: string): boolean => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(value);
export const isValidVpa = (value: string): boolean => /^[a-z0-9._-]{2,256}@[a-z0-9.-]{2,64}$/.test(value);

const beneficiaryField = (isUpi: boolean) => (isUpi ? 'upiBeneficiaryId' : 'bankAccountBeneficiaryId');

// Cashfree takes only letters and spaces in a beneficiary name
const cleanName = (...candidates: any[]): string => {
  for (const candidate of candidates) {
    const name = String(candidate ?? '').replace(/[^A-Za-z ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (name) return name;
  }
  return 'Customer';
};

const cleanPhone = (mobile: any): string | undefined => {
  const digits = String(mobile ?? '').replace(/\D/g, '').slice(-10);
  return /^[6-9]\d{9}$/.test(digits) ? digits : undefined;
};

const saveBeneficiaryId = async (customerModel: Model<any>, customerId: any, isUpi: boolean, beneficiaryId: string) => {
  await customerModel.updateOne({ _id: customerId }, { $set: { [`benifresiry.${beneficiaryField(isUpi)}`]: beneficiaryId } });
};

export interface EnsureBeneficiaryResult {
  ok: boolean;
  id?: string;
  message?: string;
}

// Beneficiary to pay this redemption to: one Cashfree already has for exactly this account / UPI id, or a new one.
export const ensureCashfreeBeneficiary = async (customerModel: Model<any>, customer: any, redemption: any): Promise<EnsureBeneficiaryResult> => {
  if (!customer) return { ok: false, message: 'Customer not found' };
  const isUpi = redemption?.type === 'UPI';
  const payment = redemption?.payment || {};
  const accountNo = normalizeAccountNo(payment.accountNo);
  const ifsc = normalizeIfsc(payment.ifsc);
  const vpa = normalizeVpa(payment.upiNumber);
  if (isUpi ? !isValidVpa(vpa) : !(isValidAccountNo(accountNo) && isValidIfsc(ifsc))) {
    return { ok: false, message: isUpi ? 'Invalid UPI id' : 'Invalid bank account number or IFSC' };
  }

  const savedId = String(customer?.benifresiry?.[beneficiaryField(isUpi)] || '');
  try {
    // Bank: Cashfree looks the account up itself, so an old id saved for another account is never used.
    // UPI: Cashfree has no lookup by UPI id, so the saved beneficiary is used only if its UPI id matches.
    let existing = null;
    if (isUpi) {
      if (savedId) {
        const saved = await getCashfreeBeneficiary({ beneficiaryId: savedId });
        if (saved && normalizeVpa(saved.vpa) === vpa) existing = saved;
      }
    } else {
      existing = await getCashfreeBeneficiary({ bankAccountNumber: accountNo, bankIfsc: ifsc });
    }
    if (existing?.id && !UNUSABLE_STATUSES.has(existing.status)) {
      if (existing.id !== savedId) await saveBeneficiaryId(customerModel, customer._id, isUpi, existing.id);
      return { ok: true, id: existing.id };
    }

    // A new id every time, so the id of a deleted or broken beneficiary is never sent again
    const beneId = `${isUpi ? 'UPI_Id' : 'AccountId'}${customer._id}_${Date.now().toString(36)}`;
    const created = await createCashfreeBeneficiary({
      beneId,
      name: isUpi ? cleanName(payment.upiHolderName, customer.contactPerson, customer.firmName) : cleanName(payment.holderName, customer.contactPerson, customer.firmName),
      phone: cleanPhone(customer.mobile),
      ...(isUpi ? { vpa } : { bankAccount: accountNo, ifsc }),
    });
    if (!created.ok) {
      return {
        ok: false,
        message: created.alreadyExists ? 'This account is already added at Cashfree but is not active. Please check it in the Cashfree dashboard.' : created.message,
      };
    }
    if (UNUSABLE_STATUSES.has(created.status)) {
      return { ok: false, message: `Cashfree marked the beneficiary as ${created.status}. Please check the account details.` };
    }
    await saveBeneficiaryId(customerModel, customer._id, isUpi, beneId);
    return { ok: true, id: beneId };
  } catch (error) {
    console.error(`Cashfree beneficiary check for customer ${customer._id} failed: ${error?.message}`);
    return { ok: false, message: 'Unable to connect to Cashfree. Please try again later.' };
  }
};

// After Cashfree refuses a transfer because of its beneficiary: delete that beneficiary at Cashfree and forget it,
// so the customer's next redemption adds the account afresh. A newer beneficiary saved meanwhile is kept.
export const forgetCashfreeBeneficiary = async (customerModel: Model<any>, customerId: any, isUpi: boolean, beneficiaryId: string) => {
  if (!beneficiaryId) return;
  try {
    await deleteCashfreeBeneficiary(beneficiaryId);
    const field = `benifresiry.${beneficiaryField(isUpi)}`;
    await customerModel.updateOne({ _id: customerId, [field]: beneficiaryId }, { $set: { [field]: '' } });
  } catch (error) {
    console.error(`Removing Cashfree beneficiary of customer ${customerId} failed: ${error?.message}`);
  }
};
