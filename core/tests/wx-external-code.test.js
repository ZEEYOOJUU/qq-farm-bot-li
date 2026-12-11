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
