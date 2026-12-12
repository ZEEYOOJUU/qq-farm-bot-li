import crypto from 'node:crypto';
import type { Application, Request, Response } from 'express';
import type { AdminContext } from './context';
import { WxLoginService } from '../../services/wx-login/service';
import type { ScanStatus, WxLoginSession } from '../../services/wx-login/service';
import { CookieJar } from '../../services/wx-login/channels/http';

export { };

const { createAuthRequired } = require('./middleware');
const store = require('../../models/store');
const externalCode = require('../../services/wx-login/external-code');
const { listChannels, getChannel, isChannelAvailable } = require('../../services/wx-login/channels/registry');

const TARGET_APP_ID = 'wx5306c5978fdb76e4';
const TASK_TTL_MS = 110_000;
type Status = ScanStatus | 'ready_for_code' | 'failed';
interface Task {
    id: string;
    createdAt: number;
    status: Status;
    session: WxLoginSession;
    qr: Buffer;
    code?: string;
    pending?: Promise<void>;
    /** 配置了外部取码服务时使用：外部扫码会话 id、扫码前的账号快照、授权后定位到的 ref。 */
    externalSessionId?: string;
    accountSnapshot?: Set<string>;
    externalRef?: string;
}
const tasks = new Map<string, Task>();
const wxLogin = new WxLoginService();

function destroy(task: Task): void { wxLogin.destroy(task.session); task.code = undefined; tasks.delete(task.id); }
function publicTask(task: Task) {
    const channel = getChannel(task.session.channel);
    return {
        task_id: task.id,
        app_id: TARGET_APP_ID,
        status: task.status,
        channel: channel.id,
        channel_label: channel.label,
        can_refresh: channel.canRefresh,
        expires_at: Math.floor((task.createdAt + TASK_TTL_MS) / 1000),
    };
}
function findTask(req: Request, res: Response): Task | null {
    const task = tasks.get(String(req.params.taskId || ''));
    if (!task || Date.now() - task.createdAt > TASK_TTL_MS) { if (task) destroy(task); res.status(404).json({ ok: false, error: 'Login task not found or expired' }); return null; }
    return task;
}
/**
 * 外部取码源的会话只承载昵称等元数据：渠道、Cookie 与凭据都在外部服务侧，
 * 这里给一个合法的空壳，避免 service 的类型与 destroy 路径拿到 undefined。
 */
function externalSession(sessionId: string): WxLoginSession {
    return { channel: 'gameassist', state: '', jar: new CookieJar(), uuid: sessionId };
}

async function createTask(channelId?: string): Promise<Task> {
    const id = crypto.randomBytes(32).toString('hex');
    // 外部取码服务可用时走它的控制台扫码：应用宝网页 OAuth 已被微信收紧，本仓库自己的扫码拿不到凭据。
    if (externalCode.getSource()) {
        const { sessionId, qr } = await externalCode.createExternalQrSession();
        let snapshot = new Set<string>();
        try { snapshot = new Set((await externalCode.listExternalAccounts()).map((account: any) => account.id)); }
        catch { /* 集成令牌缺失时快照为空，授权后按 updated_at 兜底定位 */ }
        return { id, createdAt: Date.now(), status: 'waiting', session: externalSession(sessionId), qr, externalSessionId: sessionId, accountSnapshot: snapshot };
    }
    // 未配置外部服务时回落到本地渠道层（默认手游助手，可用 channel 指定雷电）。
    const { session, qr } = await wxLogin.createQrSession(channelId);
    return { id, createdAt: Date.now(), status: 'waiting', session, qr };
}
async function poll(task: Task): Promise<void> {
    if (task.status === 'authorized' || task.status === 'ready_for_code') return;
    task.status = task.externalSessionId
        ? await externalCode.pollExternalQrSession(task.externalSessionId)
        : await wxLogin.poll(task.session);
}
async function confirm(task: Task): Promise<void> {
    if (task.status !== 'authorized') throw new Error('Waiting for scan authorization');
    if (task.externalSessionId) {
        const source = externalCode.getSource();
        const product = source?.product || externalCode.DEFAULT_PRODUCT;
        const snapshot = task.accountSnapshot || new Set<string>();
        // 控制台扫码在 authorized 之后必须再确认一次才会真正建号（PrepareSession + ManualAuth）。
        await externalCode.confirmExternalQrSession(task.externalSessionId);
        // 建号落库可能有延迟：轮询几次再判定失败。
        let ref = '';
        let accounts: any[] = [];
        for (let attempt = 0; attempt < 6 && !ref; attempt++) {
            if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1500));
            accounts = await externalCode.listExternalAccounts();
            ref = externalCode.resolveExternalAccountRef(accounts, snapshot, product, task.createdAt);
        }
        if (!ref) {
            console.error(`[微信登录] 外部取码服务未找到账号：product=${product} since=${task.createdAt} accounts=${JSON.stringify(accounts.map((account: any) => ({ id: account.id, product: account.scanProduct, updatedAt: account.updatedAt })))}`);
            throw new Error('扫码已授权，但未在外部取码服务找到对应账号，请重新扫码');
        }
        const matched = accounts.find((account: any) => account.id === ref);
        task.externalRef = ref;
        task.session.nickname = matched?.displayName || task.session.nickname;
        task.status = 'ready_for_code';
        return;
    }
    await wxLogin.confirm(task.session);
    task.status = 'ready_for_code';
}
async function consumeCode(task: Task): Promise<void> {
    if (task.status !== 'ready_for_code') throw new Error('Login code is not ready');
    task.code = task.externalRef
        ? await externalCode.fetchExternalGameCode({ yybRef: task.externalRef })
        : await wxLogin.issueCode(task.session, TARGET_APP_ID);
}

function mountWxLoginRoutes(app: Application, ctx: AdminContext): void {
    app.use('/api/wx-login', createAuthRequired(ctx));

    // 渠道列表由注册表下发：顺序、展示名、失效标记都在后端一处维护。
    app.get('/api/wx-login/channels', (_req, res) => {
        res.json({ ok: true, data: { channels: listChannels(), default_channel: getChannel().id } });
    });

    app.post('/api/wx-login/tasks', async (req, res) => {
        if (req.body?.app_id && req.body.app_id !== TARGET_APP_ID) return res.status(400).json({ ok: false, error: 'Unsupported app_id' });
        const requested = req.body?.channel;
        if (requested !== undefined && typeof requested !== 'string') return res.status(400).json({ ok: false, error: 'Unsupported channel' });
        const channelId = typeof requested === 'string' && requested ? requested : undefined;
        if (channelId && !listChannels().some((item: any) => item.id === channelId)) {
            return res.status(400).json({ ok: false, error: 'Unsupported channel' });
        }
        // 失效渠道在界面上已置灰，这里再挡一次，避免绕过前端拿到必然失败的二维码。
        if (channelId && !isChannelAvailable(channelId)) {
            return res.status(400).json({ ok: false, error: '该扫码渠道已停用，请改用腾讯手游助手或雷电模拟器' });
        }
        try {
            const task = await createTask(channelId);
            tasks.set(task.id, task);
            res.json({ ok: true, data: { ...publicTask(task), qr_url: `/api/wx-login/tasks/${task.id}/qr` } });
        } catch (error: any) {
            res.status(502).json({ ok: false, error: error.message });
        }
    });
    app.get('/api/wx-login/tasks/:taskId/qr', (req, res) => { const task = findTask(req, res); if (task) res.type('jpeg').send(task.qr); });
    app.delete('/api/wx-login/tasks/:taskId', (req, res) => {
        const task = tasks.get(String(req.params.taskId || ''));
        if (!task) return res.status(404).json({ ok: false, error: 'Login task not found or expired' });
        destroy(task);
        return res.json({ ok: true });
    });
    app.get('/api/wx-login/tasks/:taskId/status', async (req, res) => { const task = findTask(req, res); if (!task) return; try { if (!task.pending) task.pending = poll(task).finally(() => { task.pending = undefined; }); await task.pending; const data = publicTask(task); if (task.status === 'cancelled' || task.status === 'expired') destroy(task); res.json({ ok: true, data }); } catch (error: any) { task.status = 'failed'; destroy(task); res.status(502).json({ ok: false, error: error.message }); } });
    app.post('/api/wx-login/tasks/:taskId/confirm', async (req, res) => { const task = findTask(req, res); if (!task) return; try { if (!task.pending) task.pending = confirm(task).finally(() => { task.pending = undefined; }); await task.pending; res.json({ ok: true, data: publicTask(task) }); } catch (error: any) { task.status = 'failed'; destroy(task); res.status(502).json({ ok: false, error: error.message }); } });
    app.post('/api/wx-login/tasks/:taskId/code', async (req, res) => {
        const task = findTask(req, res);
        if (!task) return;
        try {
            if (!task.pending) task.pending = consumeCode(task).finally(() => { task.pending = undefined; });
            await task.pending;
            // 续期凭据随 Code 一起下发：前端在新增/重新登录账号时一并提交，之后就能免扫码续期。
            // 外部取码源没有本地长效凭据，只下发 yybRef，掉线时由外部服务换 Code。
            // 本地渠道则把渠道标识随凭据一起落库：续期端点按渠道分派，一次性票据渠道跳过自动连回。
            const channel = getChannel(task.session.channel);
            const credential: any = task.externalRef
                ? { wxid: '', refreshtoken: '', accesstoken: '', loginBuffer: '', expires_in: 0, expires_at: 0, yybRef: task.externalRef }
                : {
                    wxid: task.session.openid || '',
                    refreshtoken: task.session.refreshtoken || '',
                    accesstoken: task.session.accesstoken || '',
                    loginBuffer: task.session.loginBuffer || '',
                    expires_in: Number(task.session.expires_in) || 0,
                    expires_at: Number(task.session.expires_at) || 0,
                    wxCredentialRefreshedAt: Number(task.session.expires_at) ? Date.now() : 0,
                    wxLoginProvider: channel.id,
                    canRefresh: channel.canRefresh,
                    hostAppId: task.session.hostAppId || '',
                    // 应用宝渠道的注册 guid 随凭据落库（审计与风控留痕），旧渠道为空串。
                    wxLoginGuid: String(task.session.providerData?.guid || ''),
                };
            const body: any = (req.body && typeof req.body === 'object') ? req.body : {};
            const accountId = String(body.account_id || body.accountId || '').trim();
            // 只要拿到长效凭证就写回：部分环境不回传 refreshtoken，
            // 但 loginBuffer 仍可直接换 Code，不能因为缺 refreshtoken 就丢掉整套凭据。
            let credentialSaveError = '';
            let codeSavedToAccount = false;
            if (accountId && (credential.refreshtoken || credential.loginBuffer || (credential as any).yybRef)) {
                // 编辑重扫场景：直接把新凭据写回账号，避免只更新 Code 导致下次续期用旧 token。
                try {
                    store.addOrUpdateAccount({
                        id: accountId,
                        code: task.code,
                        wxid: credential.wxid,
                        refreshtoken: credential.refreshtoken,
                        accesstoken: credential.accesstoken,
                        loginBuffer: credential.loginBuffer,
                        wxLoginProvider: credential.wxLoginProvider,
                        wxLoginGuid: credential.wxLoginGuid,
                        expires_in: credential.expires_in,
                        expires_at: credential.expires_at,
                        wxCredentialRefreshedAt: (credential as any).wxCredentialRefreshedAt,
                        wxCredentialLastAttemptAt: Date.now(),
                        wxCredentialRefreshError: '',
                        ...((credential as any).yybRef ? { yybRef: (credential as any).yybRef } : {}),
                    });
                    codeSavedToAccount = true;
                } catch (error: any) {
                    // 账号不存在时 addOrUpdateAccount 是静默跳过（不抛错），能走到这里
                    // 说明是写盘失败：长效凭据没落盘，重启后必然丢，不能回报成功让前端
                    // 以为免扫码续期已经生效。同时把原因落日志，别只靠前端 toast。
                    credentialSaveError = String((error && error.message) || error);
                    console.error(`[微信登录] 账号 ${accountId} 长效凭据保存失败：${credentialSaveError}`);
                }
            }
            // 告诉前端这次 Code 是否已经随长效凭据写回账号：编辑态重扫时
            // POST /api/accounts 会收到同一个 Code，不能因此被当成「用过旧码」拒绝。
            const data = { openid: task.session.openid, app_id: TARGET_APP_ID, code: task.code, nickname: task.session.nickname || '', credential, code_saved: codeSavedToAccount, err_msg: 'login:ok' };
            destroy(task);
            if (credentialSaveError) {
                return res.status(500).json({ ok: false, error: `凭据保存失败，请重试：${credentialSaveError}` });
            }
            res.json({ ok: true, data });
        } catch (error: any) {
            task.status = 'failed';
            destroy(task);
            res.status(502).json({ ok: false, error: error.message });
        }
    });
}
module.exports = { mountWxLoginRoutes };
