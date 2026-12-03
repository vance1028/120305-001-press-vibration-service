// 仓库设备消息协议的 Node 客户端：TCP + 逐行 UTF-8 JSON（与 tools/station.mjs 对应）。
// 读：op=read / stream / cursor / size（游标是从 0 开始的数组位置，页长 1..100）。
// 写：op=submit / id / data，成功回 kind=receipt 且原 id。
// 协议是严格一问一答；客户端在单连接上串行化请求，按行匹配应答。

import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

export class ProtocolError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ProtocolError';
    this.code = details.code ?? 'PROTOCOL_ERROR';
    this.details = details;
    // 替身对未知流/非法请求回 { error }；未知流可被上层当作可选流缺失。
    if (/数据流|游标|页大小/.test(message)) this.code = 'BAD_READ_REQUEST';
    if (/不是 JSON|报文必须是对象/.test(message)) this.code = 'BAD_FRAME';
  }
}

export class StationClient {
  constructor(host = '127.0.0.1', port = 0, options = {}) {
    this.host = host;
    this.port = port;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5000;
    this.socket = null;
    this.lines = null;
    this.pending = [];
    this.closed = false;
  }

  connect() {
    if (this.socket) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      const timer = setTimeout(() => {
        socket.destroy(new Error('连接站点超时'));
      }, this.connectTimeoutMs);

      socket.once('connect', () => {
        clearTimeout(timer);
        this.lines = createInterface({ input: socket, crlfDelay: Infinity });
        this.lines.on('line', line => this.#onLine(line));
        socket.on('error', err => this.#onSocketError(err));
        resolve();
      });
      socket.once('error', err => {
        clearTimeout(timer);
        if (!this.lines) reject(new ProtocolError(`无法连接站点 ${this.host}:${this.port}：${err.message}`, { code: 'CONNECT_FAILED' }));
      });
      socket.once('close', () => {
        this.#rejectAll(new ProtocolError('站点连接已关闭', { code: 'CONNECTION_CLOSED' }));
      });
    });
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      const waiter = this.pending.shift();
      waiter?.reject(new ProtocolError('站点回送了无法解析的 JSON 行', { code: 'BAD_FRAME' }));
      return;
    }
    const waiter = this.pending.shift();
    if (!waiter) return;
    waiter.resolve(message);
  }

  #onSocketError(err) {
    this.#rejectAll(new ProtocolError(`站点连接错误：${err.message}`, { code: 'SOCKET_ERROR' }));
  }

  #rejectAll(error) {
    const waiting = this.pending;
    this.pending = [];
    for (const w of waiting) w.reject(error);
  }

  async #request(payload) {
    if (this.closed) throw new ProtocolError('客户端已关闭', { code: 'CLOSED' });
    await this.connect();
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket.write(JSON.stringify(payload) + '\n', err => {
        if (err) {
          const idx = this.pending.findIndex(w => w.resolve === resolve);
          if (idx >= 0) this.pending.splice(idx, 1);
          reject(new ProtocolError(`写入站点失败：${err.message}`, { code: 'WRITE_FAILED' }));
        }
      });
    });
  }

  /** 读一页；size 范围 1..100，cursor 为数组位置。 */
  async readPage(stream, cursor = 0, size = 100) {
    const message = await this.#request({ op: 'read', stream, cursor, size });
    if (message?.error) {
      throw new ProtocolError(String(message.error), { stream, cursor, size, code: 'STATION_ERROR' });
    }
    if (message?.kind !== 'page' || message.stream !== stream) {
      throw new ProtocolError('站点页应答格式不符', { code: 'BAD_PAGE', message });
    }
    return message;
  }

  /** 按 next 游标翻页读完整个流；游标是数组位置，不依赖业务时间。 */
  async readAll(stream) {
    const records = [];
    let cursor = 0;
    for (;;) {
      const page = await this.readPage(stream, cursor, 100);
      records.push(...page.records);
      if (page.end) break;
      cursor = page.next;
      if (!Number.isSafeInteger(cursor) || cursor <= records.length - page.records.length) {
        throw new ProtocolError('分页游标未前进，避免死循环', { code: 'BAD_CURSOR' });
      }
    }
    return records;
  }

  /** 提交一条指令，等待 kind=receipt 且 id 原样返回。 */
  async submit({ id, data }) {
    const message = await this.#request({ op: 'submit', id, data });
    if (message?.error) throw new ProtocolError(String(message.error), { id, code: 'STATION_ERROR' });
    if (message?.kind !== 'receipt' || message.id !== id) {
      throw new ProtocolError('未收到与指令 id 一致的 receipt', { code: 'BAD_RECEIPT', message });
    }
    return message;
  }

  close() {
    this.closed = true;
    try {
      this.lines?.close();
    } catch {
      /* ignore */
    }
    this.socket?.destroy();
    this.#rejectAll(new ProtocolError('客户端主动关闭', { code: 'CLOSED' }));
  }
}
