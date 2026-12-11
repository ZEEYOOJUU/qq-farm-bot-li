export {};
/**
 * 外部微信取码服务（YYB-Go-Enhanced）。
 *
 * 应用宝网页 OAuth 已被微信收紧：qrconnect 扫码后回调不再下发 openid / accesstoken，
 * 本仓库、404 与 YYB-Go-Enhanced 三套实现都在同一处失败。外部服务改用其它渠道
 * （电脑管家 / 手游助手 / QQ 浏览器 / 雷电）拿授权，再由它的 `/wxapp/getCode`
 * 换出小游戏 `wx.login` Code，本仓库只消费这个 Code。
 *
 * 两条链路都走这里：
 *   1. 面板扫码：外部服务的协议级二维码会话（`/wx/qrcodeauth`），授权后按账号列表定位 ref；
 *   2. 掉线换码：账号已绑定 `yybRef` 时直接 `/wxapp/getCode`。
 *
 * 服务地址、协议令牌、渠道与集成令牌都在登录设置 `wxCodeSource`。
 */
const TARGET_APP_ID = 'wx5306c5978fdb76e4';
const REQUEST_TIMEOUT_MS = 60_000;
const POLL_TIMEOUT_MS = 40_000;
const CONFIRM_TIMEOUT_MS = 90_000;
const DEFAULT_PRODUCT = 'pcmgr';

const store = require('../../models/store');

interface ExternalSource {
    baseUrl: string;
    token: string;
    product: string;
    integrationToken: string;
    username: string;
    password: string;
}

export interface ExternalAccount {
    id: string;
    scanProduct: string;
    updatedAt: number;
    displayName: string;
    openidMasked: string;
    status: string;
}

function getSource(): ExternalSource | null {
    const settings = typeof store.getLoginSettings === 'function' ? store.getLoginSettings() : null;
    const baseUrl = String(settings?.wxCodeSource?.baseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) return null;
    return {
        baseUrl,
        token: String(settings?.wxCodeSource?.token || '').trim(),
        product: String(settings?.wxCodeSource?.product || '').trim() || DEFAULT_PRODUCT,
        integrationToken: String(settings?.wxCodeSource?.integrationToken || '').trim(),
        username: String(settings?.wxCodeSource?.username || '').trim(),
        password: String(settings?.wxCodeSource?.password || ''),
    };
}

/** 账号是否绑定了可用的外部取码源。 */
function hasExternalCodeSource(account: any): boolean {
    return !!getSource() && !!String(account?.yybRef || '').trim();
}

function protocolHeaders(source: ExternalSource): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (source.token) headers.Authorization = `Bearer ${source.token}`;
    return headers;
}

async function requestJson(url: string, init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
} = {}): Promise<any> {
    const response = await fetch(url, {
        method: init.method || 'GET',
        headers: init.headers,
        body: init.body,
        signal: AbortSignal.timeout(init.timeoutMs || REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`外部取码服务返回 HTTP ${response.status}`);
    return response.json();
}

/**
 * 控制台会话（Cookie）缓存。
 *
 * 协议级 `/wx/qrcodeauth` 授权后不会建号，建号只在控制台 `/qr` 流程里发生，
 * 所以面板扫码必须走控制台接口，而它要求网页登录会话。
 */
let sessionCookie = '';
let sessionAt = 0;
const SESSION_TTL_MS = 30 * 60_000;

async function loginSession(source: ExternalSource): Promise<string> {
    if (!source.username || !source.password) {
        throw new Error('未配置外部取码服务的登录账号，无法使用面板扫码');
    }
    const response = await fetch(`${source.baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: source.username, password: source.password }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`外部取码服务登录失败（HTTP ${response.status}）`);
    const setCookies = typeof (response.headers as any).getSetCookie === 'function'
        ? (response.headers as any).getSetCookie()
        : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    const cookie = setCookies.map((value: string) => value.split(';', 1)[0]).filter(Boolean).join('; ');
    if (!cookie) throw new Error('外部取码服务登录未返回会话');
    sessionCookie = cookie;
    sessionAt = Date.now();
    return cookie;
}

async function ensureSession(source: ExternalSource, force = false): Promise<string> {
    if (!force && sessionCookie && Date.now() - sessionAt < SESSION_TTL_MS) return sessionCookie;
    return loginSession(source);
}

/** 创建外部扫码会话，返回会话 id 与二维码图片。 */
async function createExternalQrSession(): Promise<{ sessionId: string; qr: Buffer }> {
    const source = getSource();
    if (!source) throw new Error('未配置外部取码服务地址');
    const cookie = await ensureSession(source);
    const payload = await requestJson(`${source.baseUrl}/qr`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ product: source.product }),
    });
    const data = payload?.data || {};
    const sessionId = String(data.session_id || '').trim();
    if (!sessionId) throw new Error('外部取码服务未返回 session_id');

    // 控制台流程只给 image_url，二维码要带会话 Cookie 再取一次。
    const image = String(data.image_base64 || '');
    if (image) {
        const base64 = image.includes(',') ? image.slice(image.indexOf(',') + 1) : image;
        return { sessionId, qr: Buffer.from(base64, 'base64') };
    }
    const imageUrl = String(data.image_url || `/qr/${sessionId}/image`);
    const response = await fetch(`${source.baseUrl}${imageUrl.startsWith('/') ? '' : '/'}${imageUrl}`, {
        headers: { Cookie: cookie },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`外部取码服务二维码下载失败（HTTP ${response.status}）`);
    return { sessionId, qr: Buffer.from(await response.arrayBuffer()) };
}

/** 轮询外部扫码状态（长轮询），映射成本仓库的 ScanStatus。 */
async function pollExternalQrSession(sessionId: string): Promise<'waiting' | 'scanned' | 'authorized' | 'cancelled' | 'expired'> {
    const source = getSource();
    if (!source) throw new Error('未配置外部取码服务地址');
    const cookie = await ensureSession(source);
    const payload = await requestJson(`${source.baseUrl}/qr/${encodeURIComponent(sessionId)}/poll`, {
        headers: { Cookie: cookie },
        timeoutMs: POLL_TIMEOUT_MS,
    });
    const status = String(payload?.data?.status || '').trim();
    if (status === 'pending') return 'waiting';
    if (status === 'scanned') return 'scanned';
    if (status === 'authorized') return 'authorized';
    if (status === 'expired') return 'expired';
    if (status === 'cancelled') return 'cancelled';
    throw new Error(`外部扫码状态无法识别：${status || '空'}`);
}

/**
 * 确认授权并让外部服务建号。
 *
 * 控制台扫码在 poll 到 authorized 之后还要调一次 `/qr/{sid}/confirm` 才会真正
 * 建号（PrepareSession + ManualAuth），只轮询不确认的话账号表不会有任何变化。
 */
async function confirmExternalQrSession(sessionId: string): Promise<void> {
    const source = getSource();
    if (!source) throw new Error('未配置外部取码服务地址');
    const cookie = await ensureSession(source);
    const response = await fetch(`${source.baseUrl}/qr/${encodeURIComponent(sessionId)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: '{}',
        signal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        let reason = text.slice(0, 200);
        try { reason = String(JSON.parse(text)?.msg || reason); } catch { /* 保留原文 */ }
        throw new Error(`外部扫码确认失败（HTTP ${response.status}）：${reason || '未知错误'}`);
    }
}

/** 读取外部服务账号列表（需要集成令牌；只返回编队主账号）。 */
async function listExternalAccounts(): Promise<ExternalAccount[]> {
    const source = getSource();
    if (!source) throw new Error('未配置外部取码服务地址');
    if (!source.integrationToken) throw new Error('未配置外部取码服务的集成令牌，无法定位扫码账号');
    const payload = await requestJson(`${source.baseUrl}/integration/accounts`, {
        headers: { Authorization: `Bearer ${source.integrationToken}` },
    });
    const items = Array.isArray(payload?.data?.items) ? payload.data.items : [];
    return items
        .map((item: any): ExternalAccount => ({
            id: String(item?.id ?? ''),
            scanProduct: String(item?.scan_product || ''),
            updatedAt: Number(item?.updated_at) || 0,
            displayName: String(item?.display_name || ''),
            openidMasked: String(item?.openid_masked || ''),
            status: String(item?.status || ''),
        }))
        .filter((item: ExternalAccount) => !!item.id);
}

/**
 * 授权完成后定位刚扫码的账号 ref。
 *
 * 新微信会新增 id；同一微信重复扫码只更新原账号的 updated_at，两种都要覆盖：
 * 优先取「扫码开始后更新过、且此前不存在」的账号，否则退回「扫码开始后更新过」的账号，
 * 同一批里取 updated_at 最新的那个。
 */
function resolveExternalAccountRef(
    accounts: ExternalAccount[],
    before: Set<string>,
    product: string,
    sinceMs: number,
): string {
    const sinceSeconds = Math.floor(sinceMs / 1000) - 5;
    const candidates = accounts.filter(account => account.scanProduct === product && account.updatedAt >= sinceSeconds);
    const fresh = candidates.filter(account => !before.has(account.id));
    const pool = fresh.length ? fresh : candidates;
    if (!pool.length) return '';
    const sorted = [...pool].sort((a, b) => b.updatedAt - a.updatedAt);
    return sorted[0].id;
}

/** 向外部服务要一个全新的小游戏登录 Code。失败一律抛错，由调用方决定是否回退。 */
async function fetchExternalGameCode(account: any): Promise<string> {
    const source = getSource();
    const ref = String(account?.yybRef || '').trim();
    if (!source) throw new Error('未配置外部取码服务地址');
    if (!ref) throw new Error('账号未绑定外部取码服务的账号 ref');

    const payload = await requestJson(`${source.baseUrl}/wxapp/getCode`, {
        method: 'POST',
        headers: protocolHeaders(source),
        body: JSON.stringify({ ref, app_id: TARGET_APP_ID }),
    });
    const code = String(payload?.data?.result?.code || '').trim();
    if (!code) {
        const reason = String(payload?.data?.result?.errMsg || payload?.msg || '外部取码服务未返回 code');
        throw new Error(reason);
    }
    return code;
}

module.exports = {
    TARGET_APP_ID,
    DEFAULT_PRODUCT,
    getSource,
    hasExternalCodeSource,
    createExternalQrSession,
    pollExternalQrSession,
    confirmExternalQrSession,
    listExternalAccounts,
    resolveExternalAccountRef,
    fetchExternalGameCode,
};
