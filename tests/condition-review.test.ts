import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { setup, products, drink, refund, chief, vendor, returns, wash } from './setup.js';
import type { Actor } from '../src/core/model.js';
import { Store } from '../src/core/store.js';
import { Service } from '../src/service.js';
import { returnDesk, reviewBoard, loanSettlementDesk, depositLedger } from '../src/sales/review.js';
import { loanStatus } from '../src/market/queries.js';
import { washDesk } from '../src/fulfillment/queue.js';
import { reconcile } from '../src/finance/reconcile.js';
import { cupTimeline } from '../src/market/audit-item.js';
import { Accounts } from '../src/http/accounts.js';
import { server } from '../src/http/server.js';

const returnsB: Actor = { id: 'return-b-staff', scope: 'return-b', role: 'return-desk' };

function standardData(standardId = 'std-mug') {
  return {
    standardId, marketId: 'market', kind: 'mug', noticeRef: 'notice-mug-2026-01',
    rules: [
      { part: 'rim', grade: 'intact', deduction: 0, quarantine: false },
      { part: 'rim', grade: 'chip', deduction: 100, quarantine: false },
      { part: 'rim', grade: 'crack', deduction: 200, quarantine: true },
      { part: 'rim', grade: 'broken', deduction: 500, quarantine: true },
      { part: 'lid', grade: 'intact', deduction: 0, quarantine: false },
      { part: 'lid', grade: 'wear', deduction: 50, quarantine: false },
      { part: 'lid', grade: 'broken', deduction: 300, quarantine: true },
      { part: 'body', grade: 'intact', deduction: 0, quarantine: false },
      { part: 'body', grade: 'scratch', deduction: 50, quarantine: false },
      { part: 'body', grade: 'dent', deduction: 100, quarantine: false },
      { part: 'body', grade: 'crack', deduction: 400, quarantine: true }
    ]
  };
}

const intactParts = [
  { part: 'rim' as const, grade: 'intact' },
  { part: 'lid' as const, grade: 'intact' },
  { part: 'body' as const, grade: 'intact' }
];

function conditionReturn(orderId: string, cupId: string, parts: unknown, extra: Record<string, unknown> = {}) {
  return {
    loanId: 'loan-' + orderId, revision: 1, cupId, stationId: 'return-a',
    customerRef: 'customer-' + orderId, conditionId: 'cond-' + orderId,
    condition: { conditionId: 'cond-' + orderId, parts },
    refundId: 'refund-' + orderId + '-1', refundRef: 'return-' + orderId + '-1',
    ...extra
  };
}

test('归还按杯口杯盖杯身登记成色，只按借用前告知标准暂扣并先退无争议余额', t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('add-damage-standard', standardData(), 5, chief);
  h.send('pay-order', drink('a'), 11, vendor);
  h.send('collect-order', { orderId: 'a', revision: 1, customerRef: 'customer-a' }, 12, vendor);
  const receipt = h.send('return-cup', conditionReturn('a', 'cup-a', [
    { part: 'rim', grade: 'chip' }, intactParts[1], intactParts[2]
  ]), 20, returns);
  const value = receipt.value as {
    loan: { revision: number }; payment: { amount: number };
    condition: { withheld: number; refundedAtReturn: number; state: string; disposition: string };
  };
  assert.equal(value.loan.revision, 2);
  assert.equal(value.payment.amount, 400);
  assert.equal(value.condition.withheld, 100);
  assert.equal(value.condition.refundedAtReturn, 400);
  assert.equal(value.condition.state, 'held');
  assert.equal(value.condition.disposition, 'wash');
  const state = h.store.snapshot();
  assert.equal(state.payments['dep-a'].amount, 500);
  assert.equal(state.payments['refund-a-1'].amount, 400);
  assert.equal(state.payments['refund-a-1'].stationId, 'return-a');
  assert.equal(state.loans['loan-a'].conditionId, 'cond-a');
  assert.equal(state.loans['loan-a'].terms?.standardId, 'std-mug');
  assert.equal(state.cups['cup-a'].status, 'dirty');
  assert.equal(state.cups['cup-a'].stationId, 'return-a');
  assert.equal(reconcile(state, chief, 'market').consistent, true);
  const desk = returnDesk(state, returns, 'return-a');
  assert.equal(desk.counts.physical, 1);
  assert.equal(desk.counts.money, 1);
  assert.equal(desk.counts.moneyAmount, 100);
  assert.equal(desk.physical[0].cupId, 'cup-a');
  assert.equal(desk.money[0].kind, 'physical-and-money');
  const settlement = loanSettlementDesk(state, chief, 'loan-a', 'customer-a').settlement;
  assert.deepEqual([settlement.amount, settlement.refunded, settlement.deducted, settlement.remaining],
    [500, 400, 0, 100]);
  assert.equal(settlement.complete, false);
  assert.equal(loanStatus(state, returns, 'loan-a', 'customer-a').settlement.accounted, 400);
});

test('标准缺失、等级越界和部位不全都拒绝且整体回滚，旧版整笔退押保持可用', t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('pay-order', drink('n', 'cup-b'), 11, vendor);
  const before = h.store.snapshot();
  assert.throws(() => h.send('return-cup', conditionReturn('n', 'cup-b', [
    { part: 'rim', grade: 'crack' }, intactParts[1], intactParts[2]
  ]), 20, returns), { code: 'damage_standard_missing' });
  assert.deepEqual(h.store.snapshot(), before);
  h.send('return-cup', refund('n', 'cup-b'), 20, returns);
  const state = h.store.snapshot();
  assert.equal(state.payments['refund-n'].amount, 500);
  assert.equal(state.conditions['cond-n'], undefined);
  assert.equal(reconcile(state, chief, 'market').consistent, true);

  const h2 = setup(':memory:', 4);
  t.after(() => h2.store.close());
  products(h2);
  h2.send('add-damage-standard', standardData(), 5, chief);
  assert.throws(() => h2.send('add-damage-standard', standardData(), 6, chief),
    { code: 'duplicate_id' });
  const badRules = standardData('std-missing').rules.filter(r => r.part !== 'body');
  assert.throws(() => h2.send('add-damage-standard',
    { ...standardData('std-missing'), rules: badRules }, 7, chief), { code: 'missing_part_rule' });
  h2.send('pay-order', drink('g', 'cup-a'), 11, vendor);
  assert.throws(() => h2.send('return-cup', conditionReturn('g', 'cup-a', [
    { part: 'rim', grade: 'ghost-grade' }, intactParts[1], intactParts[2]
  ]), 20, returns), { code: 'damage_grade_unknown' });
  assert.throws(() => h2.send('return-cup', conditionReturn('g', 'cup-a', [
    { part: 'rim', grade: 'chip' }, intactParts[1]
  ]), 20, returns), { code: 'condition_parts' });
  assert.throws(() => h2.send('return-cup', conditionReturn('g', 'cup-a', [
    { part: 'rim', grade: 'chip' }, { part: 'rim', grade: 'intact' }, intactParts[2]
  ]), 20, returns), { code: 'duplicate_part' });
  assert.equal(h2.store.snapshot().loans['loan-g'].status, 'open');
});

test('复议认定前次清洗遗留可追加退款，旧回单不能重复支付，重送原单返回原回执', t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('add-damage-standard', standardData(), 5, chief);
  h.send('add-station', { marketId: 'market', kind: 'return', stationId: 'return-b',
    name: '归还乙', operator: returnsB.id }, 6, chief);
  h.send('pay-order', drink('p', 'cup-a'), 11, vendor);
  h.send('return-cup', refund('p', 'cup-a'), 13, returns);
  h.send('start-transfer', { transferId: 't-p', source: 'return-a', target: 'wash-a', cupIds: ['cup-a'] }, 14, returns);
  h.send('receive-transfer', { transferId: 't-p', revision: 1, cupIds: ['cup-a'] }, 15, wash);
  h.send('start-wash', { batchId: 'w-p', stationId: 'wash-a', cupIds: ['cup-a'] }, 16, wash);
  h.send('finish-wash', { batchId: 'w-p', revision: 1, outcomes: [{ cupId: 'cup-a', result: 'clean' }] }, 22, wash);
  h.send('start-transfer', { transferId: 'b-p', source: 'wash-a', target: 'vendor-a', cupIds: ['cup-a'] }, 23, wash);
  h.send('receive-transfer', { transferId: 'b-p', revision: 1, cupIds: ['cup-a'] }, 24, vendor);

  h.send('pay-order', drink('a', 'cup-a'), 25, vendor);
  const data = conditionReturn('a', 'cup-a', [
    { part: 'rim', grade: 'chip' }, intactParts[1], intactParts[2]
  ]);
  const ret = h.send('return-cup', data, 26, returns);
  const replay = h.service.submit({ id: ret.id, action: 'return-cup', data, at: 26, actor: returns });
  assert.deepEqual(replay, ret);

  assert.throws(() => h.send('apply-review', {
    reviewId: 'rev-a', loanId: 'loan-a', revision: 1, customerRef: 'customer-a',
    reason: '杯口缺损疑似前次清洗遗留'
  }, 27, returns), { code: 'stale_revision' });
  h.send('apply-review', {
    reviewId: 'rev-a', loanId: 'loan-a', revision: 2, customerRef: 'customer-a',
    reason: '杯口缺损疑似前次清洗遗留'
  }, 27, returns);
  assert.throws(() => h.send('apply-review', {
    reviewId: 'rev-a-2', loanId: 'loan-a', revision: 3, customerRef: 'customer-a', reason: '重复申请'
  }, 28, returns), { code: 'review_open' });

  const oldReceiptAttempt = {
    reviewId: 'rev-a', revision: 1, decision: 'release',
    reason: '损伤系前次清洗遗留', stationId: 'return-a',
    refundId: 'refund-a-1', refundRef: 'return-a-1'
  };
  assert.throws(() => h.send('decide-review', oldReceiptAttempt, 28, chief), { code: 'duplicate_id' });
  assert.throws(() => h.send('decide-review',
    { ...oldReceiptAttempt, refundId: 'refund-a-2', refundRef: 'return-a-2-add' }, 28, returns),
    { code: 'forbidden' });
  const decided = h.send('decide-review', {
    reviewId: 'rev-a', revision: 1, decision: 'release',
    reason: '核查洗涤批 w-p 与杯具路径，缺损在前次清洗后已存在',
    finding: '损伤系前一次清洗时留下，顾客借用无责',
    stationId: 'return-b', refundId: 'refund-a-2', refundRef: 'return-a-2-add'
  }, 29, chief);
  const dv = decided.value as {
    review: { state: string; releasedCents: number; bookingStationId: string };
    settlement: { refunded: number; complete: boolean };
  };
  assert.equal(dv.review.state, 'decided');
  assert.equal(dv.review.releasedCents, 100);
  assert.equal(dv.review.bookingStationId, 'return-b');
  assert.equal(dv.settlement.refunded, 500);
  assert.equal(dv.settlement.complete, true);
  const state = h.store.snapshot();
  assert.equal(state.payments['refund-a-2'].amount, 100);
  assert.equal(state.payments['refund-a-2'].stationId, 'return-b');
  assert.equal(reconcile(state, chief, 'market').consistent, true);
  const kinds = cupTimeline(state, chief, 'cup-a', 0, 100).entries.map(e => e.kind);
  for (const kind of ['loan', 'wash-finish', 'condition', 'review', 'review-decision'] as const) {
    assert.ok(kinds.includes(kind), 'timeline 缺少 ' + kind);
  }
  const board = reviewBoard(state, chief, 'market');
  assert.equal(board.pendingReviews, 0);
  assert.equal(board.reviews[0].settlement.complete, true);
});

test('原归还站签账后裁决部分维持，扣减留原站新期、补退款入实际办理站新期，主管可追溯', t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('add-damage-standard', standardData(), 5, chief);
  h.send('add-station', { marketId: 'market', kind: 'return', stationId: 'return-b',
    name: '归还乙', operator: returnsB.id }, 6, chief);
  h.send('pay-order', drink('x', 'cup-a'), 12, vendor);
  h.send('return-cup', conditionReturn('x', 'cup-a', [
    { part: 'rim', grade: 'crack' }, intactParts[1], intactParts[2]
  ]), 20, returns);
  assert.equal(h.store.snapshot().cups['cup-a'].status, 'quarantine');
  h.send('sign-closing', {
    closingId: 'close-r1', stationId: 'return-a', from: 0, until: 25,
    counted: -300, expectedPayments: ['refund-x-1']
  }, 25, returns);
  h.send('apply-review', {
    reviewId: 'rev-x', loanId: 'loan-x', revision: 2, customerRef: 'customer-x',
    reason: '不认可杯口裂纹责任'
  }, 26, returns);
  h.send('resolve-incident', { incidentId: 'cond-x-incident', revision: 1, outcome: 'repair' }, 27, chief);
  const during = h.store.snapshot();
  assert.equal(during.cups['cup-a'].status, 'dirty');
  assert.equal(during.conditions['cond-x'].disposition, 'quarantine');
  assert.equal(during.conditions['cond-x'].parts[0].grade, 'crack');
  assert.equal(during.conditions['cond-x'].parts[0].deduction, 200);
  const decision = h.send('decide-review', {
    reviewId: 'rev-x', revision: 1, decision: 'partial', upheldCents: 120,
    reason: '登记裂纹属实但部分系既往磨损，维持 120，其余 80 追加退还',
    finding: '部分损伤非本次借用造成', stationId: 'return-b',
    refundId: 'refund-x-2', refundRef: 'return-x-2-add'
  }, 29, chief);
  const dv = decision.value as {
    deductPayment: { id: string; amount: number; stationId: string };
    refundPayment: { id: string; amount: number; stationId: string };
    settlement: { accounted: number; complete: boolean };
  };
  assert.equal(dv.deductPayment.amount, 120);
  assert.equal(dv.deductPayment.stationId, 'return-a');
  assert.equal(dv.refundPayment.amount, 80);
  assert.equal(dv.refundPayment.stationId, 'return-b');
  assert.equal(dv.settlement.accounted, 500);
  assert.equal(dv.settlement.complete, true);

  const oldClosing = h.store.snapshot().closings['close-r1'];
  assert.deepEqual(oldClosing.payments, ['refund-x-1']);
  assert.equal(oldClosing.refunds, 300);
  assert.equal(oldClosing.deductions, 0);
  h.send('sign-closing', {
    closingId: 'close-r2', stationId: 'return-a', from: 25, until: 30,
    counted: 0, expectedPayments: [dv.deductPayment.id]
  }, 30, returns);
  h.send('sign-closing', {
    closingId: 'close-rb', stationId: 'return-b', from: 0, until: 35,
    counted: -80, expectedPayments: ['refund-x-2']
  }, 35, returnsB);
  const state = h.store.snapshot();
  assert.equal(reconcile(state, chief, 'market').consistent, true);
  const ledger = depositLedger(state, chief, 'market');
  assert.equal(ledger.totalLoans, 1);
  assert.equal(ledger.allBalanced, true);
  assert.deepEqual(ledger.totals, { amount: 500, deposit: 500, refunded: 380, deducted: 120, forfeited: 0, outstanding: 0 });
  assert.equal(depositLedger(state, returns, 'market').rows[0].balanced, true);
  assert.throws(() => depositLedger(state, vendor, 'market'), { code: 'forbidden' });
  const board = reviewBoard(state, chief, 'market').reviews[0];
  assert.equal(board.deposit?.paymentId, 'dep-x');
  assert.equal(board.deposit?.reference, 'paper-x');
  assert.equal(board.deposit?.stationId, 'vendor-a');
  assert.equal(board.condition.noticeRef, 'notice-mug-2026-01');
  assert.equal(board.condition.withheld, 200);
  assert.equal(board.settlement.refunded, 380);
  assert.equal(board.settlement.deducted, 120);
  const deskSettlement = loanSettlementDesk(state, chief, 'loan-x', 'customer-x');
  const sum = deskSettlement.settlement.refunded + deskSettlement.settlement.deducted
    + deskSettlement.settlement.forfeited;
  assert.equal(sum, deskSettlement.settlement.amount);
  assert.ok(deskSettlement.payments.some(p => p.id === 'refund-x-1' && p.amount === 300));
  assert.ok(deskSettlement.payments.some(p => p.id === 'refund-x-2' && p.stationId === 'return-b'));
  assert.ok(deskSettlement.payments.some(p => p.kind === 'deduct' && p.amount === 120));
});

test('杯具移交洗消后归还站工作清单只余待复议款项，实物与款项分类计数', t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('add-damage-standard', standardData(), 5, chief);
  h.send('pay-order', drink('q', 'cup-c'), 11, vendor);
  h.send('return-cup', conditionReturn('q', 'cup-c', [
    { part: 'rim', grade: 'crack' }, intactParts[1], intactParts[2]
  ]), 20, returns);
  let desk = returnDesk(h.store.snapshot(), returns, 'return-a');
  assert.equal(desk.counts.physical, 1);
  assert.equal(desk.counts.money, 1);
  assert.equal(desk.physical[0].status, 'quarantine');
  assert.equal(desk.money[0].kind, 'physical-and-money');
  h.send('apply-review', {
    reviewId: 'rev-q', loanId: 'loan-q', revision: 2, customerRef: 'customer-q', reason: '申请复议'
  }, 22, returns);
  h.send('resolve-incident', { incidentId: 'cond-q-incident', revision: 1, outcome: 'repair' }, 23, chief);
  h.send('start-transfer', { transferId: 't-q', source: 'return-a', target: 'wash-a', cupIds: ['cup-c'] }, 24, returns);
  h.send('receive-transfer', { transferId: 't-q', revision: 1, cupIds: ['cup-c'] }, 25, wash);
  desk = returnDesk(h.store.snapshot(), returns, 'return-a');
  assert.equal(desk.counts.physical, 0);
  assert.equal(desk.counts.money, 1);
  assert.equal(desk.counts.moneyAmount, 200);
  assert.equal(desk.money[0].kind, 'money-only');
  assert.equal(desk.money[0].physicalPending, false);
  assert.equal(desk.money[0].cup.stationId, 'wash-a');
  assert.equal(desk.money[0].review?.state, 'pending');
  const washQueue = washDesk(h.store.snapshot(), wash, 'wash-a');
  assert.ok(washQueue.awaiting.some(group => group.cupIds.includes('cup-c')));
  h.send('decide-review', {
    reviewId: 'rev-q', revision: 1, decision: 'release', reason: '复查同意全额退还暂扣',
    stationId: 'return-a', refundId: 'refund-q-2', refundRef: 'return-q-2-add'
  }, 26, chief);
  assert.equal(returnDesk(h.store.snapshot(), returns, 'return-a').counts.money, 0);
  assert.equal(reconcile(h.store.snapshot(), chief, 'market').consistent, true);
});

test('复议申请与裁决的站点和角色授权被执行', t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('add-damage-standard', standardData(), 5, chief);
  h.send('add-station', { marketId: 'market', kind: 'return', stationId: 'return-b',
    name: '归还乙', operator: returnsB.id }, 6, chief);
  h.send('pay-order', drink('z', 'cup-a'), 11, vendor);
  h.send('return-cup', conditionReturn('z', 'cup-a', [
    { part: 'rim', grade: 'chip' }, intactParts[1], intactParts[2]
  ]), 20, returns);
  assert.throws(() => h.send('apply-review', {
    reviewId: 'rev-z', loanId: 'loan-z', revision: 2, customerRef: 'customer-z', reason: 'x'
  }, 21, vendor), { code: 'forbidden' });
  assert.throws(() => h.send('apply-review', {
    reviewId: 'rev-z', loanId: 'loan-z', revision: 2, customerRef: 'customer-z', reason: 'x'
  }, 21, returnsB), { code: 'forbidden' });
  h.send('apply-review', {
    reviewId: 'rev-z', loanId: 'loan-z', revision: 2, customerRef: 'customer-z', reason: 'x'
  }, 22, returns);
  assert.throws(() => h.send('decide-review', {
    reviewId: 'rev-z', revision: 1, decision: 'uphold', reason: '维持'
  }, 23, returns), { code: 'forbidden' });
  h.send('decide-review', {
    reviewId: 'rev-z', revision: 1, decision: 'uphold', reason: '登记标准内扣减成立，维持暂扣 100'
  }, 24, chief);
  const state = h.store.snapshot();
  assert.equal(state.payments['rev-z-deduct'].amount, 100);
  assert.equal(state.payments['rev-z-deduct'].stationId, 'return-a');
  assert.equal(loanSettlementDesk(state, chief, 'loan-z', 'customer-z').settlement.complete, true);
});

test('动作别名与主动作走同一办理逻辑', t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('register-damage-standard', standardData('std-alias'), 5, chief);
  h.send('pay-order', drink('m', 'cup-b'), 11, vendor);
  h.send('return-cup', conditionReturn('m', 'cup-b', [
    { part: 'lid', grade: 'wear' }, intactParts[0], intactParts[2]
  ], { conditionId: 'cond-m', refundId: 'refund-m-1', refundRef: 'return-m-1' }), 20, returns);
  h.send('request-review', {
    reviewId: 'rev-m', loanId: 'loan-m', revision: 2, customerRef: 'customer-m', reason: '复议'
  }, 21, returns);
  const out = h.send('resolve-review', {
    reviewId: 'rev-m', revision: 1, decision: 'uphold', reason: '维持杯盖磨损扣减 50'
  }, 22, chief);
  const value = out.value as { settlement: { refunded: number; deducted: number; complete: boolean } };
  assert.equal(value.settlement.refunded, 450);
  assert.equal(value.settlement.deducted, 50);
  assert.equal(value.settlement.complete, true);
});

test('新查询入口经 HTTP 鉴权返回工作清单与押金合计', async t => {
  const h = setup();
  t.after(() => h.store.close());
  products(h);
  h.send('add-damage-standard', standardData(), 5, chief);
  h.send('pay-order', drink('http', 'cup-a'), 11, vendor);
  h.send('return-cup', conditionReturn('http', 'cup-a', [
    { part: 'rim', grade: 'chip' }, intactParts[1], intactParts[2]
  ]), 20, returns);
  const adminKey = 'c'.repeat(33);
  const deskKey = 'r'.repeat(33);
  const vendorKey = 'v'.repeat(33);
  const app = server({
    service: h.service, clock: () => 30, onError: () => undefined,
    accounts: new Accounts([
      { key: adminKey, actor: chief },
      { key: deskKey, actor: returns },
      { key: vendorKey, actor: vendor }
    ])
  });
  const port = await new Promise<number>((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', () => resolve((app.address() as AddressInfo).port));
  });
  t.after(async () => { await new Promise<void>((resolve, reject) => app.close(e => e ? reject(e) : resolve())); });
  const url = 'http://127.0.0.1:' + port;
  const get = (path: string, key: string) => fetch(url + path, { headers: { Authorization: 'Bearer ' + key } });
  assert.equal((await get('/v1/stations/return-a/return-desk', vendorKey)).status, 403);
  const deskResp = await get('/v1/stations/return-a/return-desk', deskKey);
  assert.equal(deskResp.status, 200);
  const deskBody = await deskResp.json() as { counts: { physical: number; money: number; moneyAmount: number } };
  assert.equal(deskBody.counts.money, 1);
  assert.equal(deskBody.counts.moneyAmount, 100);
  assert.equal((await get('/v1/stations/return-a/review-desk', deskKey)).status, 200);
  assert.equal((await get('/v1/markets/market/reviews', adminKey)).status, 200);
  const depositsResp = await get('/v1/markets/market/deposits', deskKey);
  assert.equal(depositsResp.status, 200);
  const depositsBody = await depositsResp.json() as { allBalanced: boolean; totals: { outstanding: number } };
  assert.equal(depositsBody.allBalanced, false);
  assert.equal(depositsBody.totals.outstanding, 100);
  const settleResp = await get('/v1/loans/loan-http/settlement?customer=customer-http', deskKey);
  assert.equal(settleResp.status, 200);
  const settleBody = await settleResp.json() as { settlement: { remaining: number; complete: boolean } };
  assert.equal(settleBody.settlement.remaining, 100);
  assert.equal(settleBody.settlement.complete, false);
  assert.equal((await get('/v1/loans/loan-http/settlement?customer=wrong', deskKey)).status, 403);
  assert.equal((await get('/v1/loans/loan-missing/settlement?customer=x', adminKey)).status, 404);
});

test('成色登记与复议状态在 SQLite 重启后保留，新连接可继续裁决并闭合', t => {
  const dir = mkdtempSync(join(tmpdir(), 'market-review-restart-'));
  const file = join(dir, 'market.sqlite');
  const h = setup(file);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  products(h);
  h.send('add-damage-standard', standardData(), 5, chief);
  h.send('pay-order', drink('r', 'cup-a'), 11, vendor);
  h.send('return-cup', conditionReturn('r', 'cup-a', [
    { part: 'rim', grade: 'chip' }, intactParts[1], intactParts[2]
  ]), 20, returns);
  h.send('apply-review', {
    reviewId: 'rev-r', loanId: 'loan-r', revision: 2, customerRef: 'customer-r', reason: '复议'
  }, 22, returns);
  h.store.close();

  const reopened = new Store(file);
  const service = new Service(reopened);
  t.after(() => reopened.close());
  const snapshot = reopened.snapshot();
  assert.equal(snapshot.conditions['cond-r'].withheld, 100);
  assert.equal(snapshot.reviews['rev-r'].state, 'pending');
  assert.equal(returnDesk(snapshot, returns, 'return-a').counts.money, 1);
  service.submit({
    id: 'decide-after-restart', action: 'decide-review', at: 23, actor: chief,
    data: { reviewId: 'rev-r', revision: 1, decision: 'release', reason: '重启后复核同意',
      stationId: 'return-a', refundId: 'refund-r-2', refundRef: 'return-r-2-add' }
  });
  const final = reopened.snapshot();
  assert.equal(final.reviews['rev-r'].state, 'decided');
  assert.equal(loanSettlementDesk(final, chief, 'loan-r', 'customer-r').settlement.complete, true);
  assert.equal(depositLedger(final, chief, 'market').allBalanced, true);
  assert.equal(reconcile(final, chief, 'market').consistent, true);
  assert.equal(reviewBoard(final, chief, 'market').reviews[0].condition.parts.length, 3);
});
