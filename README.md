# eva-uni

`eva-uni` 是一个最小、通用的 uni-app x 移动端项目脚手架，用于快速建立带登录、国际化、统一请求配置和基础导航的新项目。

脚手架不包含具体业务数据、真实服务地址、租户信息或登录凭据。

## 技术栈

- uni-app x
- UTS / `.uvue`
- Vue 3 组合式 API
- RiceUI 1.2.1
- App 蒸汽模式，视图层目标为字节码

建议使用 HBuilderX 5.03 或更高版本；当前 RiceUI 的 `uni-app-x` 引擎要求为 `^5.03`。

## 页面

- `/pages/login/login`：基础账号密码登录
- `/pages/home/home`：Welcome 首页
- `/pages/profile/profile`：头像、姓名、账号和退出登录

底部导航由 `components/app-tabbar/app-tabbar.uvue` 提供，只包含首页和我的。

## 认证方式

本分支固定使用 JWT，服务端启用 eva-web-auth-jwt。HBuilderX 和命令行编译同一套代码，切换分支后需重新登录。

命令行构建使用系统临时目录，仅复制 uni-app x 入口和源码，避免混入并存的 Vue 2 入口。输出的 EVA_H5_BUILD 是本次产物目录。

```powershell
$env:UNI_HBUILDERX_PLUGINS = 'D:\Devapp\HBuilderX\plugins'
node scripts/build-auth.cjs
```

## 配置 API 与会话

在 `common/config/request-config.uts` 设置 `API_BASE_URL`（服务端源，不含 `/api`）、`REQUEST_TIMEOUT` 及可选的 `API_TENANT_CODE`。Web 留空时走同源，App 和小程序需填写可信 HTTPS 服务端。跨域的 H5 服务端需明确允许前端源、凭据和 `X-EVA-Request`、`device`、`version` 请求头，并向浏览器暴露 `X-EVA-Auth-Rejected` 响应头。

| 环境 | 登录 | 会话保存与发送 |
| --- | --- | --- |
| H5 | `POST /api/auth/login` | HttpOnly Cookie，由浏览器发送；页面 JavaScript 仅保存资料 |
| Android / iOS | `POST /api/auth/native/login` | Android Keystore 加密保存，iOS Keychain 本机解锁可用；请求通过 Bearer 发送 |
| 小程序 | `POST /api/auth/native/login` | 仅保存在运行时内存；进程关闭后重新登录 |

密码输入按 UTF-8 取一次小写 MD5 十六进制摘要，保持与 EVA 注册和 PC 登录一致。登录参数为 `account`、`password` 和可选的 `tenantCode`。登录与 `GET /api/auth/session` 返回 `data.user_info`。`common/utils/request.uts` 统一处理登录、当前会话、业务请求和退出，按 EVA 的布尔 `success` 判断业务结果。

### JWT

原生普通请求使用 AT。仅当接口返回 HTTP 200 或 401、业务码 0x000-00005 且 X-EVA-Auth-Rejected 为 1 时，才以 RT 调用 POST /api/auth/getAlpha，同一登录代的并发调用共享一次换发。原生将 access_token 和 refresh_token 作为一条记录替换，退出优先使用 RT。H5 仅由浏览器收发 HttpOnly Cookie；前端不解析、不持久化 JWT。小程序不写明文存储，进程退出后需重新登录。

刷新后回读会话。409 仅复核一次，H5 不清除其他标签页可能已获得的新 Cookie；原生如确认现有凭据失效，返回登录页。网络错误、服务暂不可用、资源拒绝均不视为身份失效。权限版本撤销、账号锁定等明确终止信号不续签。仅原生同一身份下的 GET 可以重试一次，写请求由用户重新提交。

### 退出和多标签页

H5 标签页以非秘密变更序号同步身份。登录和退出会使其他标签页的旧表单与在途响应失效，并重新读取会话。

显式退出使用当前凭据调用 `POST /api/auth/logout`，同时清理本机登录状态。网络中断时显示撤销尚未确认。H5 下次手动登录前会先确认上次退出结果。JWT 模式下，若同一身份连续两次退出都明确拒绝旧 Cookie，且每次回读会话都明确提示凭据失效，可以手动重新登录；在新登录成功前保留撤销待确认标记，禁止静默恢复。原生不会把 RT 用于 GET 会话复核。接口权限不足或服务暂时不可用时保留当前身份。用户语言设置独立保存。

## 国际化

语言资源位于：

- `common/i18n/zh-CN.uts`
- `common/i18n/en-US.uts`

公共能力位于 `common/i18n/index.uts`：

- `getLocale()`：获取当前语言
- `setLocale(locale)`：设置并持久化语言
- `translate(key)`：读取文案
- `localeVersion`：响应语言变化，供页面计算属性依赖

默认语言为 `zh-CN`。当前语言保存在本地，重新打开应用后继续使用。当前语言缺少文案时回退到简体中文，默认语言仍缺少时返回文案 key。

新增文案必须同时添加中英文键值，并在页面中通过 `translate` 获取。不得在页面和组件中散落用户可见文案。

## 新增页面与导航

1. 在 `pages` 下创建 `.uvue` 页面。
2. 在 `pages.json` 注册页面。
3. 在 `common/config/route-config.uts` 添加路由常量。
4. 若需要底部导航，在 `components/app-tabbar/app-tabbar.uvue` 中增加入口。
5. 需要登录保护的页面在 `onShow` 中调用 `restoreSession()`，加载期间先渲染页面外壳。
6. 需要滚动时使用 `scroll-view` 等 uni-app x 支持的容器。

## 运行

使用 HBuilderX 导入项目后，可从“运行”菜单选择：

- 运行到 Web
- 运行到 Android App
- 运行到微信小程序

也可使用 HBuilderX 5.0 以上版本的 CLI：

```shell
cli project open --path C:\home\workspace\jingmin\eva-uni
cli launch web --project eva-uni
```

运行协议回归测试使用 Node.js 24 或更新版本，执行 `node --test tests/auth-contract.test.cjs`。完成 H5 正式构建后，将环境变量 EVA_H5_BUILD 指向本次产物目录。在装有 Python Playwright 和 Edge 的环境执行 `python tests/h5_session_smoke.py`，可用本地模拟 API 检验登录、HttpOnly Cookie 恢复和退出。跨站部署和原生凭据保存需在实际目标环境验收。

## 开发约定

- 用户可见文案必须走国际化资源。
- API URL 和路径必须集中配置。
- 请求必须走统一请求工具。
- 页面路由必须集中配置。
- 不得写死账号、密码、Token、租户或业务数据。
- Token 和密码不得输出到日志。
- 新页面必须注册到 `pages.json`。
- UI 优先使用 RiceUI。
- 使用 UTS 强类型写法。
- 页面行为必须通过 HBuilderX 实际运行验证。
- Git 提交信息使用汉字。
