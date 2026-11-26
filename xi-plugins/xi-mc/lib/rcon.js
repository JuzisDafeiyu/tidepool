// @ts-check
/**
 * 最小 RCON 客户端（Minecraft 协议）——等价搬自旧栈 `src/minecraft/server-manager.ts`
 *
 * 包格式：length(4) / requestId(4) / type(4) / payload / padding(2)
 * **Minecraft 的 Length = payload + 10**，不是 Valve Source RCON 的 payload + 2；
 * 写错会被服务端解析失败、立刻断连。
 */
import { createConnection } from 'node:net';

export class RconClient {
  constructor() {
    /** @type {import('node:net').Socket|null} */
    this.socket = null;
    this.requestId = 0;
    /** @type {Map<number, {resolve:(v:string)=>void, reject:(e:Error)=>void}>} */
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
  }

  /**
   * @param {string} host
   * @param {number} port
   * @param {string} password
   */
  connect(host, port, password) {
    return new Promise((resolvePromise, reject) => {
      const socket = createConnection({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('RCON 连接超时'));
      }, 5_000);

      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });

      socket.once('connect', () => {
        clearTimeout(timer);
        this.socket = socket;
        socket.on('data', (chunk) => this.onData(chunk));
        this.send(3, password)
          .then(() => resolvePromise(undefined))
          .catch(reject);
      });
    });
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
    for (const pending of this.pending.values()) {
      pending.reject(new Error('RCON 连接已关闭'));
    }
    this.pending.clear();
  }

  /** @param {number} type @param {string} payload */
  send(type, payload) {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error('RCON 未连接'));
        return;
      }
      this.requestId += 1;
      const id = this.requestId;
      const body = Buffer.from(payload, 'utf8');
      const length = body.length + 10;
      const header = Buffer.alloc(12);
      header.writeInt32LE(length, 0);
      header.writeInt32LE(id, 4);
      header.writeInt32LE(type, 8);
      this.pending.set(id, { resolve, reject });
      this.socket.write(Buffer.concat([header, body, Buffer.from([0, 0])]));
    });
  }

  /** @param {Buffer} chunk */
  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readInt32LE(0);
      if (this.buffer.length < 4 + length) break;
      const id = this.buffer.readInt32LE(4);
      const payload = this.buffer.slice(12, 12 + length - 10).toString('utf8');
      this.buffer = this.buffer.slice(4 + length);

      if (id === -1) {
        for (const pending of this.pending.values()) {
          pending.reject(new Error('RCON 认证失败（密码不对）'));
        }
        this.pending.clear();
        return;
      }
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        pending.resolve(payload);
      }
    }
  }

  /** @param {string} cmd */
  async command(cmd) {
    return this.send(2, cmd);
  }
}