#!/usr/bin/env node
// 现场诊断与检修协调服务 CLI。
//
// 用法（在仓库根目录）：
//   node tools/field-service.mjs [inputs.json] [report|demo|serve]
//                               [--station host:port] [--http port] [--json]
//
//   report  经协议读取资料并打印中文诊断/运营报告（不下指令）。
//   demo    （默认）完整跑一遍协调剧本：复测下单、检修登记、备件预订、窗口改期、
//           已领备件调拨守卫；指令以真实 op=submit 发出，并核对站点 stdout 的来件日志。
//   serve   启动 HTTP API + 中文运营看板（默认 127.0.0.1:8787，--http 0 取临时端口）。
//
// 不带 --station 时，本进程会自行启动仓库自带 tools/station.mjs 替身（临时端口）；
// 带 --station host:port 时连接已在运行的站点。

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StationClient } from '../src/station-client.mjs';
import { startStationProcess, parseStationPacketLogs } from '../src/station-process.mjs';
import { FieldService } from '../src/service.mjs';
import { renderReport, renderJsonSummary } from '../src/report.mjs';
import { createHttpServer } from '../src/http.mjs';

function parseArgs(argv) {
  const args = { positionals: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) {
        args.flags[key] = next;
        i += 1;
      } else {
        args.flags[key] = true;
      }
    } else {
      args.positionals.push(a);
    }
  }
  return args;
}

function parseEndpoint(text) {
  if (!text) return null;
  if (/^\d+$/.test(text)) return { host: '127.0.0.1', port: Number(text) };
  const m = text.match(/^([^:]+):(\d+)$/);
  if (!m) throw new Error(`--station 应为 host:port 或纯端口号：${text}`);
  return { host: m[1], port: Number(m[2]) };
}

async function withStation({ file, endpoint }, fn) {
  let station = null;
  let client;
  if (endpoint) {
    client = new StationClient(endpoint.host, endpoint.port);
    await client.connect();
  } else {
    station = await startStationProcess(file);
    client = new StationClient('127.0.0.1', station.port);
    await client.connect();
  }
  try {
    return await fn({ client, station });
  } finally {
    client.close();
    if (station) await station.stop();
  }
}

function printActionTranscript(results) {
  for (const r of results) {
    const step = r.step;
    const tag = `${step.kind}${step.unit ? `@${step.unit}` : ''}${step.partId ? `/${step.partId}` : ''}${step.stopId ? `/${step.stopId}` : ''}`;
    if (r.blocked) {
      console.log(`  ✗ 拦截 ${tag} → [${r.blocked.code}] ${r.blocked.message}`);
    } else if (r.error) {
      console.log(`  ✗ 失败 ${tag} → [${r.error.code}] ${r.error.message}`);
    } else if (r.skipped) {
      console.log(`  · 跳过 ${tag}`);
    } else {
      const id = r.outcome?.action?.id ?? r.outcome?.reservationId ?? '';
      console.log(`  ✓ 已下发 ${tag} → 指令 ${id}，receipt=${r.outcome?.action?.receipt?.kind ?? 'ok'}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = resolve(args.positionals[0] ?? 'inputs.json');
  const command = ['report', 'demo', 'serve'].includes(args.positionals[1]) ? args.positionals[1] : 'demo';
  const asJson = args.flags.json === true;
  const endpoint = parseEndpoint(args.flags.station);

  if (command === 'serve') {
    const httpPort = Number(args.flags.http ?? process.env.HTTP_PORT ?? 8787);
    let station = null;
    let client;
    if (endpoint) {
      client = new StationClient(endpoint.host, endpoint.port);
      await client.connect();
    } else {
      station = await startStationProcess(file);
      client = new StationClient('127.0.0.1', station.port);
      await client.connect();
    }
    const service = new FieldService(client);
    await service.refresh();
    const httpServer = await createHttpServer(service, { port: httpPort });
    const actualHttpPort = httpServer.address().port;
    console.log(JSON.stringify({ http: { host: '127.0.0.1', port: actualHttpPort }, station: station ? { spawned: true, port: station.port } : endpoint, file }));
    const shutdown = async () => {
      httpServer.close();
      client.close();
      if (station) await station.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  await withStation({ file, endpoint }, async ({ client, station }) => {
    const service = new FieldService(client);
    const snapshot = await service.refresh();

    if (command === 'report') {
      if (asJson) console.log(JSON.stringify(renderJsonSummary(snapshot), null, 2));
      else console.log(renderReport(snapshot));
      return;
    }

    // demo：执行推荐协调剧本（含守卫探针），再输出带台账的完整报告。
    console.log(`[field-service] 已从协议读取 ${snapshot.counts.packets} 个采样、${snapshot.counts.stores} 条台账；开始执行协调剧本…`);
    const { results } = await service.runPlaybook({ includeGuardProbe: true });
    printActionTranscript(results);

    if (station) {
      const packets = parseStationPacketLogs(station.logs);
      console.log(`\n[station] 终端进程实际收到并记录的指令包 ${packets.length} 条：`);
      for (const p of packets) console.log(`  ${p.id}  kind=${p.data?.kind ?? '?'}`);
    }

    const finalSnapshot = service.snapshot;
    if (asJson) {
      console.log(JSON.stringify({ summary: renderJsonSummary(finalSnapshot), actions: service.actions, blocked: service.blocked }, null, 2));
    } else {
      console.log(renderReport(finalSnapshot, { actions: service.actions, blocked: service.blocked }));
    }
  });
}

main().catch(error => {
  console.error(`[field-service] ${error.message}`);
  process.exitCode = 1;
});
