import type { Loan, Payment, State } from '../core/model.js';
import { check, found, unused } from '../core/validate.js';

export function post(
  state: State, loan: Loan, stationId: string, kind: Payment['kind'],
  reference: string, transactionId: string, at: number, cents?: number
): Payment {
  unused(state.payments,transactionId,'流水');
  check(!Object.values(state.orders).some(row=>row.saleRef===reference||row.refundRef===reference),
    'reference_reused','该凭证已经用于商品款');
  check(!Object.values(state.payments).some(row=>row.reference===reference),
    'reference_reused','同一收退凭证已经登记');
  const previous=Object.values(state.payments).filter(row=>row.loanId===loan.id);
  const amount=cents??loan.amount;
  if (kind==='deposit') {
    check(amount===loan.amount && previous.length===0 && stationId===loan.vendorId,
      'deposit_state','借用已经收取押金或站点不匹配');
  } else if (kind==='forfeit') {
    check(previous.length===1 && previous[0].kind==='deposit' && previous[0].amount===loan.amount,
      'refund_state','借用没有可结清的押金');
    check(amount===loan.amount,'forfeit_amount','没收金额须与押金一致');
  } else {
    const deposit=previous.find(row=>row.kind==='deposit');
    check(deposit && deposit.amount===loan.amount,'refund_state','借用没有可结清的押金');
    const used=previous.filter(row=>row.kind==='refund'||row.kind==='deduct')
      .reduce((sum,row)=>sum+row.amount,0);
    check(used+amount<=loan.amount,'refund_over_limit','退补与扣减合计超过押金，不能重复支付');
    check(amount>0,'invalid_amount','金额须为正整数');
  }
  const value={
    id:transactionId,marketId:loan.marketId,loanId:loan.id,stationId,
    amount,at,kind,reference
  };
  state.payments[transactionId]=value;
  return value;
}

export function signedCash(row: Payment): number {
  switch (row.kind) {
    case 'deposit': return row.amount;
    case 'refund': return -row.amount;
    case 'forfeit': return 0;
    case 'deduct': return 0;
  }
}

export interface LoanSettlement {
  loanId: string;
  amount: number;
  deposit: Payment | undefined;
  refunded: number;
  deducted: number;
  forfeited: number;
  accounted: number;
  remaining: number;
  complete: boolean;
  payments: Payment[];
}

export function loanSettlement(state: State, loanId: string): LoanSettlement {
  const loan=found(state.loans,loanId,'借用');
  const payments=Object.values(state.payments)
    .filter(row=>row.loanId===loanId)
    .sort((a,b)=>a.at-b.at || a.id.localeCompare(b.id));
  const deposit=payments.find(row=>row.kind==='deposit');
  const refunded=payments.filter(row=>row.kind==='refund').reduce((sum,row)=>sum+row.amount,0);
  const deducted=payments.filter(row=>row.kind==='deduct').reduce((sum,row)=>sum+row.amount,0);
  const forfeited=payments.filter(row=>row.kind==='forfeit').reduce((sum,row)=>sum+row.amount,0);
  const accounted=refunded+deducted+forfeited;
  const remaining=loan.amount-accounted;
  return {loanId,amount:loan.amount,deposit,refunded,deducted,forfeited,accounted,
    remaining,complete:remaining===0,payments};
}

export function depositPosition(state: State, marketId: string) {
  found(state.markets,marketId,'市集');
  const rows=Object.values(state.payments).filter(x=>x.marketId===marketId);
  let deposits=0;
  let refunds=0;
  let forfeits=0;
  let deductions=0;
  for (const row of rows) {
    if (row.kind==='deposit') {
      deposits+=row.amount;
    } else if (row.kind==='refund') {
      refunds+=row.amount;
    } else if (row.kind==='forfeit') {
      forfeits+=row.amount;
    } else {
      deductions+=row.amount;
    }
  }
  return { marketId,deposits,refunds,forfeits,deductions,
    cashNet:deposits-refunds,liability:deposits-refunds-forfeits-deductions };
}

export function unclosedPayments(state: State, stationId: string, from: number, until: number) {
  const closed=new Set(Object.values(state.closings).flatMap(x=>x.payments));
  return Object.values(state.payments).filter(row=>row.stationId===stationId &&
    row.at>=from && row.at<until && !closed.has(row.id))
    .sort((a,b)=>a.at-b.at || a.id.localeCompare(b.id));
}

export function aggregate(rows: Payment[]) {
  const value={deposits:0,refunds:0,forfeits:0,deductions:0,cashNet:0};
  for(const row of rows) {
    if(row.kind==='deposit') value.deposits+=row.amount;
    if(row.kind==='refund') value.refunds+=row.amount;
    if(row.kind==='forfeit') value.forfeits+=row.amount;
    if(row.kind==='deduct') value.deductions+=row.amount;
    value.cashNet+=signedCash(row);
  }
  return value;
}
