import type { MerchantBill } from '../finance/merchant.js';
import type { Recall } from '../fulfillment/recall.js';
import type { Product, Lot } from '../sales/catalogue.js';
import type { Order } from '../sales/orders.js';
export type Role = 'manager' | 'vendor' | 'return-desk' | 'wash-desk';
export interface Actor {
  id: string;
  role: Role;
  scope: string;
}
export interface Market {
  id: string;
  name: string;
  starts: number;
  ends: number;
  status: 'planned' | 'open' | 'closed';
}
export interface Station {
  id: string;
  marketId: string;
  kind: 'vendor' | 'return' | 'wash';
  name: string;
  operator: string;
  active: boolean;
}
export interface Plan {
  id: string;
  marketId: string;
  kind: string;
  deposit: number;
  graceMinutes: number;
  washLimit: number;
  currency: 'CNY';
}
export type CupStatus = 'clean' | 'issued' | 'dirty' | 'washing' | 'quarantine' | 'retired';
export interface Cup {
  id: string;
  marketId: string;
  kind: string;
  status: CupStatus;
  stationId: string;
  revision: number;
  cycles: number;
  loanId?: string;
  transferId?: string;
  batchId?: string;
}
export type CupPart = 'rim' | 'lid' | 'body';
export const CUP_PARTS: readonly CupPart[] = ['rim', 'lid', 'body'];
export const PART_LABELS: Record<CupPart, string> = { rim: '杯口', lid: '杯盖', body: '杯身' };
export type ConditionDisposition = 'wash' | 'quarantine';
export type ConditionState = 'held' | 'reviewing' | 'settled';
export type ReviewState = 'pending' | 'decided';
export type ReviewDecision = 'uphold' | 'release' | 'partial';

export interface DamageRule {
  part: CupPart;
  grade: string;
  deduction: number;
  quarantine: boolean;
}
export interface DamageStandard {
  id: string;
  marketId: string;
  kind: string;
  noticeRef: string;
  rules: DamageRule[];
  publishedAt: number;
  revision: number;
}
export interface ConditionPart {
  part: CupPart;
  grade: string;
  note?: string;
  deduction: number;
  quarantine: boolean;
}
export interface ConditionReport {
  id: string;
  marketId: string;
  loanId: string;
  cupId: string;
  stationId: string;
  customerRef: string;
  at: number;
  standardId: string;
  standardNoticeRef: string;
  parts: ConditionPart[];
  assessed: number;
  withheld: number;
  refundedAtReturn: number;
  disposition: ConditionDisposition;
  incidentId?: string;
  reviewId?: string;
  state: ConditionState;
  revision: number;
}
export interface Review {
  id: string;
  marketId: string;
  loanId: string;
  conditionId: string;
  stationId: string;
  customerRef: string;
  reason: string;
  state: ReviewState;
  appliedAt: number;
  revision: number;
  decidedAt?: number;
  decision?: ReviewDecision;
  upheldCents?: number;
  releasedCents?: number;
  bookingStationId?: string;
  refundPaymentId?: string;
  deductPaymentId?: string;
  finding?: string;
}
export interface LoanTerms {
  standardId: string;
  noticeRef: string;
  rules: DamageRule[];
}
export interface Loan {
  id: string;
  marketId: string;
  vendorId: string;
  planId: string;
  cupId: string;
  customerRef: string;
  amount: number;
  issuedAt: number;
  dueAt: number;
  status: 'open' | 'returned' | 'forfeited';
  revision: number;
  returnStation?: string;
  returnedAt?: number;
  refundId?: string;
  conditionId?: string;
  terms?: LoanTerms;
}
export interface Payment {
  id: string;
  marketId: string;
  loanId: string;
  stationId: string;
  amount: number;
  at: number;
  kind: 'deposit' | 'refund' | 'forfeit' | 'deduct';
  reference: string;
}
export interface Transfer {
  id: string;
  marketId: string;
  source: string;
  target: string;
  items: string[];
  status: 'pending' | 'received' | 'cancelled';
  createdAt: number;
  completedAt?: number;
  revision: number;
}
export interface WashBatch {
  id: string;
  marketId: string;
  stationId: string;
  items: string[];
  startedAt: number;
  finishedAt?: number;
  status: 'washing' | 'complete';
  outcomes: Array<{ cupId: string; result: 'clean' | 'quarantine'; reason?: string }>;
  revision: number;
}
export interface Incident {
  id: string;
  marketId: string;
  cupId: string;
  stationId: string;
  reason: string;
  state: 'open' | 'resolved';
  reportedAt: number;
  resolvedAt?: number;
  outcome?: 'repair' | 'retire';
  revision: number;
}
export interface Closing {
  id: string;
  stationId: string;
  marketId: string;
  from: number;
  until: number;
  deposits: number;
  refunds: number;
  forfeits: number;
  deductions: number;
  counted: number;
  variance: number;
  payments: string[];
  signedAt: number;
}
export interface State {
  markets: Record<string,Market>;
  stations: Record<string,Station>;
  plans: Record<string,Plan>;
  cups: Record<string,Cup>;
  loans: Record<string,Loan>;
  payments: Record<string,Payment>;
  damageStandards: Record<string,DamageStandard>;
  conditions: Record<string,ConditionReport>;
  reviews: Record<string,Review>;
  transfers: Record<string,Transfer>;
  washes: Record<string,WashBatch>;
  incidents: Record<string,Incident>;
  closings: Record<string,Closing>;
  products: Record<string,Product>;
  lots: Record<string,Lot>;
  orders: Record<string,Order>;
  merchantBills: Record<string,MerchantBill>;
  marketRates: Record<string,number>;
  recalls: Record<string,Recall>;
  clock: number;
}
export function empty(): State {
  return {
    markets: {},
    stations: {},
    plans: {},
    cups: {},
    loans: {},
    payments: {},
    damageStandards: {},
    conditions: {},
    reviews: {},
    transfers: {},
    washes: {},
    incidents: {},
    closings: {},
    products: {},
    lots: {},
    orders: {},
    merchantBills: {},
    marketRates: {},
    recalls: {},
    clock: 0
  };
}
export interface Command {
  id: string;
  actor: Actor;
  at: number;
  action: string;
  data: Record<string, unknown>;
}
export interface Result<T = unknown> {
  subject: string;
  value: T;
}
export function result<T>(subject: string, value: T): Result<T> {
  return { subject, value };
}
export interface Receipt {
  id: string;
  sequence: number;
  subject: string;
  action: string;
  actor: string;
  at: number;
  value: unknown;
}
