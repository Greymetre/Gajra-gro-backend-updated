import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Customer, CustomerDocument } from "../entities/customer.entity";
import { Transaction, TransactionDocument } from "../entities/transaction.entity";
import { Redemption, RedemptionDocument } from "../entities/redemption.entity";

/**
 * Points outstanding for the SFA dashboard (Loyalty > Redemption Outstanding), with the same rules as the CRM
 * dashboard's Points card (DashboardService.getOverview):
 *  - earned: every credit, but welcome points only for customers who scanned a QR code (all time)
 *  - redeemed: redemptions that were not rejected / failed
 *  - outstanding: earned - redeemed
 * monthly: each month's earned (scan / welcome / other) and redeemed, and the outstanding balance at its end
 * (all earned - redeemed up to then), months in India time.
 * Customer counts: how many customers earned / redeemed / still hold points (all time), and how many earned /
 * redeemed in the chart months (earnedCustomersPeriod / redeemedCustomersPeriod).
 * slabs: customers with points in their wallet (earned - redeemed > 0) by balance slab, with the points they hold
 * and how many of them never redeemed (noRedemption).
 */
@Injectable()
export class SfaPointsService {
    // outstanding balance slabs: [label, from, to] (to null = and above)
    private static readonly SLABS: [string, number, number | null][] = [
        ["1 to 500", 1, 500],
        ["501 to 1,000", 501, 1000],
        ["1,001 to 2,000", 1001, 2000],
        ["2,001 to 5,000", 2001, 5000],
        ["5,001 to 10,000", 5001, 10000],
        ["Above 10,000", 10001, null],
    ];

    constructor(
        @InjectModel(Customer.name) private customerModel: Model<CustomerDocument>,
        @InjectModel(Transaction.name) private transactionModel: Model<TransactionDocument>,
        @InjectModel(Redemption.name) private redemptionModel: Model<RedemptionDocument>,
    ) { }

    private toNumber(field: string) {
        return { $convert: { input: field, to: "double", onError: 0, onNull: 0 } };
    }

    private typeOf(body: any): string {
        return /^retailer$/i.test(String(body?.type || "")) ? "Retailer" : "Mechanic";
    }

    private slabOf(held: number) {
        return SfaPointsService.SLABS.find(([, from, to]) => held >= from && (to === null || held <= to));
    }

    // the type's customer ids, who ever scanned, and credits / valid redemptions per [month, customer] (with the
    // last date of each), months in India time
    private async load(type: string) {
        const customerIds = await this.customerModel.distinct("_id", { customerType: new RegExp(`^${type}$`, "i") }).exec();
        const month = { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "Asia/Kolkata" } };
        const isScan = { $ne: [{ $ifNull: ["$coupon", ""] }, ""] };
        const isWelcome = { $regexMatch: { input: { $ifNull: ["$pointType", ""] }, regex: /welcome/i } };

        // customers who ever scanned: only their welcome points count as earned
        const scanners = await this.transactionModel.distinct("customerid", {
            customerid: { $in: customerIds }, transactionType: "Cr", coupon: { $nin: ["", null] },
        }).exec();
        const scannerSet = new Set(scanners.map((id: any) => String(id)));

        // [month, customer] credits split by source; per customer so inactive customers' welcome can be left out
        const credits = await this.transactionModel.aggregate([
            { $match: { customerid: { $in: customerIds }, transactionType: "Cr" } },
            { $addFields: { pts: this.toNumber("$points"), isScan, isWelcome } },
            {
                $group: {
                    _id: { month, customer: "$customerid" },
                    scan: { $sum: { $cond: ["$isScan", "$pts", 0] } },
                    welcome: { $sum: { $cond: [{ $and: [{ $not: ["$isScan"] }, "$isWelcome"] }, "$pts", 0] } },
                    other: { $sum: { $cond: [{ $or: ["$isScan", "$isWelcome"] }, 0, "$pts"] } },
                    scans: { $sum: { $cond: ["$isScan", 1, 0] } },
                    last: { $max: "$createdAt" },
                },
            },
        ]).allowDiskUse(true).exec();

        const redemptions = await this.redemptionModel.aggregate([
            { $match: { customerid: { $in: customerIds }, status: { $not: /^\s*(rejected|fail|failed)\s*$/i } } },
            { $group: { _id: { month, customer: "$customerid" }, points: { $sum: this.toNumber("$points") }, count: { $sum: 1 }, last: { $max: "$createdAt" } } },
        ]).allowDiskUse(true).exec();
        return { customerIds, scannerSet, credits, redemptions };
    }

    // { type: "mechanic" | "retailer", months: 12 }
    public async outstanding(body: any): Promise<any> {
        const type = this.typeOf(body);
        const monthsBack = Math.min(36, Math.max(1, Number(body?.months) || 12));
        const { scannerSet, credits, redemptions } = await this.load(type);

        const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
        const key = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        const thisMonth = key(now);
        const start = new Date(now.getFullYear(), now.getMonth() - (monthsBack - 1), 1);
        const firstChartMonth = key(start);

        // per customer: [earned, redeemed] all time, and who earned / redeemed in the chart months
        const perCustomer = new Map<string, number[]>();
        const add = (customer: string, i: number, v: number) => {
            const p = perCustomer.get(customer) || [0, 0];
            p[i] += v;
            perCustomer.set(customer, p);
        };
        const earnedPeriod = new Set<string>();
        const redeemedPeriod = new Set<string>();

        const byMonth: Record<string, any> = {};
        const at = (m: string) => (byMonth[m] = byMonth[m] || { scan: 0, welcome: 0, other: 0, scans: 0, redeemed: 0, redemptions: 0, customers: new Set() });
        let welcomeAll = 0;
        const welcomeCustomers = new Set<string>();
        for (const row of credits) {
            const m = at(row._id.month);
            const customer = String(row._id.customer);
            welcomeAll += row.welcome;
            if (scannerSet.has(customer)) {
                m.welcome += row.welcome;
                if (row.welcome > 0) welcomeCustomers.add(customer);
            }
            m.scan += row.scan;
            m.other += row.other;
            m.scans += row.scans;
            if (row.scans > 0) m.customers.add(customer);
            const counted = row.scan + row.other + (scannerSet.has(customer) ? row.welcome : 0);
            if (counted > 0 && row._id.month <= thisMonth) {
                add(customer, 0, counted);
                if (row._id.month >= firstChartMonth) earnedPeriod.add(customer);
            }
        }
        for (const row of redemptions) {
            const m = at(row._id.month);
            const customer = String(row._id.customer);
            m.redeemed += row.points;
            m.redemptions += row.count;
            if (row.points > 0 && row._id.month <= thisMonth) {
                add(customer, 1, row.points);
                if (row._id.month >= firstChartMonth) redeemedPeriod.add(customer);
            }
        }
        let earnedCustomers = 0;
        let redeemedCustomers = 0;
        let outstandingCustomers = 0;
        const slabs = SfaPointsService.SLABS.map(([label, from, to]) => ({ label, from, to, customers: 0, noRedemption: 0, points: 0 }));
        for (const [e, r] of perCustomer.values()) {
            if (e > 0) earnedCustomers++;
            if (r > 0) redeemedCustomers++;
            const held = Math.round(e - r);
            if (held > 0) {
                outstandingCustomers++;
                const slab = slabs.find((x) => held >= x.from && (x.to === null || held <= x.to));
                slab.customers++;
                slab.points += held;
                if (r <= 0) slab.noRedemption++;
            }
        }

        // running balance over every month, then the last monthsBack (this month included) for the chart
        let balance = 0;
        let opening = 0;
        const totals = { scan: 0, welcome: 0, other: 0, scans: 0, redeemed: 0 };
        for (const m of Object.keys(byMonth).sort()) {
            if (m > thisMonth) continue;
            const v = byMonth[m];
            if (m < firstChartMonth) {
                opening += v.scan + v.welcome + v.other - v.redeemed;
            }
            balance += v.scan + v.welcome + v.other - v.redeemed;
            totals.scan += v.scan;
            totals.welcome += v.welcome;
            totals.other += v.other;
            totals.scans += v.scans;
            totals.redeemed += v.redeemed;
        }

        const monthly = [];
        let running = opening;
        for (let d = new Date(start); key(d) <= thisMonth; d.setMonth(d.getMonth() + 1)) {
            const m = key(d);
            const v = byMonth[m] || { scan: 0, welcome: 0, other: 0, scans: 0, redeemed: 0, redemptions: 0, customers: new Set() };
            const earned = v.scan + v.welcome + v.other;
            running += earned - v.redeemed;
            monthly.push({
                month: m,
                earned: Math.round(earned),
                scan: Math.round(v.scan),
                welcome: Math.round(v.welcome),
                other: Math.round(v.other),
                redeemed: Math.round(v.redeemed),
                redemptions: v.redemptions,
                scans: v.scans,
                active: v.customers.size,
                balance: Math.round(running),
            });
        }

        const earned = totals.scan + totals.welcome + totals.other;
        return {
            type,
            earned: Math.round(earned),
            scan: Math.round(totals.scan),
            welcome: Math.round(totals.welcome),
            welcomeCustomers: welcomeCustomers.size,
            welcomeExcluded: Math.round(welcomeAll - totals.welcome),
            other: Math.round(totals.other),
            redeemed: Math.round(totals.redeemed),
            outstanding: Math.round(balance),
            earnedCustomers,
            redeemedCustomers,
            outstandingCustomers,
            earnedCustomersPeriod: earnedPeriod.size,
            redeemedCustomersPeriod: redeemedPeriod.size,
            slabs,
            opening: Math.round(opening),
            monthly,
        };
    }

    /**
     * { type }: every customer with points in the wallet (earned - redeemed > 0, the same rules as outstanding()),
     * highest balance first: Gro / SFA ids, name, mobile, city, earned, redeemed, balance, slab, redemptions count,
     * last credit and last redemption. For the SFA "Outstanding by Slab" export.
     */
    public async outstandingCustomers(body: any): Promise<any> {
        const type = this.typeOf(body);
        const { scannerSet, credits, redemptions } = await this.load(type);
        const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
        const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
        const later = (a: any, b: any) => (!a || (b && new Date(b) > new Date(a)) ? b || a : a);

        const per = new Map<string, { earned: number; redeemed: number; redemptions: number; lastCredit: any; lastRedeemed: any }>();
        const at = (id: string) => {
            let p = per.get(id);
            if (!p) per.set(id, (p = { earned: 0, redeemed: 0, redemptions: 0, lastCredit: null, lastRedeemed: null }));
            return p;
        };
        for (const row of credits) {
            if (row._id.month > thisMonth) continue;
            const id = String(row._id.customer);
            const counted = row.scan + row.other + (scannerSet.has(id) ? row.welcome : 0);
            if (counted > 0) {
                const p = at(id);
                p.earned += counted;
                p.lastCredit = later(p.lastCredit, row.last);
            }
        }
        for (const row of redemptions) {
            if (row._id.month > thisMonth || !(row.points > 0)) continue;
            const p = at(String(row._id.customer));
            p.redeemed += row.points;
            p.redemptions += row.count;
            p.lastRedeemed = later(p.lastRedeemed, row.last);
        }

        const holders = [...per.entries()].filter(([, p]) => Math.round(p.earned - p.redeemed) > 0);
        const info = new Map<string, any>();
        const ids = holders.map(([id]) => id);
        for (let i = 0; i < ids.length; i += 5000) {
            const docs = await this.customerModel.find({ _id: { $in: ids.slice(i, i + 5000) } })
                .select("sfaCustomerId firmName contactPerson mobile address.city address.state active createdAt").lean().exec();
            for (const d of docs as any[]) info.set(String(d._id), d);
        }

        const customers = holders.map(([id, p]) => {
            const d = info.get(id) || {};
            const balance = Math.round(p.earned - p.redeemed);
            return {
                groCustomerId: id,
                sfaCustomerId: d.sfaCustomerId ?? null,
                firmName: d.firmName || "",
                contactPerson: d.contactPerson || "",
                mobile: d.mobile || "",
                city: d.address?.city || "",
                state: d.address?.state || "",
                active: d.active !== false,
                joinedAt: d.createdAt || null,
                earned: Math.round(p.earned),
                redeemed: Math.round(p.redeemed),
                balance,
                slab: this.slabOf(balance)?.[0] || "",
                redemptions: p.redemptions,
                lastCredit: p.lastCredit,
                lastRedeemed: p.lastRedeemed,
            };
        }).sort((a, b) => b.balance - a.balance);
        return { type, customers };
    }
}
