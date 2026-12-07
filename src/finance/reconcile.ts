import type { Actor, Cup, Loan, State } from '../core/model.js';
import { manager } from '../core/access.js';
import { found } from '../core/validate.js';
import { depositPosition, aggregate, loanSettlement } from './ledger.js';

interface Finding {
  object: string;
  rule: string;
  message: string;
}
type Report = (object: string, rule: string, message: string) => void;

function checkLoan(state: State, loan: Loan, report: Report) {
  const cup=state.cups[loan.cupId];
  const vendor=state.stations[loan.vendorId];
  const plan=state.plans[loan.planId];
  if (!cup || !vendor || !plan || cup.marketId!==loan.marketId ||
    vendor.marketId!==loan.marketId || plan.marketId!==loan.marketId || cup.kind!==plan.kind) {
    report(loan.id,'loan_relation','借用缺少同市集杯具、柜台或规则');
    return;
  }
  const rows=Object.values(state.payments).filter(x=>x.loanId===loan.id);
  const deposits=rows.filter(x=>x.kind==='deposit');
  if (deposits.length!==1 || deposits[0].amount!==loan.amount ||
    deposits[0].stationId!==vendor.id) {
    report(loan.id,'loan_deposit','押金与借用约定不符');
  }
  const settlement=loanSettlement(state,loan.id);
  if (loan.status==='open') {
    if (rows.some(x=>x.kind!=='deposit') || cup.loanId!==loan.id || cup.status!=='issued') {
      report(loan.id,'open_loan','未结借用与实物及收退流水不一致');
    }
    return;
  }
  if (loan.status==='forfeited') {
    const forfeits=rows.filter(x=>x.kind==='forfeit');
    if (forfeits.length!==1 || forfeits[0].amount!==loan.amount ||
      settlement.accounted!==loan.amount) {
      report(loan.id,'loan_ending','已没收借用缺少相符的结清流水');
    }
    return;
  }
  if (rows.some(x=>x.kind==='forfeit')) {
    report(loan.id,'loan_ending','已归还借用不应登记没收流水');
  }
  if (loan.refundId) {
    const primary=state.payments[loan.refundId];
    const condition=loan.conditionId ? state.conditions[loan.conditionId] : undefined;
    const expectedAmount=condition ? condition.refundedAtReturn : loan.amount;
    if (!primary || primary.kind!=='refund' || primary.amount!==expectedAmount ||
      primary.stationId!==loan.returnStation || primary.at!==loan.returnedAt) {
      report(loan.id,'refund_relation','首笔退押凭证与归还地点、时间或金额不符');
    }
  }
  if (!loan.conditionId) {
    if (settlement.accounted!==loan.amount) {
      report(loan.id,'loan_ending','已归还借用缺少与押金相符的全额退押流水');
    }
    return;
  }
  const condition=state.conditions[loan.conditionId];
  if (!condition || condition.loanId!==loan.id || condition.cupId!==loan.cupId ||
    condition.marketId!==loan.marketId) {
    report(loan.id,'condition_relation','成色登记与借用或杯具不对应');
    return;
  }
  if (condition.refundedAtReturn+condition.withheld!==loan.amount ||
    condition.withheld!==Math.min(condition.assessed,loan.amount)) {
    report(condition.id,'condition_totals','成色登记的退款与暂扣合计不等于押金');
  }
  if (condition.state==='settled') {
    if (settlement.accounted!==loan.amount) {
      report(loan.id,'loan_ending','复议结清后退款与扣减合计仍不等于押金');
    }
  } else if (settlement.refunded!==condition.refundedAtReturn || settlement.deducted!==0) {
    report(condition.id,'condition_money','复议未裁决却出现追加退款或扣减流水');
  }
  if (condition.reviewId) {
    const review=state.reviews[condition.reviewId];
    if (!review || review.conditionId!==condition.id || review.loanId!==loan.id) {
      report(condition.id,'review_relation','复议单与成色登记不对应');
    } else if (condition.state==='settled') {
      const parts=(review.upheldCents??-1)+(review.releasedCents??-1);
      if (review.state!=='decided' || parts!==condition.withheld) {
        report(review.id,'review_settlement','复议裁决金额与暂扣余额不闭合');
      }
    } else if (review.state!=='pending') {
      report(review.id,'review_relation','复议状态与成色登记不一致');
    }
  } else if (!(condition.state==='held' && condition.withheld>0) &&
           !(condition.state==='settled' && condition.withheld===0)) {
    report(condition.id,'condition_state','成色登记状态与暂扣余额不一致');
  }
}

function checkCup(state: State, cup: Cup, report: Report) {
  const at=state.stations[cup.stationId];
  if(!at || at.marketId!==cup.marketId) {
    report(cup.id,'cup_station','杯具所在站点缺失或跨市集');
  }
  if(cup.status==='issued') {
    const loan=cup.loanId?state.loans[cup.loanId]:undefined;
    if(!loan || loan.status!=='open' || loan.cupId!==cup.id) {
      report(cup.id,'issued_relation','已发放杯具缺少有效借用');
    }
  }else if(cup.loanId) {
    report(cup.id,'loan_residue','非发放状态仍关联借用');
  }
  if(cup.transferId) {
    const transfer=state.transfers[cup.transferId];
    if(!transfer || transfer.status!=='pending' || transfer.source!==cup.stationId ||
      !transfer.items.includes(cup.id) || !['clean','dirty'].includes(cup.status)) {
      report(cup.id,'transfer_relation','调拨状态及杯具不对应');
    }
  }
  if(cup.status==='washing') {
    const batch=cup.batchId?state.washes[cup.batchId]:undefined;
    if(!batch || batch.status!=='washing' || !batch.items.includes(cup.id) || batch.stationId!==cup.stationId) {
      report(cup.id,'wash_relation','洗涤状态缺少有效洗涤批');
    }
  }else if(cup.batchId) {
    report(cup.id,'wash_residue','非洗涤状态仍绑定洗涤批');
  }
  const incidents=Object.values(state.incidents).filter(x=>x.cupId===cup.id && x.state==='open');
  if(incidents.length!==(cup.status==='quarantine'?1:0)) {
    report(cup.id,'incident_relation','隔离状态与待处理事项不对应');
  }
  const used=Object.values(state.washes).filter(x=>x.status==='complete' && x.items.includes(cup.id)).length;
  if(used!==cup.cycles) {
    report(cup.id,'cycles','洗涤循环数与已结束洗涤批不符');
  }
}

function checkPayments(state: State, marketId: string, report: Report) {
  const payments=Object.values(state.payments).filter(x=>x.marketId===marketId);
  const references=new Set<string>();
  for (const row of payments) {
    if(references.has(row.reference)) {
      report(row.id,'duplicate_reference','同一市集存在重复收退凭证');
    }
    references.add(row.reference);
    if(state.loans[row.loanId]?.marketId!==marketId || state.stations[row.stationId]?.marketId!==marketId) {
      report(row.id,'payment_relation','支付流水关联不存在或跨市集');
    }
  }
  const closings=Object.values(state.closings).filter(x=>x.marketId===marketId);
  const seen=new Set<string>();
  for(const closing of closings) {
    const rows=[];
    for(const key of closing.payments) {
      if(seen.has(key)) {
        report(closing.id,'closing_duplicate','流水已用于其他签账');
      }
      seen.add(key);
      const row=state.payments[key];
      if(!row || row.stationId!==closing.stationId || row.at<closing.from || row.at>=closing.until) {
        report(closing.id,'closing_payment','流水与签账站点或区间不一致');
      }else{
        rows.push(row);
      }
    }
    const sums=aggregate(rows);
    if(sums.deposits!==closing.deposits || sums.refunds!==closing.refunds || sums.forfeits!==closing.forfeits ||
      sums.deductions!==(closing.deductions??0) ||
      closing.counted-sums.cashNet!==closing.variance) {
      report(closing.id,'closing_totals','签账结果不匹配收退凭证');
    }
  }
}

export function reconcile(state: State, actor: Actor, marketId: string) {
  manager(actor);
  found(state.markets,marketId,'市集');
  const findings: Finding[]=[];
  const report: Report=(object,rule,message)=>findings.push({object,rule,message});
  for(const cup of Object.values(state.cups)) {
    if(cup.marketId===marketId) checkCup(state,cup,report);
  }
  for(const loan of Object.values(state.loans)) {
    if(loan.marketId===marketId) checkLoan(state,loan,report);
  }
  for(const transfer of Object.values(state.transfers)) {
    if(transfer.marketId===marketId && transfer.status==='pending') {
      for(const item of transfer.items) {
        if(state.cups[item]?.transferId!==transfer.id) report(transfer.id,'transfer_missing','调拨缺少杯具 '+item);
      }
    }
  }
  for(const batch of Object.values(state.washes)) {
    if(batch.marketId!==marketId) continue;
    if(batch.status==='washing' && batch.items.some(key=>state.cups[key]?.batchId!==batch.id)) {
      report(batch.id,'wash_missing','洗涤批与杯具不一致');
    }
    if(batch.status==='complete' &&
      (batch.items.length!==batch.outcomes.length || new Set(batch.outcomes.map(x=>x.cupId)).size!==batch.items.length ||
        batch.outcomes.some(x=>!batch.items.includes(x.cupId)))) {
      report(batch.id,'wash_outcomes','已结批的验收记录不完整');
    }
  }
  checkPayments(state,marketId,report);
  const held=Object.values(state.loans).filter(x=>x.marketId===marketId).reduce((sum,loan)=>{
    if (loan.status==='open') return sum+loan.amount;
    if (loan.status==='returned' && loan.conditionId) {
      const condition=state.conditions[loan.conditionId];
      if (condition && condition.state!=='settled') return sum+condition.withheld;
    }
    return sum;
  },0);
  const ledger=depositPosition(state,marketId);
  if(held!==ledger.liability) report(marketId,'liability','在借与待复议押金和账本余额不一致');
  return {marketId,consistent:findings.length===0,held,ledger,findings};
}
