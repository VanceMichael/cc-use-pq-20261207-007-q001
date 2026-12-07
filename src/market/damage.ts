import { result } from '../core/model.js';
import { CUP_PARTS, PART_LABELS } from '../core/model.js';
import type { Command, CupPart, ConditionPart, DamageRule, DamageStandard, Loan, State } from '../core/model.js';
import { manager } from '../core/access.js';
import { check, choice, found, id, number, object, only, string, unused } from '../core/validate.js';
import { planFor } from './catalogue.js';

export function addDamageStandard(state: State, cmd: Command) {
  manager(cmd.actor);
  const data = cmd.data;
  only(data, ['standardId', 'marketId', 'kind', 'noticeRef', 'rules']);
  const market = found(state.markets, id(data.marketId, '市集'), '市集');
  check(market.status !== 'closed', 'market_closed', '市集已结束，不能新增告知标准');
  const kind = id(data.kind, '杯型');
  const plan = planFor(state, market.id, kind);
  const standardId = id(data.standardId, '成色标准');
  unused(state.damageStandards, standardId, '成色标准');
  const noticeRef = string(data.noticeRef, '借用告知凭证', 80);
  check(Array.isArray(data.rules) && data.rules.length >= 3 && data.rules.length <= 60,
    'invalid_rules', '成色标准须覆盖杯口、杯盖、杯身的等级', 400);
  const rules: DamageRule[] = data.rules.map((raw) => {
    const row = object(raw);
    only(row, ['part', 'grade', 'deduction', 'quarantine']);
    const part = choice(row.part, '杯件部位', CUP_PARTS);
    const grade = string(row.grade, '成色等级', 40);
    const deduction = number(row.deduction, '扣减金额', 0, plan.deposit);
    const quarantine = row.quarantine === undefined ? false : row.quarantine === true;
    check(!(row.quarantine !== undefined && typeof row.quarantine !== 'boolean'),
      'invalid_rule', '隔离标记须为布尔值', 400);
    return { part, grade, deduction, quarantine };
  });
  check(new Set(rules.map(r => r.part + '|' + r.grade)).size === rules.length,
    'duplicate_rule', '同一部位的成色等级重复');
  for (const part of CUP_PARTS) {
    check(rules.some(r => r.part === part), 'missing_part_rule',
      '成色标准缺少' + PART_LABELS[part] + '的登记等级');
  }
  const revision = Object.values(state.damageStandards)
    .filter(s => s.marketId === market.id && s.kind === kind).length + 1;
  const standard: DamageStandard = {
    id: standardId, marketId: market.id, kind, noticeRef, rules,
    publishedAt: cmd.at, revision
  };
  state.damageStandards[standardId] = standard;
  return result(standardId, standard);
}

export function currentDamageStandard(state: State, marketId: string, kind: string): DamageStandard | undefined {
  const list = Object.values(state.damageStandards)
    .filter(s => s.marketId === marketId && s.kind === kind);
  if (!list.length) return undefined;
  return list.sort((a, b) =>
    a.publishedAt - b.publishedAt || a.revision - b.revision || a.id.localeCompare(b.id))
    .at(-1);
}

export interface EvaluatedCondition {
  parts: ConditionPart[];
  assessed: number;
  disposition: 'wash' | 'quarantine';
  reason: string;
}

export function evaluateCondition(loan: Loan, rawParts: unknown): EvaluatedCondition {
  check(loan.terms, 'damage_standard_missing',
    '该杯借用时未告知成色扣减标准，不能登记暂扣', 409);
  check(Array.isArray(rawParts) && rawParts.length === CUP_PARTS.length,
    'condition_parts', '须分别登记杯口、杯盖、杯身三项成色', 400);
  const seen = new Set<CupPart>();
  const parts: ConditionPart[] = rawParts.map((raw) => {
    const row = object(raw);
    only(row, ['part', 'grade', 'note']);
    const part = choice(row.part, '杯件部位', CUP_PARTS);
    check(!seen.has(part), 'duplicate_part', '同一杯件部位重复登记');
    seen.add(part);
    const grade = string(row.grade, '成色等级', 40);
    const rule = loan.terms!.rules.find(r => r.part === part && r.grade === grade);
    check(rule, 'damage_grade_unknown',
      PART_LABELS[part] + '等级“' + grade + '”不在借用时告知的标准内');
    const note = row.note === undefined ? undefined : string(row.note, '成色备注', 150);
    const partRecord: ConditionPart = {
      part, grade, deduction: rule!.deduction, quarantine: rule!.quarantine
    };
    if (note !== undefined) partRecord.note = note;
    return partRecord;
  });
  check(CUP_PARTS.every(p => seen.has(p)), 'condition_parts', '杯口、杯盖、杯身均须登记');
  const assessed = parts.reduce((sum, p) => sum + p.deduction, 0);
  const damaged = parts.filter(p => p.quarantine || p.deduction > 0);
  const disposition = parts.some(p => p.quarantine) ? 'quarantine' : 'wash';
  const reason = damaged.length
    ? '归还成色登记：' + damaged.map(p => PART_LABELS[p.part] + '·' + p.grade).join('、')
    : '归还成色登记：杯口、杯盖、杯身均符合标准';
  return { parts, assessed, disposition, reason };
}
