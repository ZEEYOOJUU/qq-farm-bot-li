const test = require('node:test');
const assert = require('node:assert/strict');

/**
 * 外部取码服务（YYB-Go-Enhanced）接入测试。
 *
 * external-code 在模块加载时 require models/store，这里用 require.cache 注入假 store，
 * 避免测试碰到真实数据目录；每个用例都重新加载模块以切换登录设置。
 */
function loadExternalCode(settings) {
    const storePath = require.resolve('../dist/models/store');
    const modulePath = require.resolve('../dist/services/wx-login/external-code');
    const previousStore = require.cache[storePath];
    require.cache[storePath] = {
        id: storePath,
        filename: storePath,
        loaded: true,
        exports: { getLoginSettings: () => settings },
    };
    delete require.cache[modulePath];
    const loaded = require(modulePath);
    if (previousStore) require.cache[storePath] = previousStore;
    else delete require.cache[storePath];
    return loaded;
}

function stubFetch(handler) {
    const original = global.fetch;
    const calls = [];
    global.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return handler(String(url), init);
    };
    return { calls, restore: () => { global.fetch = original; } };
}

test('未配置外部取码地址时不算可用取码源', () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: '', token: '' } });
    assert.equal(external.hasExternalCodeSource({ yybRef: '1' }), false);
});

test('配置了地址但账号未绑定 ref 时不算可用取码源', () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010', token: '' } });
    assert.equal(external.hasExternalCodeSource({ platform: 'wx' }), false);
    assert.equal(external.hasExternalCodeSource({ platform: 'wx', yybRef: '1' }), true);
});

test('取码成功时返回 code，并带上协议令牌与目标 appid', async () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010/', token: 'secret-token' } });
    const fetchStub = stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ code: 0, msg: 'success', data: { result: { code: 'game-code-value', errMsg: 'login:ok' } } }),
    }));
    try {
        const code = await external.fetchExternalGameCode({ yybRef: 'pcmgr:625097569' });
        assert.equal(code, 'game-code-value');
        assert.equal(fetchStub.calls.length, 1);
        assert.equal(fetchStub.calls[0].url, 'http://127.0.0.1:3010/wxapp/getCode');
        assert.equal(fetchStub.calls[0].init.method, 'POST');
        assert.equal(fetchStub.calls[0].init.headers.Authorization, 'Bearer secret-token');
        assert.deepEqual(JSON.parse(fetchStub.calls[0].init.body), {
            ref: 'pcmgr:625097569',
            app_id: 'wx5306c5978fdb76e4',
        });
    } finally {
        fetchStub.restore();
    }
});

test('未配置协议令牌时不带 Authorization 头', async () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010', token: '' } });
    const fetchStub = stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: { result: { code: 'code-value' } } }),
    }));
    try {
        await external.fetchExternalGameCode({ yybRef: '1' });
        assert.equal(fetchStub.calls[0].init.headers.Authorization, undefined);
    } finally {
        fetchStub.restore();
    }
});

test('HTTP 非 2xx 时抛出状态码', async () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010', token: '' } });
    const fetchStub = stubFetch(async () => ({ ok: false, status: 401, json: async () => ({}) }));
    try {
        await assert.rejects(
            () => external.fetchExternalGameCode({ yybRef: '1' }),
            /HTTP 401/,
        );
    } finally {
        fetchStub.restore();
    }
});

test('响应里没有 code 时抛出上游原因', async () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010', token: '' } });
    const fetchStub = stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ code: 0, msg: 'success', data: { result: { code: '', errMsg: 'session expired' } } }),
    }));
    try {
        await assert.rejects(
            () => external.fetchExternalGameCode({ yybRef: '1' }),
            /session expired/,
        );
    } finally {
        fetchStub.restore();
    }
});

test('账号未绑定 ref 时直接抛错，不发请求', async () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010', token: '' } });
    const fetchStub = stubFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    try {
        await assert.rejects(() => external.fetchExternalGameCode({ platform: 'wx' }), /未绑定/);
        assert.equal(fetchStub.calls.length, 0);
    } finally {
        fetchStub.restore();
    }
});

const FULL_SOURCE = {
    wxCodeSource: {
        baseUrl: 'http://127.0.0.1:3010',
        token: 'protocol-token',
        product: 'pcmgr',
        integrationToken: 'integration-token',
    },
};

test('创建扫码会话：返回 session id 与二维码，并带上渠道', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ code: 0, data: { session_id: 'sid-1', image_base64: 'data:image/jpeg;base64,QUJD', product: 'pcmgr' } }),
    }));
    try {
        const session = await external.createExternalQrSession();
        assert.equal(session.sessionId, 'sid-1');
        assert.equal(session.qr.toString('utf8'), 'ABC');
        assert.equal(fetchStub.calls[0].url, 'http://127.0.0.1:3010/wx/qrcodeauth?as_base64=true');
        assert.equal(fetchStub.calls[0].init.headers.Authorization, 'Bearer protocol-token');
        assert.deepEqual(JSON.parse(fetchStub.calls[0].init.body), { product: 'pcmgr' });
    } finally {
        fetchStub.restore();
    }
});

test('创建扫码会话：缺少 session_id 或二维码时抛错', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async () => ({ ok: true, status: 200, json: async () => ({ data: {} }) }));
    try {
        await assert.rejects(() => external.createExternalQrSession(), /session_id/);
    } finally {
        fetchStub.restore();
    }
});

test('轮询状态映射成本仓库的 ScanStatus', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const cases = [
        ['pending', 'waiting'],
        ['scanned', 'scanned'],
        ['authorized', 'authorized'],
        ['expired', 'expired'],
        ['cancelled', 'cancelled'],
    ];
    for (const [remote, expected] of cases) {
        const fetchStub = stubFetch(async () => ({ ok: true, status: 200, json: async () => ({ data: { status: remote } }) }));
        try {
            assert.equal(await external.pollExternalQrSession('sid-1'), expected);
            assert.equal(fetchStub.calls[0].url, 'http://127.0.0.1:3010/wx/qrcodeauth/sid-1/poll');
        } finally {
            fetchStub.restore();
        }
    }
});

test('轮询遇到未知状态时抛错', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async () => ({ ok: true, status: 200, json: async () => ({ data: { status: 'weird' } }) }));
    try {
        await assert.rejects(() => external.pollExternalQrSession('sid-1'), /无法识别/);
    } finally {
        fetchStub.restore();
    }
});

test('账号列表用集成令牌鉴权并解析字段', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
            code: 0,
            data: { count: 1, items: [{ id: 1, display_name: '诗酒趁年华', openid_masked: 'pcmgr:***7569', scan_product: 'pcmgr', status: 'alive', updated_at: 1796999231 }] },
        }),
    }));
    try {
        const accounts = await external.listExternalAccounts();
        assert.equal(fetchStub.calls[0].init.headers.Authorization, 'Bearer integration-token');
        assert.deepEqual(accounts, [{
            id: '1',
            scanProduct: 'pcmgr',
            updatedAt: 1796999231,
            displayName: '诗酒趁年华',
            openidMasked: 'pcmgr:***7569',
            status: 'alive',
        }]);
    } finally {
        fetchStub.restore();
    }
});

test('未配置集成令牌时账号列表直接抛错', async () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010', token: '', product: 'pcmgr', integrationToken: '' } });
    const fetchStub = stubFetch(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    try {
        await assert.rejects(() => external.listExternalAccounts(), /集成令牌/);
        assert.equal(fetchStub.calls.length, 0);
    } finally {
        fetchStub.restore();
    }
});

test('定位 ref：新账号优先于刚更新的旧账号', () => {
    const external = loadExternalCode(FULL_SOURCE);
    const since = 1796999000000;
    const accounts = [
        { id: '1', scanProduct: 'pcmgr', updatedAt: 1796999500, displayName: '旧账号', openidMasked: '', status: 'alive' },
        { id: '2', scanProduct: 'pcmgr', updatedAt: 1796999400, displayName: '新账号', openidMasked: '', status: 'alive' },
    ];
    assert.equal(external.resolveExternalAccountRef(accounts, new Set(['1']), 'pcmgr', since), '2');
});

test('定位 ref：同一微信重复扫码时取最近更新的账号', () => {
    const external = loadExternalCode(FULL_SOURCE);
    const since = 1796999000000;
    const accounts = [
        { id: '1', scanProduct: 'pcmgr', updatedAt: 1796999200, displayName: '账号A', openidMasked: '', status: 'alive' },
        { id: '2', scanProduct: 'pcmgr', updatedAt: 1796999500, displayName: '账号B', openidMasked: '', status: 'alive' },
    ];
    assert.equal(external.resolveExternalAccountRef(accounts, new Set(['1', '2']), 'pcmgr', since), '2');
});

test('定位 ref：渠道不匹配或早于扫码时间时返回空串', () => {
    const external = loadExternalCode(FULL_SOURCE);
    const since = 1796999000000;
    const otherChannel = [{ id: '1', scanProduct: 'gameassist', updatedAt: 1796999500, displayName: '', openidMasked: '', status: 'alive' }];
    assert.equal(external.resolveExternalAccountRef(otherChannel, new Set(), 'pcmgr', since), '');
    const stale = [{ id: '1', scanProduct: 'pcmgr', updatedAt: 1796990000, displayName: '', openidMasked: '', status: 'alive' }];
    assert.equal(external.resolveExternalAccountRef(stale, new Set(), 'pcmgr', since), '');
});
