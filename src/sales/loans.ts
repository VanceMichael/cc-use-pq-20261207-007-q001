import { result } from '../core/model.js';
import type { Command, ConditionReport, Loan, Payment, State } from '../core/model.js';
import { manager, selling, station } from '../core/access.js';
import { check, found, id, only, string, unused, version } from '../core/validate.js';
import { planFor } from '../market/catalogue.js';
import { advance, availableCup } from '../market/stock.js';
import { currentDamageStandard, evaluateCondition } from '../market/damage.js';
import { reportIncident } from '../fulfillment/washing.js';
import { post } from '../finance/ledger.js';

export function issueCup(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['loanId','stationId','cupId','customerRef','paymentId','paymentRef']);
  const vendor=station(state,cmd.actor,id(data.stationId,'经营站'),'vendor');
  const market=found(state.markets,vendor.marketId,'市集');
  selling(market,cmd.at);
  const cup=availableCup(state,id(data.cupId,'杯具'),vendor.id);
  const plan=planFor(state,vendor.marketId,cup.kind);
  check(cup.cycles<plan.washLimit,'cup_cycle_limit','杯具使用次数已经到达上限');
  const loanId=id(data.loanId,'借用');
  unused(state.loans,loanId,'借用');
  const loan: Loan={
    id:loanId,marketId:market.id,vendorId:vendor.id,planId:plan.id,cupId:cup.id,
    customerRef:id(data.customerRef,'顾客收据'),amount:plan.deposit,
    issuedAt:cmd.at,dueAt:market.ends+plan.graceMinutes,status:'open',revision:1
  };
  const standard=currentDamageStandard(state,market.id,cup.kind);
  if(standard) {
    loan.terms={standardId:standard.id,noticeRef:standard.noticeRef,
      rules:standard.rules.map(rule=>({...rule}))};
  }
  const payment=post(state,loan,vendor.id,'deposit',id(data.paymentRef,'收据'),
    id(data.paymentId,'流水'),cmd.at);
  state.loans[loanId]=loan;
  cup.loanId=loan.id;
  advance(cup,'issued');
  return result(loanId,{loan,payment,cup});
}

function openLoan(state: State, cmd: Command) {
  const loan=found(state.loans,id(cmd.data.loanId,'借用'),'借用');
  version(cmd.data.revision,loan.revision);
  check(loan.status==='open','loan_closed','借用已经结清');
  const cup=found(state.cups,loan.cupId,'杯具');
  check(cup.loanId===loan.id && cup.status==='issued','loan_stock_mismatch','借用关联的杯具状态异常',500);
  return {loan,cup};
}

function conditionInput(data: Record<string,unknown>): Record<string,unknown> | undefined {
  if(data.condition!==undefined) return objectLike(data.condition);
  if(Array.isArray(data.parts)) {
    return {conditionId:data.conditionId,parts:data.parts};
  }
  return undefined;
}

function objectLike(value: unknown): Record<string,unknown> {
  check(value!==null && typeof value==='object' && !Array.isArray(value),
    'invalid_record','成色登记须为对象',400);
  return value as Record<string,unknown>;
}

export function returnCup(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['loanId','revision','cupId','stationId','customerRef','refundId','refundRef',
    'condition','conditionId','parts']);
  const at=station(state,cmd.actor,id(data.stationId,'归还站'),'return');
  const {loan,cup}=openLoan(state,cmd);
  check(at.marketId===loan.marketId && cup.id===id(data.cupId,'归还杯具'),
    'wrong_cup','实物须与借用凭证一致');
  check(loan.customerRef===id(data.customerRef,'顾客收据'),'wrong_customer','顾客凭证不匹配');
  check(cmd.at<=loan.dueAt,'late_return','借用已过归还时限，需主管处理');
  const rawCondition=conditionInput(data);
  if(rawCondition===undefined) return fullReturn(state,cmd,loan,cup,at.id);
  return conditionedReturn(state,cmd,loan,cup,at.id,rawCondition);
}

function fullReturn(state: State, cmd: Command, loan: Loan, cup: ReturnedCup, stationId: string) {
  const data=cmd.data;
  const payment=post(state,loan,stationId,'refund',id(data.refundRef,'退款凭证'),
    id(data.refundId,'流水'),cmd.at);
  loan.status='returned';
  loan.returnStation=stationId;
  loan.returnedAt=cmd.at;
  loan.refundId=payment.id;
  loan.revision+=1;
  delete cup.loanId;
  cup.stationId=stationId;
  advance(cup,'dirty');
  return result(loan.id,{loan,cup,payment});
}

type ReturnedCup = State['cups'][string];

function conditionedReturn(
  state: State, cmd: Command, loan: Loan, cup: ReturnedCup, stationId: string,
  raw: Record<string,unknown>
) {
  only(raw,['conditionId','parts']);
  const evaluated=evaluateCondition(loan,raw.parts);
  const conditionId=raw.conditionId===undefined
    ? cmd.id+'-condition' : id(raw.conditionId,'成色登记单');
  unused(state.conditions,conditionId,'成色登记单');
  const withheld=Math.min(evaluated.assessed,loan.amount);
  const firstRefund=loan.amount-withheld;
  let payment: Payment | undefined;
  if(firstRefund>0) {
    check(cmd.data.refundId!==undefined && cmd.data.refundRef!==undefined,
      'refund_missing','无争议退款须登记退款流水与凭证',400);
    payment=post(state,loan,stationId,'refund',
      id(cmd.data.refundRef,'退款凭证'),id(cmd.data.refundId,'流水'),cmd.at,firstRefund);
  }
  const condition: ConditionReport={
    id:conditionId,marketId:loan.marketId,loanId:loan.id,cupId:cup.id,
    stationId,customerRef:loan.customerRef,at:cmd.at,
    standardId:loan.terms!.standardId,standardNoticeRef:loan.terms!.noticeRef,
    parts:evaluated.parts,assessed:evaluated.assessed,withheld,
    refundedAtReturn:firstRefund,disposition:evaluated.disposition,
    state:withheld>0?'held':'settled',revision:1
  };
  loan.status='returned';
  loan.returnStation=stationId;
  loan.returnedAt=cmd.at;
  if(payment) loan.refundId=payment.id;
  loan.conditionId=condition.id;
  loan.revision+=1;
  delete cup.loanId;
  cup.stationId=stationId;
  if(evaluated.disposition==='quarantine') {
    const incident=reportIncident(state,cup.id,stationId,conditionId+'-incident',evaluated.reason,cmd.at);
    condition.incidentId=incident.id;
  } else {
    advance(cup,'dirty');
  }
  state.conditions[condition.id]=condition;
  return result(loan.id,{loan,cup,payment,condition});
}

export function forfeitLoan(state: State, cmd: Command) {
  manager(cmd.actor);
  only(cmd.data,['loanId','revision','paymentId','reference','reason']);
  const {loan,cup}=openLoan(state,cmd);
  check(cmd.at>loan.dueAt,'forfeit_early','归还宽限期尚未到期');
  const reason=string(cmd.data.reason,'处理依据');
  const payment=post(state,loan,loan.vendorId,'forfeit',id(cmd.data.reference,'结清凭证'),
    id(cmd.data.paymentId,'流水'),cmd.at);
  loan.status='forfeited';
  loan.revision+=1;
  delete cup.loanId;
  advance(cup,'retired');
  return result(loan.id,{loan,cup,payment,reason});
}
