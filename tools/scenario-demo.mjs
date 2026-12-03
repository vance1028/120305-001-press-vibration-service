#!/usr/bin/env node
// 端到端场景验证（可独立运行：npm run scenario）。
//
// 用仓库自带的真实协议实现 tools/station.mjs 的 openStation 在回环 TCP 上起站点，
// 但资料是一个“两阶段”合成剧本：
//   阶段 0：P2 还没有复测证据（p1 未到达），服务判定 P2 证据不足；
//   阶段 1：服务按引擎指引下发真实 retest-order 新指令（拿到 receipt）；
//   阶段 2：现场复测回执 rcpt-1 与新采样 p1 作为“来件”进入协议数据流；
//   阶段 3：服务重新读取后诊断翻转为 confirmed，并实办新订备件 + 窗口改期；
//   阶段 4：尝试把已被 tk-A 领取锁定的 part1 改拨 P2，必须被硬约束拦截且不发指令。
// 任何一步不符合预期都以非零码退出。

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { openStation } from './station.mjs';
import { StationClient } from '../src/station-client.mjs';
import { FieldService } from '../src/service.mjs';

const fixturePath = fileURLToPath(new URL('../inputs.json', import.meta.url));
const base = JSON.parse(await readFile(fixturePath, 'utf8'));
const p1 = base.packets.find(p => p.id === 'p1');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  ❌ ${name}\n     ${error.message}`);
  }
}

function startStation(dataset) {
  const received = [];
  const server = openStation(dataset, command => {
    received.push(command);
    console.log(`  📡 [协议站点] 收到真实 submit：${command.id} kind=${command.data?.kind}`);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }));
  });
}

async function main() {
  console.log('场景：一次现场补测改变诊断后的检修/班次/预留协调');
  console.log('='.repeat(72));

  // ---- 阶段 0：初始资料（P2 缺复测证据）----
  const dataset = structuredClone(base);
  dataset.packets = dataset.packets.filter(p => p.id !== 'p1');
  dataset.receipts = [];

  const station = await startStation(dataset);
  const client = new StationClient('127.0.0.1', station.port);
  await client.connect();
  const service = new FieldService(client);
  const snap0 = await service.refresh();
  const p2AtStart = snap0.diagnoses.find(d => d.unit === 'P2');
  console.log(`\n[阶段0] 初始诊断：P1=${snap0.diagnoses.find(d => d.unit === 'P1').level}，P2=${p2AtStart.level}`);
  check('初始时 P2 没有可归属证据（unknown）', () => assert.equal(p2AtStart.level, 'unknown'));

  // ---- 阶段 1：下发按工况复测的真实新指令 ----
  console.log('\n[阶段1] 服务生成并下发 P2 复测指令（loaded / bearing / 650–950 / 转速+轴相位）');
  const retest = await service.orderRetest({ unit: 'P2' });
  console.log(`  → 指令 ${retest.action.id}，终端 receipt=${retest.action.receipt.id}`);
  check('复测目标是带载 bearing 相容单元', () => {
    assert.equal(retest.target.mode, 'loaded');
    assert.equal(retest.target.band, 'bearing');
    assert.deepEqual(retest.target.rpmRange, [650, 950]);
    assert.deepEqual(retest.target.channels, ['peak', 'rpm', 'shaftPhase']);
  });
  check('协议站点确实收到该指令', () => assert.equal(station.received.length, 1));

  // ---- 阶段 2：复测回执与新采样到达（来件）----
  console.log('\n[阶段2] 现场回执 rcpt-1 与补测采样 p1 进入协议流（模拟换盒/补传后到达）');
  dataset.receipts.push({
    id: 'rcpt-1', kind: 'retest-receipt', visit: 'v1', unit: 'P2', mode: 'loaded',
    tech: 'onsite', at: 18, packets: ['p1'], note: '补测回执：rpm=800，bearing peak=12',
  });
  dataset.packets.push(p1);
  const snap1 = await service.refresh();
  const p2After = snap1.diagnoses.find(d => d.unit === 'P2');
  check('回执流被协议读取（receipts=1）', () => assert.equal(snap1.counts.receipts, 1));
  check('P2 诊断随补测翻转为 confirmed 且证据为 p1', () => {
    assert.equal(p2After.level, 'confirmed');
    assert.deepEqual(p2After.confirmedFindings.map(f => f.packetId), ['p1']);
  });
  check('回执可回溯到原复测到访 v1', () => {
    const v1 = snap1.visits.find(v => v.id === 'v1');
    assert.equal(v1.receipts[0].id, 'rcpt-1');
    assert.ok(v1.linkedPackets.includes('p1'));
  });

  // ---- 阶段 3：诊断改变后的实办协调 ----
  console.log('\n[阶段3] 值班员实办：为 P2 新订 BX 备件（兑现 ask2），slot-B 改到 [48,60]');
  const reserve = await service.createReservation({ component: 'BX', unit: 'P2', window: [48, 60], fulfills: 'ask2' });
  const reschedule = await service.rescheduleStop({ unit: 'P2', stopId: 'slot-B', to: [48, 60], confirmedBy: 'shift-b' });
  const ops = service.snapshot.operations;
  console.log(`  继续检修：${ops.continuingRepairs.map(r => `${r.unit}(${r.stop.id}/${r.shift}, 诊断=${r.diagnosisLevel})`).join('；')}`);
  console.log(`  班次展望：${ops.shiftView.map(s => `${s.shift}:${s.stops.map(st => st.stopId + (st.latestProposal ? '→' + st.latestProposal.to.join('-') : '')).join(',')}`).join(' | ')}`);
  console.log(`  未兑现：${ops.unfulfilled.map(u => `${u.id}(${u.status})`).join('；')}`);
  check('P1 的已拆机检修继续且保留初步诊断标记', () => {
    const r = ops.continuingRepairs[0];
    assert.equal(r.unit, 'P1');
    assert.equal(r.shift, 'shift-a');
    assert.equal(r.diagnosisLevel, 'preliminary');
  });
  check('P2 新预留处于待库房兑现状态', () => {
    const u = ops.unfulfilled.find(x => x.id === reserve.reservationId);
    assert.equal(u.status, 'submitted-awaiting-warehouse-receipt');
  });
  check('shift-b 的 slot-B 带改期提案 [48,60]', () => {
    const sb = ops.shiftView.find(s => s.shift === 'shift-b');
    assert.deepEqual(sb.stops[0].latestProposal.to, [48, 60]);
  });
  check('两条协调指令均有匹配 receipt 且站点共收到 3 条', () => {
    assert.equal(reserve.action.receipt.id, reserve.action.id);
    assert.equal(reschedule.action.receipt.id, reschedule.action.id);
    assert.deepEqual(station.received.map(c => c.data.kind), ['retest-order', 'reservation-create', 'stop-reschedule']);
  });

  // ---- 阶段 4：硬约束守卫 ----
  console.log('\n[阶段4] 守卫：尝试把已领取的 part1 从 P1 改拨 P2');
  let blockedCode = null;
  try {
    await service.reallocatePart({ partId: 'part1', toUnit: 'P2' });
    check('已领备件改拨必须被拒绝', () => assert.fail('未抛出约束错误'));
  } catch (error) {
    blockedCode = error.code;
    console.log(`  🚫 服务在发送前拦截：[${error.code}] ${error.message}`);
    check('拦截码为 PART_TAKEN_LOCKED', () => assert.equal(error.code, 'PART_TAKEN_LOCKED'));
  }
  check('被拦截动作没有到达协议站点', () => {
    assert.equal(station.received.length, 3);
    assert.ok(!station.received.some(c => c.data?.kind === 'part-reassign'));
  });
  check('拦截记录已进入服务台账', () => assert.equal(service.blocked.find(b => b.code === blockedCode) != null, true));

  client.close();
  await new Promise(r => station.server.close(r));

  console.log('\n' + '='.repeat(72));
  if (failures > 0) {
    console.log(`场景验证失败：${failures} 项检查未通过`);
    process.exitCode = 1;
  } else {
    console.log('场景验证全部通过：真实新指令与复测回执驱动了完整诊断-协调闭环。');
  }
}

main().catch(error => {
  console.error('场景脚本异常：', error);
  process.exitCode = 1;
});
