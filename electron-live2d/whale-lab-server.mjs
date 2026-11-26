/**
 * 大肥鱼验证页的零依赖静态服务器（node 14 可用，不需要 npm i）。
 *
 * 为什么不用 file://：ES 模块与 fetch 在 file:// 下会被 CORS 拦（21 号 §八 踩过同样的问题）。
 * 只绑 127.0.0.1，只服务本目录，不对外。
 *
 *   node electron-live2d/whale-lab-server.mjs
 *   浏览器打开 http://127.0.0.1:38100/whale-lab.html
 */
import http from 'http';
import { readFile } from 'fs';
import { extname, join, normalize, dirname } from 'path';
import { fileURLToPath } from 'url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WHALE_LAB_PORT || 38100);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.css': 'text/css; charset=utf-8',
};

http
  .createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = normalize(urlPath === '/' ? '/whale-lab.html' : urlPath).replace(/^([/\\])+/, '');
    // 防目录穿越：规范化后必须仍在 ROOT 内
    const filePath = join(ROOT, rel);
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 ' + rel);
        return;
      }
      res.writeHead(200, { 'content-type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream' });
      res.end(data);
    });
  })
  .listen(PORT, '127.0.0.1', () => {
    console.log(`[whale-lab] http://127.0.0.1:${PORT}/whale-lab.html`);
  });
