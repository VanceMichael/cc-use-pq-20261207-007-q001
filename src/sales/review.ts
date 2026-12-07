import { result } from '../core/model.js';
import type { Actor, Command, ConditionDisposition, ConditionState, Payment, Review, ReviewState, State } from '../core/model.js';
import { manager, station } from '../core/access.js';
import { check, choice, found, id, number, only, string, unused, version } from '../core/validate.js';
import { loanSettlement, post } from '../finance/ledger.js';

export function applyReview(state: State, cmd: Command) {
  const data = cmd.data;
  only(data, ['reviewId', 'loanId', 'revision', 'customerRef', 'reason']);
  const reviewId = id(data.reviewId, '复议单');
  unused(state.reviews, reviewId, '复议单');
  const loan = found(state.loans, id(data.loanId, '借用'), '借用');
  version(data.revision, loan.revision);
  check(loan.status === 'returned', 'loan_not_returned', '只有已经交回的借用才能申请复议');
  check(loan.customerRef === id(data.customerRef, '顾客凭证'), 'wrong_customer', '顾客凭证不匹配');
  check(loan.conditionId, 'no_condition', '该借用没有成色登记，不存在暂扣余额');
  const condition = found(state.conditions, loan.conditionId, '成色登记');
  check(condition.withheld > 0, 'no_hold', '该笔归还没有暂扣金额');
  check(condition.state === 'held', 'review_open', '暂扣余额已在复议流程中或已经裁决');
  const at = found(state.stations, condition.stationId, '归还站');
  station(state, cmd.actor, at.id, 'return');
  const reason = string(data.reason, '复议理由', 300);
  const review: Review = {
    id: reviewId, marketId: loan.marketId, loanId: loan.id, conditionId: condition.id,
    stationId: condition.stationId, customerRef: loan.customerRef, reason,
    state: 'pending', appliedAt: cmd.at, revision: 1
  };
  state.reviews[reviewId] = review;
  condition.reviewId = review.id;
  condition.state = 'reviewing';
  condition.revision += 1;
  loan.revision += 1;
  return result(reviewId, { review, condition, loan });
}

export function decideReview(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  only(data, ['reviewId', 'revision', 'decision', 'reason', 'stationId',
    'upheldCents', 'refundId', 'refundRef', 'deductId', 'deductRef', 'finding']);
  const review = found(state.reviews, id(data.reviewId, '复议单'), '复议单');
  version(data.revision, review.revision);
  check(review.state === 'pending', 'review_decided', '复议单已经裁决');
  const loan = found(state.loans, review.loanId, '借用');
  const condition = found(state.conditions, review.conditionId, '成色登记');
  const decision = choice(data.decision, '复议裁决', ['uphold', 'release', 'partial']);
  const held = condition.withheld;
  let upheld: number;
  if (decision === 'uphold') {
    upheld = held;
  } else if (decision === 'release') {
    upheld = 0;
  } else {
    check(held >= 2, 'partial_hold', '暂扣金额过小，无法部分维持');
    upheld = number(data.upheldCents, '维持暂扣金额', 1, held - 1);
  }
  const released = held - upheld;
  const reason = string(data.reason, '裁决依据', 300);
  const finding = data.finding === undefined ? undefined : string(data.finding, '查明情况', 300);

  let bookingStationId: string | undefined;
  if (released > 0) {
    const booking = station(state, cmd.actor, id(data.stationId, '补退款办理站'), 'return');
    check(booking.marketId === loan.marketId, 'cross_market', '补退款办理站须与押金同一市集');
    bookingStationId = booking.id;
  } else if (data.stationId !== undefined) {
    const booking = station(state, cmd.actor, id(data.stationId, '办理站'), 'return');
    check(booking.marketId === loan.marketId, 'cross_market', '办理站须与押金同一市集');
    bookingStationId = booking.id;
  }

  let deductPayment: Payment | undefined;
  if (upheld > 0) {
    const deductId = data.deductId === undefined
      ? review.id + '-deduct' : id(data.deductId, '扣减流水');
    const deductRef = data.deductRef === undefined
      ? review.id + '-basis' : string(data.deductRef, '扣减凭证', 80);
    deductPayment = post(state, loan, condition.stationId, 'deduct',
      deductRef, deductId, cmd.at, upheld);
  }
  let refundPayment: Payment | undefined;
  if (released > 0) {
    check(data.refundId !== undefined && data.refundRef !== undefined,
      'refund_missing', '追加退款须登记新的退款流水与回单凭证', 400);
    refundPayment = post(state, loan, bookingStationId!, 'refund',
      id(data.refundRef, '追加退款凭证'), id(data.refundId, '追加退款流水'), cmd.at, released);
  }

  review.state = 'decided';
  review.decision = decision;
  review.upheldCents = upheld;
  review.releasedCents = released;
  review.decidedAt = cmd.at;
  review.revision += 1;
  review.finding = finding ?? reason;
  if (bookingStationId !== undefined) review.bookingStationId = bookingStationId;
  if (deductPayment?.id !== undefined) review.deductPaymentId = deductPayment.id;
  if (refundPayment?.id !== undefined) review.refundPaymentId = refundPayment.id;
  condition.state = 'settled';
  condition.revision += 1;
  loan.revision += 1;
  return result(review.id, {
    review, condition, loan, refundPayment, deductPayment,
    settlement: loanSettlement(state, loan.id)
  });
}

function loanAccess(state: State, who: Actor, loanId: string, customerRef: string) {
  const loan = found(state.loans, loanId, '借用');
  check(who.role === 'manager' || loan.customerRef === customerRef,
    'wrong_customer', '顾客凭证不匹配', 403);
  if (who.role !== 'manager') {
    const at = station(state, who, who.scope);
    check(at.marketId === loan.marketId &&
      (at.kind === 'return' || at.id === loan.vendorId),
      'forbidden', '本站无权查询该笔押金', 403);
  }
  return loan;
}

export function loanSettlementDesk(state: State, who: Actor, loanId: string, customerRef: string) {
  const loan = loanAccess(state, who, loanId, customerRef);
  const condition = loan.conditionId ? found(state.conditions, loan.conditionId, '成色登记') : undefined;
  const review = condition?.reviewId ? found(state.reviews, condition.reviewId, '复议单') : undefined;
  return {
    loan,
    condition: condition ?? null,
    review: review ?? null,
    settlement: loanSettlement(state, loan.id),
    payments: loanSettlement(state, loan.id).payments.map(({ id, kind, amount, at, stationId, reference }) =>
      ({ id, kind, amount, at, stationId, reference }))
  };
}

export interface ReturnDeskPhysical {
  cupId: string;
  kind: string;
  status: string;
  cycles: number;
  revision: number;
  disposition: ConditionDisposition;
  conditionId: string | null;
  conditionState: ConditionState | null;
  withheld: number;
  incidentId: string | null;
  incidentReason: string | null;
}
export interface ReturnDeskMoney {
  conditionId: string;
  loanId: string;
  cupId: string;
  customerRef: string;
  registeredAt: number;
  assessed: number;
  withheld: number;
  refundedAtReturn: number;
  state: ConditionState;
  review: { reviewId: string; state: ReviewState; reason: string; appliedAt: number; revision: number } | null;
  cup: { stationId: string; status: string; transferId: string | null };
  physicalPending: boolean;
  kind: 'physical-and-money' | 'money-only';
}
export interface ReturnDesk {
  stationId: string;
  clock: number;
  counts: { physical: number; money: number; moneyAmount: number };
  physical: ReturnDeskPhysical[];
  money: ReturnDeskMoney[];
}

export function returnDesk(state: State, who: Actor, stationId: string): ReturnDesk {
  const at = station(state, who, stationId, 'return');
  const conditions = Object.values(state.conditions)
    .filter(c => c.stationId === at.id)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const conditionByCup = new Map(conditions.map(c => [c.cupId, c]));
  const physical: ReturnDeskPhysical[] = Object.values(state.cups)
    .filter(cup => cup.stationId === at.id && !cup.transferId &&
      (cup.status === 'dirty' || cup.status === 'quarantine'))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(cup => {
      const condition = conditionByCup.get(cup.id);
      const incident = Object.values(state.incidents)
        .find(x => x.cupId === cup.id && x.state === 'open');
      return {
        cupId: cup.id, kind: cup.kind, status: cup.status, cycles: cup.cycles, revision: cup.revision,
        disposition: cup.status === 'quarantine' ? 'quarantine' : 'wash',
        conditionId: condition?.id ?? null,
        conditionState: condition?.state ?? null,
        withheld: condition?.withheld ?? 0,
        incidentId: incident?.id ?? null,
        incidentReason: incident?.reason ?? null
      };
    });
  const money: ReturnDeskMoney[] = conditions.filter(c => c.state !== 'settled').map(c => {
    const cup = found(state.cups, c.cupId, '杯具');
    const review = c.reviewId ? found(state.reviews, c.reviewId, '复议单') : undefined;
    const physicalPending = cup.stationId === at.id && !cup.transferId &&
      (cup.status === 'dirty' || cup.status === 'quarantine');
    return {
      conditionId: c.id, loanId: c.loanId, cupId: c.cupId, customerRef: c.customerRef,
      registeredAt: c.at, assessed: c.assessed, withheld: c.withheld,
      refundedAtReturn: c.refundedAtReturn, state: c.state,
      review: review ? {
        reviewId: review.id, state: review.state, reason: review.reason,
        appliedAt: review.appliedAt, revision: review.revision
      } : null,
      cup: { stationId: cup.stationId, status: cup.status, transferId: cup.transferId ?? null },
      physicalPending,
      kind: physicalPending ? 'physical-and-money' as const : 'money-only' as const
    };
  }).sort((a, b) => a.registeredAt - b.registeredAt || a.conditionId.localeCompare(b.conditionId));
  return {
    stationId: at.id, clock: state.clock,
    counts: {
      physical: physical.length,
      money: money.length,
      moneyAmount: money.reduce((sum, row) => sum + row.withheld, 0)
    },
    physical, money
  };
}

export function reviewBoard(state: State, who: Actor, marketId: string) {
  manager(who);
  found(state.markets, marketId, '市集');
  const reviews = Object.values(state.reviews)
    .filter(r => r.marketId === marketId)
    .sort((a, b) => a.appliedAt - b.appliedAt || a.id.localeCompare(b.id));
  const entries = reviews.map(review => {
    const loan = found(state.loans, review.loanId, '借用');
    const condition = found(state.conditions, review.conditionId, '成色登记');
    const deposit = Object.values(state.payments)
      .find(p => p.loanId === loan.id && p.kind === 'deposit');
    const cup = found(state.cups, loan.cupId, '杯具');
    return {
      review,
      loan: { id: loan.id, customerRef: loan.customerRef, amount: loan.amount,
        vendorId: loan.vendorId, returnStation: loan.returnStation, returnedAt: loan.returnedAt },
      deposit: deposit ? { paymentId: deposit.id, reference: deposit.reference,
        stationId: deposit.stationId, amount: deposit.amount, at: deposit.at } : null,
      condition: {
        id: condition.id, standardId: condition.standardId, noticeRef: condition.standardNoticeRef,
        parts: condition.parts, assessed: condition.assessed, withheld: condition.withheld,
        refundedAtReturn: condition.refundedAtReturn, at: condition.at, state: condition.state
      },
      cup: { id: cup.id, status: cup.status, stationId: cup.stationId,
        transferId: cup.transferId ?? null, revision: cup.revision },
      settlement: loanSettlement(state, loan.id)
    };
  });
  const pendingHolds = Object.values(state.conditions)
    .filter(c => c.marketId === marketId && c.state !== 'settled' && !c.reviewId)
    .map(c => ({ conditionId: c.id, loanId: c.loanId, stationId: c.stationId,
      customerRef: c.customerRef, withheld: c.withheld, at: c.at }));
  return {
    marketId, clock: state.clock,
    pendingReviews: reviews.filter(r => r.state === 'pending').length,
    pendingHolds,
    reviews: entries
  };
}

export function depositLedger(state: State, who: Actor, marketId: string) {
  const market = found(state.markets, marketId, '市集');
  if (who.role !== 'manager') {
    const at = station(state, who, who.scope);
    check(at.marketId === market.id && at.kind === 'return',
      'forbidden', '仅归还站经办人或主管可核对押金总账', 403);
  }
  const loans = Object.values(state.loans)
    .filter(loan => loan.marketId === marketId)
    .sort((a, b) => a.id.localeCompare(b.id));
  const rows = loans.map(loan => {
    const settlement = loanSettlement(state, loan.id);
    const condition = loan.conditionId ? found(state.conditions, loan.conditionId, '成色登记') : null;
    const review = condition?.reviewId ? found(state.reviews, condition.reviewId, '复议单') : null;
    return {
      loanId: loan.id, cupId: loan.cupId, customerRef: loan.customerRef,
      status: loan.status, amount: loan.amount,
      deposit: settlement.deposit?.amount ?? 0,
      refunded: settlement.refunded, deducted: settlement.deducted,
      forfeited: settlement.forfeited, outstanding: settlement.remaining,
      balanced: settlement.complete,
      conditionState: condition?.state ?? null,
      reviewState: review?.state ?? null
    };
  });
  const totals = rows.reduce((sum, row) => ({
    amount: sum.amount + row.amount,
    deposit: sum.deposit + row.deposit,
    refunded: sum.refunded + row.refunded,
    deducted: sum.deducted + row.deducted,
    forfeited: sum.forfeited + row.forfeited,
    outstanding: sum.outstanding + row.outstanding
  }), { amount: 0, deposit: 0, refunded: 0, deducted: 0, forfeited: 0, outstanding: 0 });
  return {
    marketId, clock: state.clock, totalLoans: rows.length,
    allBalanced: rows.every(row => row.balanced), totals, rows
  };
}
