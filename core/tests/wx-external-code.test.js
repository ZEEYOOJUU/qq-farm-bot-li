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
        username: 'admin',
        password: 'secret',
    },
};

function loginResponse() {
    return {
        ok: true,
        status: 200,
        headers: new Headers({ 'set-cookie': 'yyb_session=abc; Path=/' }),
        json: async () => ({ code: 0, msg: 'success' }),
    };
}

test('创建扫码会话：先登录控制台再创建会话并下载二维码', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async (url) => {
        if (url.endsWith('/login')) return loginResponse();
        if (url.endsWith('/qr')) {
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ code: 0, data: { session_id: 'sid-1', image_url: '/qr/sid-1/image', product: 'pcmgr' } }),
            };
        }
        return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => Buffer.from('IMAGE') };
    });
    try {
        const session = await external.createExternalQrSession();
        assert.equal(session.sessionId, 'sid-1');
        assert.equal(session.qr.toString('utf8'), 'IMAGE');
        assert.deepEqual(fetchStub.calls.map(call => call.url), [
            'http://127.0.0.1:3010/login',
            'http://127.0.0.1:3010/qr',
            'http://127.0.0.1:3010/qr/sid-1/image',
        ]);
        assert.deepEqual(JSON.parse(fetchStub.calls[0].init.body), { username: 'admin', password: 'secret' });
        assert.deepEqual(JSON.parse(fetchStub.calls[1].init.body), { product: 'pcmgr' });
        assert.equal(fetchStub.calls[1].init.headers.Cookie, 'yyb_session=abc');
    } finally {
        fetchStub.restore();
    }
});

test('创建扫码会话：会话直接带 image_base64 时不再下载', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async (url) => {
        if (url.endsWith('/login')) return loginResponse();
        return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({ code: 0, data: { session_id: 'sid-2', image_base64: 'data:image/jpeg;base64,QUJD' } }),
        };
    });
    try {
        const session = await external.createExternalQrSession();
        assert.equal(session.qr.toString('utf8'), 'ABC');
        assert.equal(fetchStub.calls.length, 2);
    } finally {
        fetchStub.restore();
    }
});

test('创建扫码会话：未配置登录账号时直接抛错', async () => {
    const external = loadExternalCode({ wxCodeSource: { baseUrl: 'http://127.0.0.1:3010', token: '', product: 'pcmgr', integrationToken: '', username: '', password: '' } });
    const fetchStub = stubFetch(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({}) }));
    try {
        await assert.rejects(() => external.createExternalQrSession(), /登录账号/);
        assert.equal(fetchStub.calls.length, 0);
    } finally {
        fetchStub.restore();
    }
});

test('创建扫码会话：缺少 session_id 时抛错', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async (url) => {
        if (url.endsWith('/login')) return loginResponse();
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: {} }) };
    });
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
        const fetchStub = stubFetch(async (url) => {
            if (url.endsWith('/login')) return loginResponse();
            return { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: { status: remote } }) };
        });
        try {
            assert.equal(await external.pollExternalQrSession('sid-1'), expected);
            const pollCall = fetchStub.calls[fetchStub.calls.length - 1];
            assert.equal(pollCall.url, 'http://127.0.0.1:3010/qr/sid-1/poll');
            assert.equal(pollCall.init.headers.Cookie, 'yyb_session=abc');
        } finally {
            fetchStub.restore();
        }
    }
});

test('轮询遇到未知状态时抛错', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async (url) => {
        if (url.endsWith('/login')) return loginResponse();
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: { status: 'weird' } }) };
    });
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

test('确认授权：带会话 Cookie 调用 /qr/{sid}/confirm', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async (url) => {
        if (url.endsWith('/login')) return loginResponse();
        return { ok: true, status: 200, headers: new Headers(), text: async () => '{"code":0,"msg":"success"}' };
    });
    try {
        await external.confirmExternalQrSession('sid-1');
        const call = fetchStub.calls[fetchStub.calls.length - 1];
        assert.equal(call.url, 'http://127.0.0.1:3010/qr/sid-1/confirm');
        assert.equal(call.init.method, 'POST');
        assert.equal(call.init.headers.Cookie, 'yyb_session=abc');
    } finally {
        fetchStub.restore();
    }
});

test('确认授权：上游拒绝时抛出原因', async () => {
    const external = loadExternalCode(FULL_SOURCE);
    const fetchStub = stubFetch(async (url) => {
        if (url.endsWith('/login')) return loginResponse();
        return {
            ok: false,
            status: 409,
            headers: new Headers(),
            text: async () => '{"code":409,"msg":"buffer not ready: QR session is not authorized yet"}',
        };
    });
    try {
        await assert.rejects(() => external.confirmExternalQrSession('sid-1'), /buffer not ready/);
    } finally {
        fetchStub.restore();
    }
});
