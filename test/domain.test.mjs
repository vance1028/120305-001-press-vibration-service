import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  analyze,
  evaluateReallocation,
  classifyMode,
  envelopeFor,
  DomainError,
} from '../src/engine.mjs';

const fixtureUrl = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(fixtureUrl, 'utf8'));
const snapshot = analyze(input);
const byPacket = Object.fromEntries(snapshot.assessments.map(a => [a.packetId, a]));
const diag = Object.fromEntries(snapshot.diagnoses.map(d => [d.unit, d]));

test('夹具本身满足题设的相互制约条件', () => {
  assert.ok(input.packets.some(x =>
    input.clocks.some(c => c.device === x.device && x.local[0] + c.delta[0] < 20 && x.local[1] + c.delta[1] > 20)));
  assert.equal(new Set(input.stores.map(x => x.component)).size, 1);
});

test('时钟误差把 p0 映射为跨越 t=20 工况边界的包络', () => {
  const p0 = byPacket.p0;
  assert.deepEqual(p0.envelope, { lo: 16, hi: 23, mapped: true, clockDevice: 'o1', delta: [-2, 3] });
  assert.equal(p0.classification.status, 'ambiguous');
  assert.equal(p0.classification.boundary, 20);
  assert.match(p0.classification.explanation, /未知|不能归属/);
  // 只在带载交叠段 [20,23] 内可能成立（见证范围）。
  assert.deepEqual(p0.witnessScope.span, [20, 23]);
  assert.equal(p0.witnessScope.mode, 'loaded');
  assert.ok(p0.reasonCodes.includes('MODE_CROSSING_BOUNDARY'));
  assert.ok(p0.reasonCodes.includes('RPM_UNREPORTED_BY_OLD_BOX'));
  // 条件不满足时不得套用 peakLimit 宣布超限。
  assert.equal(p0.limitApplied, false);
  assert.equal(p0.verdict, 'inconclusive');
});

test('p1 是新盒在确定带载、相容转速下的明确超限证据', () => {
  const p1 = byPacket.p1;
  assert.deepEqual(p1.envelope, { lo: 14, hi: 18, mapped: true, clockDevice: 'n1', delta: [0, 1] });
  assert.equal(p1.classification.status, 'confirmed');
  assert.equal(p1.classification.mode, 'loaded');
  assert.equal(p1.compatible, true);
  assert.equal(p1.limitApplied, true);
  assert.equal(p1.verdict, 'confirmed-over-limit');
  assert.deepEqual(p1.finding.rpmRange, [650, 950]);
  assert.equal(p1.finding.exceeded, true);
  assert.equal(diag.P2.level, 'confirmed');
  assert.deepEqual(diag.P2.confirmedFindings.map(f => f.packetId), ['p1']);
});

test('p2 是夹具频带 + 低速工序，不能归属 BX 轴承磨损', () => {
  const p2 = byPacket.p2;
  assert.equal(p2.classification.status, 'confirmed');
  assert.equal(p2.classification.mode, 'loaded');
  assert.equal(p2.candidateRules.length, 0);
  assert.ok(p2.reasonCodes.includes('BAND_NOT_APPROVED_FOR_COMPONENT'));
  assert.equal(p2.verdict, 'inconclusive');
  assert.ok(diag.P1.nonAttributable.some(n => n.packetId === 'p2'));
});

test('P1 只有初步结论，并被给出精确的下次复测工况/分量', () => {
  assert.equal(diag.P1.level, 'preliminary');
  assert.deepEqual(diag.P1.clues.map(c => c.packetId), ['p0']);
  const target = diag.P1.retestTargets.find(t => t.status === 'needed');
  assert.equal(target.component, 'BX');
  assert.equal(target.band, 'bearing');
  assert.equal(target.mode, 'loaded');
  assert.deepEqual(target.rpmRange, [650, 950]);
  assert.match(diag.P1.guidance.nextInstruction, /带载/);
  assert.match(diag.P1.guidance.nextInstruction, /bearing/);
  assert.match(diag.P1.guidance.nextInstruction, /650.*950/);
  assert.match(diag.P1.guidance.shortIdleProbe.cannotResolve.join(''), /轴承/);
});

test('不同设备/工况/频带的高值不能串成连续磨损序列', () => {
  assert.equal(snapshot.comparability.continuousWearClaimable, false);
  const ids = snapshot.comparability.isolatedHighs.map(h => h.packetId);
  assert.ok(ids.includes('p0') && ids.includes('p1') && ids.includes('p2'));
  assert.equal(snapshot.comparability.cells.length, 1);
  assert.equal(snapshot.comparability.cells[0].samples.length, 1);
});

test('tk-A 来件可完整回溯 part1→P1→slot-A→shift-a', () => {
  assert.equal(snapshot.ledger.reserves.find(r => r.id === 'part1').status, 'taken');
  assert.equal(snapshot.ledger.reserves.find(r => r.id === 'part1').lockedUnit, 'P1');
  const trace = snapshot.ledger.traces[0];
  assert.equal(trace.takenId, 'tk-A');
  assert.equal(trace.shift, 'shift-a');
  assert.equal(trace.traceable, true);
  assert.deepEqual(trace.warnings, []);
  const levels = trace.chain.map(c => c.level);
  assert.deepEqual(levels, ['warehouse-issue', 'part', 'asset', 'stop-shift']);
  assert.equal(trace.chain[2].id, 'P1');
  assert.equal(trace.chain[3].id, 'slot-A');
  const continuing = snapshot.operations.continuingRepairs[0];
  assert.equal(continuing.unit, 'P1');
  assert.equal(continuing.shift, 'shift-a');
  assert.equal(continuing.stop.id, 'slot-A');
  assert.equal(continuing.diagnosisLevel, 'preliminary');
  assert.match(continuing.policy, /不能.*标记为.*确定故障停机|不得在运营看板上标记/);
});

test('已领取备件改拨 P2 被硬约束拒绝；未领取预留允许调整', () => {
  assert.throws(
    () => evaluateReallocation(snapshot, 'part1', 'P2'),
    err => err instanceof DomainError && err.code === 'PART_TAKEN_LOCKED' && /tk-A/.test(err.message),
  );
  assert.throws(() => evaluateReallocation(snapshot, 'nope', 'P2'), err => err.code === 'PART_NOT_FOUND');

  const variant = structuredClone(input);
  variant.stores.push({ id: 'part2', component: 'BX', kind: 'reserve', unit: 'P1', window: [50, 62] });
  const s2 = analyze(variant);
  const check = evaluateReallocation(s2, 'part2', 'P2');
  assert.equal(check.unchanged, false);
  assert.equal(check.fromUnit, 'P1');
  assert.equal(check.toUnit, 'P2');
});

test('运营视图指出继续检修、可生产班次与未兑现预留', () => {
  const ops = snapshot.operations;
  assert.equal(ops.continuingRepairs.length, 1);
  assert.ok(ops.fulfilledParts.some(f => f.partId === 'part1' && f.traceable));
  const ask = ops.unfulfilled.find(u => u.id === 'ask2');
  assert.ok(ask);
  assert.equal(ask.status, 'open-unmatched');
  const shiftB = ops.shiftView.find(s => s.shift === 'shift-b');
  assert.equal(shiftB.stops[0].stopId, 'slot-B');
  assert.ok(ops.alerts.some(a => a.code === 'PRELIMINARY_NOT_CONFIRMED' && a.unit === 'P1'));
  assert.ok(ops.alerts.some(a => a.code === 'CONFIRMED_BUT_NO_PART' && a.unit === 'P2'));
});

test('提交指令台账后运营视图合并改期提案与新预留（待回执）', () => {
  const actions = [
    {
      id: 'cmd-1', kind: 'reservation-create', at: '2026-12-04T01:00:00.000Z',
      data: { reservationId: 'rsv-P2-BX-9', component: 'BX', unit: 'P2', window: [48, 60], fulfills: 'ask2' },
      receipt: { kind: 'receipt', id: 'cmd-1' },
    },
    {
      id: 'cmd-2', kind: 'stop-reschedule', at: '2026-12-04T01:01:00.000Z',
      data: { stopId: 'slot-B', unit: 'P2', from: [21, 30], to: [48, 60], confirmedBy: 'shift-b' },
      receipt: { kind: 'receipt', id: 'cmd-2' },
    },
  ];
  const s = analyze(input, actions);
  const un = s.operations.unfulfilled.find(u => u.id === 'rsv-P2-BX-9');
  assert.equal(un.status, 'submitted-awaiting-warehouse-receipt');
  const shiftB = s.operations.shiftView.find(x => x.shift === 'shift-b');
  assert.deepEqual(shiftB.stops[0].latestProposal.to, [48, 60]);
  assert.equal(s.timeline.proposals.length, 1);
  assert.deepEqual(s.timeline.proposals[0].to, [48, 60]);
  assert.equal(s.timeline.max, 60);
});

test('采样顺序不影响结论（迟到/乱序来件按映射时间归属）', () => {
  const shuffled = structuredClone(input);
  shuffled.packets = [input.packets[2], input.packets[0], input.packets[1]];
  const s = analyze(shuffled);
  assert.equal(Object.fromEntries(s.diagnoses.map(d => [d.unit, d.level])).P1, 'preliminary');
  assert.equal(Object.fromEntries(s.diagnoses.map(d => [d.unit, d.level])).P2, 'confirmed');
  const p0 = s.assessments.find(a => a.packetId === 'p0');
  assert.equal(p0.classification.status, 'ambiguous');
});

test('缺少时钟记录时不把局部时标误判为班组工况', () => {
  const variant = structuredClone(input);
  variant.clocks = [];
  const s = analyze(variant);
  const p0 = s.assessments.find(a => a.packetId === 'p0');
  assert.equal(p0.envelope.mapped, false);
  assert.equal(p0.classification.status, 'unknown');
  assert.ok(p0.reasonCodes.includes('TIME_NOT_MAPPED'));
  assert.equal(p0.witnessScope, null);
});

test('classifyMode 对完全包含与零交叠给出正确状态', () => {
  const modes = [{ unit: 'X', shift: 'loaded', time: [10, 20] }];
  assert.equal(classifyMode('X', envelopeFor({ local: [12, 18] }, null), modes).status, 'confirmed');
  assert.equal(classifyMode('X', { lo: 0, hi: 9 }, modes).status, 'unknown');
  const cross = classifyMode('X', { lo: 15, hi: 25 }, [
    { unit: 'X', shift: 'unloaded', time: [0, 10] },
    { unit: 'X', shift: 'loaded', time: [10, 20] },
    { unit: 'X', shift: 'unloaded', time: [20, 30] },
  ]);
  assert.equal(cross.status, 'ambiguous');
});
