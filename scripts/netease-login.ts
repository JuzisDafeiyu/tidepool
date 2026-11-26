/**
 * 网易云扫码登录（M6 一起听的前置）
 *
 * 用法：
 *   tsx scripts/netease-login.ts --qr      生成二维码图片，等你去扫
 *   tsx scripts/netease-login.ts --poll    轮询扫码结果，成功后把 cookie 落盘
 *   tsx scripts/netease-login.ts --status  看已存的 cookie 还有没有效
 *
 * cookie 只存在本地 data/music/netease-cookie.json，不上传、不打印全文。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import QRCode from 'qrcode';

const MUSIC_DIR = 'data/music';
const QR_FILE = resolve(MUSIC_DIR, 'login-qr.png');
const SESSION_FILE = resolve(MUSIC_DIR, 'qr-session.json');
const COOKIE_FILE = resolve(MUSIC_DIR, 'netease-cookie.json');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';
const HEADERS = {
  'user-agent': UA,
  referer: 'https://music.163.com/',
  origin: 'https://music.163.com',
  'content-type': 'application/x-www-form-urlencoded',
};

interface QrSession {
  key: string;
  url: string;
  createdAt: string;
}

interface CookieJar {
  cookie: string;
  nickname: string;
  userId: number | null;
  savedAt: string;
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? '--qr';
  await mkdir(MUSIC_DIR, { recursive: true });

  if (mode === '--qr') {
    await createQr();
    return;
  }
  if (mode === '--poll') {
    await pollLogin();
    return;
  }
  if (mode === '--status') {
    await checkStatus();
    return;
  }

  console.log('用法：--qr 生成二维码 / --poll 轮询结果 / --status 检查 cookie');
}

/** 生成二维码图片 + 保存 unikey */
async function createQr(): Promise<void> {
  const response = await fetch('https://music.163.com/api/login/qrcode/unikey?type=1', {
    method: 'POST',
    headers: HEADERS,
    signal: AbortSignal.timeout(10_000),
  });
  const payload = (await response.json()) as { code?: number; unikey?: string };
  if (payload.code !== 200 || !payload.unikey) {
    throw new Error(`拿不到 unikey：${JSON.stringify(payload)}`);
  }

  const url = `https://music.163.com/login?codekey=${payload.unikey}`;
  await QRCode.toFile(QR_FILE, url, { width: 360, margin: 1 });

  const session: QrSession = { key: payload.unikey, url, createdAt: new Date().toISOString() };
  await writeFile(SESSION_FILE, JSON.stringify(session, null, 2), 'utf8');

  console.log(`二维码已生成：${QR_FILE}`);
  console.log(`扫码地址（手机装网易云音乐 App 扫）：${url}`);
  console.log('扫完告诉我一声，我来轮询结果。');
}

/** 轮询：801 未扫 / 802 待确认 / 803 成功 / 800 过期 */
async function pollLogin(): Promise<void> {
  const session = JSON.parse(await readFile(SESSION_FILE, 'utf8')) as QrSession;
  const minutes = Number(process.env.QR_POLL_MINUTES ?? 4);
  const deadline = Date.now() + minutes * 60_000;

  console.log(`开始轮询扫码结果（最多 ${minutes} 分钟）……`);
  let last = -1;

  while (Date.now() < deadline) {
    const result = await checkQr(session.key);
    if (result.code !== last) {
      console.log(`状态：${result.code} ${describe(result.code)}`);
      last = result.code;
    }

    if (result.code === 803 && result.cookie) {
      const account = await fetchAccount(result.cookie);
      const jar: CookieJar = {
        cookie: result.cookie,
        nickname: account.nickname,
        userId: account.userId,
        savedAt: new Date().toISOString(),
      };
      await writeFile(COOKIE_FILE, JSON.stringify(jar, null, 2), { encoding: 'utf8', mode: 0o600 });
      console.log(`\n登录成功：${account.nickname || '（昵称没取到）'}（uid ${account.userId ?? '?'}）`);
      console.log(`cookie 已存：${COOKIE_FILE}`);
      console.log('下一步就可以做 M6 的房间接口了。');
      return;
    }

    if (result.code === 800) {
      console.log('二维码过期了，重新跑一次 --qr。');
      process.exit(1);
    }

    await sleep(2_000);
  }

  console.log('超时没等到扫码结果。');
  process.exit(1);
}

/** 检查已存 cookie */
async function checkStatus(): Promise<void> {
  const jar = JSON.parse(await readFile(COOKIE_FILE, 'utf8')) as CookieJar;
  const account = await fetchAccount(jar.cookie);
  if (!account.userId) {
    console.log(`cookie 已失效（存于 ${jar.savedAt}），重新跑 --qr 扫码。`);
    process.exit(1);
  }
  console.log(`cookie 有效：${account.nickname}（uid ${account.userId}），保存于 ${jar.savedAt}`);
}

async function checkQr(key: string): Promise<{ code: number; cookie?: string }> {
  const response = await fetch(
    `https://music.163.com/api/login/qrcode/client/login?key=${encodeURIComponent(key)}&type=1`,
    { method: 'POST', headers: HEADERS, signal: AbortSignal.timeout(10_000) },
  );

  const payload = (await response.json()) as { code?: number; message?: string };
  const cookies = response.headers.getSetCookie?.() ?? [];
  const cookie = cookies
    .map((item) => item.split(';')[0])
    .filter((item) => item && !item.startsWith('='))
    .join('; ');

  return { code: payload.code ?? -1, cookie: cookie || undefined };
}

async function fetchAccount(cookie: string): Promise<{ nickname: string; userId: number | null }> {
  try {
    const response = await fetch('https://music.163.com/api/nuser/account/get', {
      headers: { ...HEADERS, cookie },
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await response.json()) as {
      account?: { id?: number };
      profile?: { nickname?: string; userId?: number };
    };
    return {
      nickname: payload.profile?.nickname ?? '',
      userId: payload.profile?.userId ?? payload.account?.id ?? null,
    };
  } catch {
    return { nickname: '', userId: null };
  }
}

function describe(code: number): string {
  if (code === 801) return '还没扫';
  if (code === 802) return '扫了，等你在手机上点确认';
  if (code === 803) return '登录成功';
  if (code === 800) return '二维码过期';
  return '未知状态';
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

main().catch((error) => {
  console.error('扫码登录失败：', error instanceof Error ? error.message : error);
  console.error(`提示：确认 ${dirname(QR_FILE)} 可写，以及能连上 music.163.com`);
  process.exit(1);
});
