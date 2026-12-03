// 无第三方依赖的 HTTP 服务：
//   GET  /                 中文运营看板（静态单页）
//   GET  /api/health       健康检查
//   GET  /api/state        经协议刷新后的完整快照 + 指令/拦截台账
//   POST /api/actions      派发协调动作 { action: retest|reserve|stop|repair|reallocate|playbook, ... }
// 领域约束违例返回 409 + 错误码；协议/系统错误返回 502/500。

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DASHBOARD_HTML = readFileSync(fileURLToPath(new URL('./dashboard.html', import.meta.url)), 'utf8');

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readJson(req, limitBytes = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(new Error('请求体不是 JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function dispatchAction(service, body) {
  switch (body.action) {
    case 'retest':
      return { kind: 'retest', ...(await service.orderRetest(body)) };
    case 'reserve':
      return { kind: 'reserve', ...(await service.createReservation(body)) };
    case 'stop':
      return { kind: 'stop', ...(await service.rescheduleStop(body)) };
    case 'repair':
      return { kind: 'repair', ...(await service.registerRepair(body)) };
    case 'reallocate':
      return { kind: 'reallocate', ...(await service.reallocatePart(body)) };
    case 'playbook':
      return { kind: 'playbook', ...(await service.runPlaybook({ includeGuardProbe: body.includeGuardProbe !== false })) };
    default:
      throw Object.assign(new Error(`未知动作 ${body.action ?? ''}`), { code: 'UNKNOWN_ACTION' });
  }
}

export function createHttpServer(service, options = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;
    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, service: 'press-field-service', time: new Date().toISOString() });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/state') {
        const snapshot = await service.refresh();
        sendJson(res, 200, { ok: true, snapshot, actions: service.actions, blocked: service.blocked });
        return;
      }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(DASHBOARD_HTML);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/actions') {
        const body = await readJson(req);
        const result = await dispatchAction(service, body);
        sendJson(res, 200, {
          ok: true,
          result,
          state: { snapshot: service.snapshot, actions: service.actions, blocked: service.blocked },
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: `路径不存在：${req.method} ${pathname}` });
    } catch (error) {
      const status = error?.name === 'DomainError' ? 409 : error?.code === 'UNKNOWN_ACTION' ? 400 : 502;
      sendJson(res, status, {
        ok: false,
        code: error?.code ?? 'INTERNAL',
        message: error?.message ?? String(error),
        details: error?.details ?? {},
      });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
