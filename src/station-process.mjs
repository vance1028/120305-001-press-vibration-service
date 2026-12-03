// 以子进程方式启动仓库自带的 tools/station.mjs 替身（真实协议进程）。
// 启动后从其 stdout 第一行 JSON 解析临时端口；stdout 的 {packet} 日志由调用方收集。

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const STATION_PROGRAM = fileURLToPath(new URL('../tools/station.mjs', import.meta.url));

export async function startStationProcess(inputFile, { port = 0, onLine } = {}) {
  const child = spawn(process.execPath, [STATION_PROGRAM, inputFile, String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const logs = [];
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

  const ready = new Promise((resolve, reject) => {
    let settled = false;
    rl.on('line', line => {
      logs.push(line);
      try {
        const msg = JSON.parse(line);
        if (Number.isInteger(msg.port) && !settled) {
          settled = true;
          resolve(msg.port);
        }
      } catch {
        /* 非 JSON 行（理论上没有）交给 onLine */
      }
    });
    child.once('exit', code => {
      if (!settled) {
        settled = true;
        reject(new Error(`站点进程在输出端口前退出（code=${code}）`));
      }
    });
  });

  rl.on('line', line => onLine?.(line));
  child.stderr?.on('data', chunk => process.stderr.write(`[station] ${chunk}`));

  const actualPort = await ready;

  return {
    port: actualPort,
    child,
    logs,
    rl,
    async stop() {
      if (child.exitCode === null) child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
      rl.close();
    },
  };
}

/** 从站点 stdout 日志中取出终端实际收到的指令包（{packet:{id,data}}）。 */
export function parseStationPacketLogs(lines) {
  const packets = [];
  for (const line of lines) {
    try {
      const msg = JSON.parse(line);
      if (msg && msg.packet && typeof msg.packet.id === 'string') packets.push(msg.packet);
    } catch {
      /* ignore */
    }
  }
  return packets;
}
