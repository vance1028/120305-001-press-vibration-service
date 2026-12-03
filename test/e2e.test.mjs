import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openStation } from '../tools/station.mjs';
import { StationClient } from '../src/station-client.mjs';
import { FieldService } from '../src/service.mjs';
import { createHttpServer } from '../src/http.mjs';
import { parseStationPacketLogs, STATION_PROGRAM } from '../src/station-process.mjs';

const fixtureUrl = new URL('../inputs.json', import.meta.url);
const fixturePath = fileURLToPath(fixtureUrl);
const input = JSON.parse(await readFile(fixtureUrl, 'utf8'));

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

async function startInProcessStation(dataset) {
  const received = [];
  const server = openStation(dataset, command => received.push(command));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, port: server.address().port, received };
}

test('真实站点进程上：协议分页、协调剧本指令与终端 stdout 来件日志完全一致', { timeout: 20000 }, async t => {
  const child = spawn(process.execPath, [STATION_PROGRAM, fixturePath, '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', () => {});
  const stdoutLines = [];
  const logs = createInterface({ input: child.stdout, crlfDelay: Infinity });
  logs.on('line', line => stdoutLines.push(line));
  const exitPromise = once(child, 'exit');
  let client = null;
  t.after(async () => {
    client?.close();
    logs.close();
    if (child.exitCode === null) child.kill('SIGTERM');
    await exitPromise.catch(() => {});
  });

  const firstLine = await Promise.race([
    once(logs, 'line'),
    exitPromise.then(() => { throw new Error('站点进程提前退出'); }),
  ]);
  const { port } = JSON.parse(firstLine[0]);
  assert.ok(Number.isInteger(port) && port > 0);

  client = new StationClient('127.0.0.1', port);
  await client.connect();

  // 游标分页语义：cursor 是数组位置；重复读同一页结果不变；越界游标报错。
  const firstPage = await client.readPage('packets', 0, 1);
  assert.deepEqual(firstPage, { kind: 'page', stream: 'packets', next: 1, end: false, records: [input.packets[0]] });
  assert.deepEqual(await client.readPage('packets', 0, 1), firstPage);
  const allPackets = await client.readAll('packets');
  assert.equal(allPackets.length, 3);
  await assert.rejects(() => client.readPage('packets', 4000, 1), /游标|无效/);

  let seq = 0;
  const service = new FieldService(client, { idFactory: () => `e2e-cmd-${++seq}` });
  const snapshot = await service.refresh();
  assert.equal(snapshot.counts.packets, 3);
  assert.equal(Object.fromEntries(snapshot.diagnoses.map(d => [d.unit, d.level])).P1, 'preliminary');
  assert.equal(Object.fromEntries(snapshot.diagnoses.map(d => [d.unit, d.level])).P2, 'confirmed');

  const { results } = await service.runPlaybook();
  const executed = results.filter(r => r.outcome);
  const blocked = results.filter(r => r.blocked);
  assert.equal(executed.length, 4);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].blocked.code, 'PART_TAKEN_LOCKED');
  assert.equal(service.blocked.length, 1);
  assert.equal(service.actions.length, 4);
  for (const action of service.actions) {
    assert.equal(action.receipt.kind, 'receipt');
    assert.equal(action.receipt.id, action.id);
  }

  // 站点终端把收到的内容写到自己的 stdout（与仓库自带测试同一观测点）。
  const loggedPackets = await waitFor(
    () => parseStationPacketLogs(stdoutLines).length >= 4 ? parseStationPacketLogs(stdoutLines) : null,
    { label: '站点 stdout 指令日志' },
  );
  assert.equal(loggedPackets.length, 4);
  const logged = Object.fromEntries(loggedPackets.map(p => [p.id, p]));

  assert.equal(logged['e2e-cmd-1'].data.kind, 'retest-order');
  assert.equal(logged['e2e-cmd-1'].data.unit, 'P1');
  assert.equal(logged['e2e-cmd-1'].data.target.mode, 'loaded');
  assert.equal(logged['e2e-cmd-1'].data.target.band, 'bearing');
  assert.deepEqual(logged['e2e-cmd-1'].data.target.rpmRange, [650, 950]);
  assert.deepEqual(logged['e2e-cmd-1'].data.target.channels, ['peak', 'rpm', 'shaftPhase']);

  assert.equal(logged['e2e-cmd-2'].data.kind, 'repair-record');
  assert.equal(logged['e2e-cmd-2'].data.unit, 'P1');
  assert.equal(logged['e2e-cmd-2'].data.stopId, 'slot-A');
  assert.equal(logged['e2e-cmd-2'].data.partId, 'part1');
  assert.equal(logged['e2e-cmd-2'].data.shift, 'shift-a');
  assert.equal(logged['e2e-cmd-2'].data.diagnosisConfirmed, false);
  assert.equal(logged['e2e-cmd-2'].data.provisionalAck, true);
  assert.equal(logged['e2e-cmd-2'].data.traceChain.length, 4);

  assert.equal(logged['e2e-cmd-3'].data.kind, 'reservation-create');
  assert.equal(logged['e2e-cmd-3'].data.unit, 'P2');
  assert.equal(logged['e2e-cmd-3'].data.fulfills, 'ask2');
  assert.deepEqual(logged['e2e-cmd-3'].data.window, [48, 60]);

  assert.equal(logged['e2e-cmd-4'].data.kind, 'stop-reschedule');
  assert.equal(logged['e2e-cmd-4'].data.stopId, 'slot-B');
  assert.deepEqual(logged['e2e-cmd-4'].data.from, [21, 30]);
  assert.deepEqual(logged['e2e-cmd-4'].data.to, [48, 60]);
  assert.equal(logged['e2e-cmd-4'].data.confirmedBy, 'shift-b');

  // 被拦截的调拨绝不能出现在终端指令日志里。
  assert.ok(!loggedPackets.some(p => p.data?.kind === 'part-reassign'));
});

test('现场补测回执经协议到达后，P2 诊断翻转并驱动改期/预订，全过程用真实指令与回执', { timeout: 20000 }, async t => {
  // 场景起点：P2 还没有 p1 这条相容带载证据（复测尚未回执）。
  const dataset = structuredClone(input);
  dataset.packets = dataset.packets.filter(p => p.id !== 'p1');
  dataset.receipts = [];

  const station = await startInProcessStation(dataset);

  const client = new StationClient('127.0.0.1', station.port);
  t.after(async () => {
    client.close();
    station.server.closeAllConnections?.();
    await new Promise(r => station.server.close(r));
  });
  await client.connect();
  const service = new FieldService(client);
  await service.refresh();

  assert.equal(service.snapshot.diagnoses.find(d => d.unit === 'P2').level, 'unknown');
  assert.equal(station.received.length, 0);

  // 值班员按引擎指引为 P2 下发按工况复测指令（真实 submit + receipt）。
  const retest = await service.orderRetest({ unit: 'P2' });
  assert.equal(retest.target.mode, 'loaded');
  assert.equal(retest.target.band, 'bearing');
  assert.deepEqual(retest.target.rpmRange, [650, 950]);
  assert.equal(station.received.length, 1);
  assert.equal(station.received[0].id, retest.action.id);
  assert.equal(station.received[0].data.kind, 'retest-order');

  // 现场完成补测：复测回执与新采样作为“来件”进入协议数据流（站点服务的是同一个可变资料对象）。
  dataset.receipts.push({
    id: 'rcpt-1',
    kind: 'retest-receipt',
    visit: 'v1',
    unit: 'P2',
    mode: 'loaded',
    tech: 'onsite',
    at: 18,
    packets: ['p1'],
    note: '补测回执：loaded 工序、rpm 800、bearing 分量 peak 12',
  });
  dataset.packets.push(input.packets.find(p => p.id === 'p1'));

  // 服务重新按游标读取全量流（不是靠本地缓存），诊断必须随回执改变。
  const changed = await service.refresh();
  assert.equal(changed.counts.receipts, 1);
  const p2 = changed.diagnoses.find(d => d.unit === 'P2');
  assert.equal(p2.level, 'confirmed');
  assert.deepEqual(p2.confirmedFindings.map(f => f.packetId), ['p1']);
  const visit = changed.visits.find(v => v.id === 'v1');
  assert.equal(visit.receipts.length, 1);
  assert.deepEqual(visit.receipts[0].id, 'rcpt-1');
  assert.ok(visit.linkedPackets.includes('p1'));
  const mark = changed.timeline.packetMarks.find(m => m.id === 'p1');
  assert.equal(mark.status, 'critical');

  // 诊断改变后的实办协调：新订备件兑现 ask2，并把较早的 slot-B 改到 P1 窗口之后。
  const reservation = await service.createReservation({ component: 'BX', unit: 'P2', window: [48, 60], fulfills: 'ask2' });
  const reschedule = await service.rescheduleStop({ unit: 'P2', stopId: 'slot-B', to: [48, 60], confirmedBy: 'shift-b' });
  assert.ok(reservation.action.receipt.id);
  assert.ok(reschedule.action.receipt.id);

  const view = service.snapshot.operations;
  assert.equal(view.continuingRepairs[0].unit, 'P1');
  assert.equal(view.continuingRepairs[0].shift, 'shift-a');
  const newReserve = view.unfulfilled.find(u => u.id === reservation.reservationId);
  assert.equal(newReserve.status, 'submitted-awaiting-warehouse-receipt');
  const shiftB = view.shiftView.find(s => s.shift === 'shift-b');
  assert.deepEqual(shiftB.stops[0].latestProposal.to, [48, 60]);

  // 三条新指令都真实抵达协议站点并被记录；回执 id 与指令一一对应。
  assert.equal(station.received.length, 3);
  assert.deepEqual(station.received.map(c => c.data.kind), ['retest-order', 'reservation-create', 'stop-reschedule']);
  assert.deepEqual(service.actions.map(a => a.receipt.id), service.actions.map(a => a.id));
});

test('HTTP 服务：看板/状态可读，动作经同一服务下发，守卫返回 409 且不发指令', { timeout: 20000 }, async t => {
  const station = await startInProcessStation(structuredClone(input));

  const client = new StationClient('127.0.0.1', station.port);
  await client.connect();
  const service = new FieldService(client);
  await service.refresh();

  const httpServer = await createHttpServer(service, { port: 0 });
  const httpPort = httpServer.address().port;
  t.after(async () => {
    client.close();
    httpServer.closeAllConnections?.();
    station.server.closeAllConnections?.();
    await Promise.all([
      new Promise(r => httpServer.close(r)),
      new Promise(r => station.server.close(r)),
    ]);
  });
  const base = `http://127.0.0.1:${httpPort}`;

  const health = await fetch(`${base}/api/health`).then(r => r.json());
  assert.equal(health.ok, true);

  const stateResp = await fetch(`${base}/api/state`).then(r => r.json());
  assert.equal(stateResp.ok, true);
  assert.equal(stateResp.snapshot.diagnoses.find(d => d.unit === 'P2').level, 'confirmed');
  assert.ok(stateResp.snapshot.timeline.packetMarks.length >= 3);

  const page = await fetch(`${base}/`).then(r => { assert.equal(r.status, 200); return r.text(); });
  assert.match(page, /班组时间线/);
  assert.match(page, /出口压机/);
  assert.match(page, /data-action="reallocate"/);

  // 已领备件调拨：HTTP 409 + 领域错误码，且协议站点没有收到任何调拨指令。
  const blockedResp = await fetch(`${base}/api/actions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'reallocate', partId: 'part1', toUnit: 'P2' }),
  });
  assert.equal(blockedResp.status, 409);
  const blockedBody = await blockedResp.json();
  assert.equal(blockedBody.code, 'PART_TAKEN_LOCKED');
  assert.equal(service.blocked.length, 1);
  assert.ok(!station.received.some(c => c.data?.kind === 'part-reassign'));

  // P1 检修登记缺少初步结论确认 → 409。
  const noAck = await fetch(`${base}/api/actions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'repair', unit: 'P1', stopId: 'slot-A', partId: 'part1' }),
  });
  assert.equal(noAck.status, 409);
  assert.equal((await noAck.json()).code, 'PROVISIONAL_ACK_REQUIRED');

  // 显式确认后登记成功，指令如实携带 diagnosisConfirmed=false。
  const okRepair = await fetch(`${base}/api/actions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'repair', unit: 'P1', stopId: 'slot-A', partId: 'part1', acknowledgeProvisional: true }),
  });
  assert.equal(okRepair.status, 200);
  const okBody = await okRepair.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.result.action.data.diagnosisConfirmed, false);
  assert.equal(okBody.result.action.data.provisionalAck, true);
  assert.ok(station.received.some(c => c.data?.kind === 'repair-record'));

  // 复测动作经 HTTP 下发并拿到 receipt。
  const retestResp = await fetch(`${base}/api/actions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retest', unit: 'P1' }),
  });
  assert.equal(retestResp.status, 200);
  const retestBody = await retestResp.json();
  assert.equal(retestBody.result.action.receipt.kind, 'receipt');
});

test('未被领取的预留可由值班员合法改拨，并以 part-reassign 真实指令留痕', { timeout: 15000 }, async t => {
  const dataset = structuredClone(input);
  // 当天另有一条尚未被 taken 引用的 BX 预留（可调整的备件）。
  dataset.stores.push({ id: 'part2', component: 'BX', kind: 'reserve', unit: 'P1', window: [50, 62] });
  const station = await startInProcessStation(dataset);
  const client = new StationClient('127.0.0.1', station.port);
  t.after(async () => {
    client.close();
    station.server.closeAllConnections?.();
    await new Promise(r => station.server.close(r));
  });
  await client.connect();
  const service = new FieldService(client);
  await service.refresh();

  const outcome = await service.reallocatePart({ partId: 'part2', toUnit: 'P2' });
  assert.equal(outcome.check.unchanged, false);
  assert.equal(outcome.check.fromUnit, 'P1');
  assert.equal(outcome.check.toUnit, 'P2');
  assert.equal(outcome.action.kind, 'part-reassign');
  assert.equal(outcome.action.receipt.id, outcome.action.id);
  assert.equal(station.received.length, 1);
  assert.equal(station.received[0].data.kind, 'part-reassign');
  assert.equal(station.received[0].data.partId, 'part2');
  assert.equal(station.received[0].data.fromUnit, 'P1');
  assert.equal(station.received[0].data.toUnit, 'P2');
  assert.equal(service.blocked.length, 0);

  // 对照：同一份资料里已领取的 part1 仍然不可改拨。
  await assert.rejects(() => service.reallocatePart({ partId: 'part1', toUnit: 'P2' }), /PART_TAKEN_LOCKED|已由库房/);
  assert.equal(station.received.length, 1, '被拦截的调拨不得发送指令');
});
