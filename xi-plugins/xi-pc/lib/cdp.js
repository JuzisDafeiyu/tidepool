// @ts-check
/**
 * CDP 连接（一条标签页一条连接，请求 / 响应按 id 配对）
 *
 * 用 Node 22+ 自带的全局 `WebSocket`，不引入 `ws` 依赖——
 * 插件包里少一个需要跟着 profile 安装的东西。
 */

export class CdpSession {
  /**
   * @param {WebSocket} socket
   */
  constructor(socket) {
    this.socket = socket;
    /** @type {Map<number, {resolve:(v:any)=>void, reject:(e:Error)=>void, timer:any}>} */
    this.pending = new Map();
    this.seq = 0;

    socket.addEventListener('message', (event) => {
      /** @type {{id?:number, result?:unknown, error?:{message?:string}}} */
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof message.id !== 'number') return;

      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);

      if (message.error) {
        pending.reject(new Error(message.error.message || 'CDP 调用失败'));
        return;
      }
      pending.resolve(message.result);
    });

    // 页面关掉是常态，不要把进程带崩
    socket.addEventListener('error', () => undefined);
    socket.addEventListener('close', () => {
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('页面连接已关闭'));
        this.pending.delete(id);
      }
    });
  }

  /**
   * @param {string} url
   * @param {number} timeoutMs
   */
  static async open(url, timeoutMs) {
    const socket = new WebSocket(url);
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error('连不上页面调试通道')), timeoutMs);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        ok(undefined);
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        fail(new Error('连不上页面调试通道'));
      });
    });
    return new CdpSession(socket);
  }

  get alive() {
    return this.socket.readyState === 1;
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   */
  async send(method, params = {}, timeoutMs = 15_000) {
    if (!this.alive) throw new Error('页面连接已断开');

    const id = ++this.seq;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`浏览器没响应：${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // 已经断了
    }
  }
}