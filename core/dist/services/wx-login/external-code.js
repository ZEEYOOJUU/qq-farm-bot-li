"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/**
 * 外部微信取码服务（YYB-Go-Enhanced）。
 *
 * 应用宝网页 OAuth 已被微信收紧：qrconnect 扫码后回调不再下发 openid / accesstoken，
 * 本仓库、404 与 YYB-Go-Enhanced 三套实现都在同一处失败。外部服务改用其它渠道
 * （电脑管家 / 手游助手 / QQ 浏览器 / 雷电）拿授权，再由它的 `/wxapp/getCode`
 * 换出小游戏 `wx.login` Code，本仓库只消费这个 Code。
 *
 * 账号通过 `yybRef` 绑定外部服务的账号 ref（数字 ID 或 OpenID）；
 * 服务地址与协议令牌放在登录设置 `wxCodeSource`。
 */
const TARGET_APP_ID = 'wx5306c5978fdb76e4';
const REQUEST_TIMEOUT_MS = 60_000;
const store = require('../../models/store');
function getSource() {
    const settings = typeof store.getLoginSettings === 'function' ? store.getLoginSettings() : null;
    const baseUrl = String(settings?.wxCodeSource?.baseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl)
        return null;
    return { baseUrl, token: String(settings?.wxCodeSource?.token || '').trim() };
}
/** 账号是否绑定了可用的外部取码源。 */
function hasExternalCodeSource(account) {
    return !!getSource() && !!String(account?.yybRef || '').trim();
}
/** 向外部服务要一个全新的小游戏登录 Code。失败一律抛错，由调用方决定是否回退。 */
async function fetchExternalGameCode(account) {
    const source = getSource();
    const ref = String(account?.yybRef || '').trim();
    if (!source)
        throw new Error('未配置外部取码服务地址');
    if (!ref)
        throw new Error('账号未绑定外部取码服务的账号 ref');
    const headers = { 'Content-Type': 'application/json' };
    if (source.token)
        headers.Authorization = `Bearer ${source.token}`;
    const response = await fetch(`${source.baseUrl}/wxapp/getCode`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ref, app_id: TARGET_APP_ID }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok)
        throw new Error(`外部取码服务返回 HTTP ${response.status}`);
    const payload = await response.json();
    const code = String(payload?.data?.result?.code || '').trim();
    if (!code) {
        const reason = String(payload?.data?.result?.errMsg || payload?.msg || '外部取码服务未返回 code');
        throw new Error(reason);
    }
    return code;
}
module.exports = {
    TARGET_APP_ID,
    getSource,
    hasExternalCodeSource,
    fetchExternalGameCode,
};
//# sourceMappingURL=external-code.js.map