# 外部微信取码服务（YYB-Go-Enhanced）

## 为什么需要它

2026-12 起微信收紧了应用宝（YYB）的网页 OAuth：qrconnect 扫码后回调
`https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_oauth` 不再下发 `openid` /
`accesstoken`，一律返回：

```
403 {"code":-107,"msg":"RC_NO_AUTH_ERR","user_info":null,"ext_info":null}
```

已用真实扫码验证过：扫码后 35 秒内拿到的全新一次性 `wx_code` 也是同样响应，
假 code、空 code、换 UA、加 Referer、加 appid、去 state 全部一致；出口 IP 是
家宽、备用网关 `yybadaccess.sparta.html5.qq.com` 直接被 nginx 拦。本仓库、
404 分支与 YYB-Go-Enhanced 三套实现逐行相同的 `confirm()` 都在同一处失败。

所以本仓库的微信登录改为向外部服务取 Code：外部服务用仍然可用的渠道
（电脑管家 / 手游助手 / QQ 浏览器 / 雷电）拿授权，再由它的 `/wxapp/getCode`
换出小游戏 `wx.login` Code，本仓库只消费这个 Code。

## 部署外部服务

外部服务是 [YYB-Go-Enhanced](https://github.com/525815266/YYB-Go-Enhanced)，
官方镜像在 ghcr（NAS 上只有 `*.docker.io` 被墙，ghcr 可达）。

```yaml
services:
  yyb-go:
    image: ghcr.io/525815266/yyb-go-enhanced:latest
    container_name: yyb-go
    restart: unless-stopped
    ports:
      - "3010:8000"
    volumes:
      - ./data:/app/resource
    environment:
      - TZ=Asia/Shanghai
      - YYB_BIND_ADDRESS=0.0.0.0
      - YYB_PORT=8000
      - YYB_AUTH_DRIVER=sqlite
      - YYB_COOKIE_SECURE=false
      - YYB_ADMIN_USER=${YYB_ADMIN_USER}
      - YYB_ADMIN_PASSWORD=${YYB_ADMIN_PASSWORD}
      - YYB_PROTOCOL_TOKEN=${YYB_PROTOCOL_TOKEN}
      - YYB_INTEGRATION_TOKEN=${YYB_INTEGRATION_TOKEN}
```

首次启动前初始化数据目录权限（镜像以非 root 用户 `yyb` 运行）：

```bash
mkdir -p data/db data/avatars data/qr
docker run --rm --user 0 --entrypoint sh \
  -v "$PWD/data:/app/resource" ghcr.io/525815266/yyb-go-enhanced:latest \
  -c 'chown -R yyb:yyb /app/resource && chmod -R u+rwX /app/resource'
docker compose up -d
```

三个令牌/账号的用途：

| 变量 | 用途 |
| --- | --- |
| `YYB_ADMIN_USER` / `YYB_ADMIN_PASSWORD` | 控制台登录。面板扫码走控制台流程，需要它拿会话 Cookie |
| `YYB_PROTOCOL_TOKEN` | 协议接口（`/wx/*`、`/wxapp/*`）的 Bearer 令牌，掉线换码用 |
| `YYB_INTEGRATION_TOKEN` | 集成接口（`/integration/accounts`）的 Bearer 令牌，扫码后定位账号用 |

> `YYB_INTEGRATION_TOKEN` 必须显式写进 compose 的 `environment`：只加进 `.env`
> 不会传进容器，且需要 `--force-recreate` 重建才生效。

外部服务自己的保活与多渠道编队由它负责，本仓库不干预。

## 配置本仓库

**设置 → 登录设置**，填这几项后点「保存登录设置」：

| 字段 | 说明 |
| --- | --- |
| 外部取码服务地址（微信） | 例如 `http://192.168.2.3:3010` |
| 外部取码服务协议令牌 | 外部服务的 `YYB_PROTOCOL_TOKEN` |
| 扫码渠道（可选） | 默认 `pcmgr`（腾讯电脑管家）。可选 `gameassist` / `ldplayer`；**不要填 `appstore`**，那条链路已失效 |
| 外部取码服务集成令牌 | 外部服务的 `YYB_INTEGRATION_TOKEN` |
| 外部取码服务登录账号 / 密码 | 外部服务控制台的用户名与密码 |

配置存在 `store.json` 的 `loginSettings.wxCodeSource`。没配地址时，微信扫码
与掉线换码都走本仓库原有实现（那条链路当前拿不到凭据）。

## 面板扫码登录

**账号管理 → 添加账号 → 微信扫码登录**，之后全程在面板内完成：

1. 面板出二维码（来自外部服务的控制台扫码会话）
2. 微信扫码并在手机上点「确认登录」
3. 状态自动推进 `等待扫码 → 已扫码 → 已授权`
4. 授权后自动建号、定位账号、取 Code，账号创建完成

账号创建时会自动写入 `yybRef`（外部服务里的账号 ref），之后掉线自动换码，
不需要再扫码。

## 掉线自动换码

账号绑定了 `yybRef` 且外部服务已配置时：

- 掉线 → 自动向外部服务要新 Code → 重连（零人工介入）
- 手动续期（账号卡片的「续期」按钮）也走外部服务
- 不再滚本地 `refreshtoken`：令牌在外部服务侧，由它的保活负责

面板上的「访问凭证剩余 xx 小时」按本仓库默认 2 小时 TTL 估算，**不是外部服务
凭据的真实寿命**（外部服务的授权通常长得多）。显示到期时点「立即补 Code」会
向外部服务取新 Code 并重连。

## 手动绑定已有账号

已经在外部服务里建好的账号，可以在本仓库手动绑定：

**账号管理 → 编辑账号 → 外部取码账号 ref**（仅微信账号显示），填外部服务里的
账号 ID（数字）或 OpenID，保存即可。留空保存即解除绑定。

## 工作原理

面板扫码的完整链路（全部由本仓库代理，前端接口形状不变）：

```
POST /login                    外部服务控制台登录，拿会话 Cookie（缓存 30 分钟）
POST /qr                       {"product":"pcmgr"} → session_id
GET  /qr/{sid}/image           下载二维码
GET  /qr/{sid}/poll            长轮询：pending / scanned / authorized
POST /qr/{sid}/confirm         确认授权并建号（PrepareSession + ManualAuth）
GET  /integration/accounts     按渠道 + 更新时间定位刚扫码的账号 ref
POST /wxapp/getCode            {"ref","app_id":"wx5306c5978fdb76e4"} → 小游戏 Code
```

掉线换码只走最后一步。

两个容易踩的点：

- **协议级 `/wx/qrcodeauth` 授权后不会建号**。它只需要协议令牌、不需要登录，
  但只授权不建号，账号表不会有任何变化。建号只在控制台 `/qr` 流程里发生，
  所以面板扫码必须走控制台流程。
- **`/qr/{sid}/confirm` 只能在 authorized 之后调用**。未授权时它返回
  `409 buffer not ready: QR session is not authorized yet`。

## 排查

| 现象 | 原因 |
| --- | --- |
| `WeChat authorization callback failed (HTTP 403)` | 走的还是本仓库自己的应用宝扫码（未配置外部服务，或地址为空） |
| `扫码已授权，但未在外部取码服务找到对应账号` | 建号没发生或 ref 没定位到。失败时服务端日志会打出 `product`、扫码开始时间与当时看到的账号列表（id / 渠道 / 更新时间） |
| `外部扫码确认失败（HTTP 409）` | 会话尚未授权就调了 confirm |
| `未配置外部取码服务的登录账号` | 面板扫码需要控制台会话，补上登录账号与密码 |
| `未配置外部取码服务的集成令牌` | 扫码后定位账号需要集成接口 |
| `外部取码服务返回 HTTP 401` | 协议令牌或集成令牌不对 |
| 账号显示「需手动补 Code」 | 账号没有 `yybRef`，或外部服务地址被清空 |

外部服务侧的判断依据：`docker logs yyb-go` 的访问日志里应当能看到
`POST /login` → `POST /qr` → `GET /qr/*path` → `POST /qr/{sid}/confirm`；
缺 `confirm` 就说明建号没被触发。

## 已知限制

- 依赖外部服务可用：它挂了，微信账号就无法换 Code（QQ 账号不受影响）。
- `/integration/accounts` 只返回编队主账号。外部服务里被编队合并的子账号不会
  出现在列表里，扫码定位按主账号处理。
- 渠道是全局配置（`wxCodeSource.product`），不是按账号区分。
- 外部服务自己的授权也会被微信撤销，届时需要在外部服务面板重新扫码。
