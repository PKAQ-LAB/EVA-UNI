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

## 配置 API

所有请求配置位于：

`common/config/request-config.uts`

接入项目时需要配置：

- `API_BASE_URL`：目标环境的 API 基础地址
- `REQUEST_TIMEOUT`：请求超时时间
- `API_TENANT_ENABLED`：是否发送租户请求头
- `API_TENANT_ID`：目标租户编号；未启用时保持空字符串
- `API_SUCCESS_CODE`：后台业务成功码
- `API_UNAUTHORIZED_CODE`：后台未授权业务码

新增接口路径时，在该文件中添加以 `API_PATH_` 开头的常量。页面和组件不得直接写完整 URL 或接口路径。

## 统一请求

后台请求统一使用：

`common/utils/request.uts`

请求工具支持 GET、POST、PUT、DELETE 和 JSON 请求，并负责：

- 自动携带真实登录 Token
- 可选租户请求头
- HTTP 状态判断
- 业务状态码判断
- 未授权时清除登录态并返回登录页
- 网络错误和通用失败文案
- 开发环境脱敏日志

默认登录响应应在 `data.accessToken` 或 `data.token` 返回 Token。当前用户接口可返回 `name`、`nickname` 和 `avatar`。如果目标后台结构不同，应只在登录适配层调整字段解析。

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
5. 需要登录保护的页面在 `onShow` 中调用 `requireLogin()`。
6. 需要滚动时使用 `scroll-view` 等 uni-app x 支持的容器。

## 登录态

登录信息统一由 `common/utils/auth.uts` 管理，包括 Token、账号、姓名和头像。

- 登录成功后使用 `saveAuthUser` 保存必要信息。
- 用户资料更新使用 `updateAuthProfile`。
- 受保护页面使用 `requireLogin`。
- 后台业务未授权时，请求工具自动清理登录态。
- 退出登录无论后台接口是否成功，都会清理本地用户信息并重新进入登录页。
- 语言设置不属于登录信息，退出时不会删除。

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

实际运行和打包前，应先填写目标项目的 API 地址，并按目标后台响应结构调整登录字段解析。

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

