const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { stripTypeScriptTypes } = require('node:module')

// 直接加载条件编译后的请求与凭据代码，替换平台 API，不写入真实账号或访问网络。
function source(file) { return fs.readFileSync(path.join(__dirname, '..', file), 'utf8') }
const readPath = '/api/auth/session'
const user = { user_info: { account: 'fixture', name: 'Fixture' } }
function credentials(number) {
  return { access_token: 'a' + number, refresh_token: 'r' + number }
}
function ok(data) { return { code: '0000', success: true, data } }
function fail(code) { return { code, success: false, data: null } }
function compile(file, platform) {
  const lines = []
  const include = [true]
  for (const line of source(file).split(/\r?\n/)) {
    const open = line.match(/^\s*\/\/\s*#(ifdef|ifndef) (.*)$/)
    if (open) {
      const matched = open[2].split(' || ').includes(platform)
      include.push(include.at(-1) && (open[1] === 'ifdef' ? matched : !matched))
    } else if (/^\s*\/\/\s*#endif/.test(line)) { include.pop() }
    else if (include.at(-1) && !line.startsWith('import ')) { lines.push(line.replace(/^export /, '')) }
  }
  return stripTypeScriptTypes(lines.join('\n'))
}
function client(platform, store = new Map(), vault = { value: '' }) {
  const calls = []
  const queue = []
  const uni = {
    reLaunch() {},
    getAppBaseInfo: () => ({ appVersion: '1' }),
    getStorageSync: key => store.get(key) || '', removeStorageSync: key => store.delete(key),
    setStorageSync: (key, value) => store.set(key, value),
    request(req) {
      calls.push(req)
      const response = queue.shift()
      assert.notEqual(response, undefined, 'Unexpected API call: ' + req.url)
      queueMicrotask(async () => {
        const value = await response
        if (value === null) { req.fail(); return }
        req.success({ statusCode: value.status, header: value.headers, data: value.body })
      })
    }
  }
  const context = vm.createContext({ uni, Date, setTimeout, UTSJSONObject: { keys: Object.keys }, translate: key => key,
    JSON: { stringify: JSON.stringify, parseObject: JSON.parse },
    loadSecret: () => vault.value, saveSecret: next => { vault.value = next; return true } })
  const files = ['common/config/app-config.uts', 'common/config/route-config.uts', 'common/config/request-config.uts',
    'common/utils/auth-jwt.uts', 'common/utils/login-digest.uts', 'common/utils/auth.uts', 'common/utils/request.uts']
  const text = files.map(f => compile(f, platform)).join('\n').replace(/const API_BASE_URL\s*=\s*''/, "const API_BASE_URL='https://eva.invalid'")
  const api = vm.runInContext(text + '\n;({login, request, restoreSession, logout, signedOut, revokePending, getAuthAccount, credential})', context)
  function response(body, status = 200, headers = {}) {
    if (body) { Object.defineProperty(body, 'getBoolean', { value: key => body[key], configurable: true }) }
    return { body, status, headers }
  }
  function reply(body, status, headers) { queue.push(response(body, status, headers)) }
  async function signIn() {
    const pair = credentials(1)
    reply(ok({ ...user, ...(platform === 'WEB' ? {} : pair) }))
    assert.equal((await api.login('fixture', 'fixture')).success, true)
  }
  return { api, queue, reply, response, signIn, calls, store, vault }
}
for (const platform of ['WEB', 'APP-ANDROID', 'APP-IOS', 'MP-WEIXIN']) {
  test(platform + ' login, restore, local signout when offline', async () => {
    const h = client(platform)
    const web = platform === 'WEB'
    await h.signIn()
    const login = h.calls[0]
    assert.ok(login.url.endsWith(web ? '/api/auth/login' : '/api/auth/native/login'))
    assert.equal(login.data.account, 'fixture')
    assert.equal(login.header.Authorization, undefined)
    assert.equal(login.header['X-EVA-Request'], '1')
    assert.equal(login.withCredentials === true, web)
    h.reply(ok({ ...user }))
    assert.equal((await h.api.restoreSession()).success, true)
    assert.equal(h.calls[1].header.Authorization, web ? undefined : 'Bearer a1')
    assert.equal(h.api.getAuthAccount(), 'fixture')
    assert.equal([...h.store.keys()].some(k => k !== 'eva_web_identity_revision'), false)
    const boot = client(platform, h.store, h.vault)
    assert.equal(boot.api.credential('access_token'), platform.startsWith('APP') ? 'a1' : '')
    h.queue.push(null)
    assert.equal((await h.api.logout()).success, false)
    assert.equal(h.calls[2].header.Authorization, web ? undefined : 'Bearer r1')
    assert.equal(h.api.signedOut(), true)
    assert.equal(h.api.revokePending(), true)
    assert.equal(h.api.getAuthAccount(), '')
    assert.equal((await h.api.restoreSession()).success, false)
    assert.equal(h.calls.length, 3)
  })
}
test('in-flight reads cannot restore identity after logout', async () => {
  const h = client('WEB')
  await h.signIn()
  let release
  h.queue.push(new Promise(resolve => { release = resolve }))
  const stale = h.api.restoreSession()
  h.reply(ok(null))
  await h.api.logout()
  release(h.response(ok(user)))
  assert.equal((await stale).success, false)
  assert.equal(h.api.getAuthAccount(), '')
})
test('UTF-8 login wire matches PC for ASCII, Han, surrogate pairs and MD5 block boundaries',async () => {
  const crypto = require('node:crypto')
  for (const platform of ['WEB','APP-ANDROID','APP-IOS','MP-WEIXIN']) {
    const h = client(platform)
    for (const password of ['test-only','密码🙂输入','a'.repeat(55),'中'.repeat(54)+'🙂','a'.repeat(128)]) {
      h.reply(ok({...user,...credentials(1)}))
      assert.equal((await h.api.login('fixture',password)).success,true)
      assert.equal(h.calls.at(-1).data.password,crypto.createHash('md5').update(password,'utf8').digest('hex'))
    }
  }
})

test('another tab changing account invalidates the old view before a write and discards in-flight reads', async () => {
  const shared = new Map()
  const a = client('WEB',shared), b = client('WEB',shared)
  await a.signIn()
  let finish
  a.queue.push(new Promise(resolve=>{finish=resolve}))
  const stale = a.api.request({url:'/api/records',method:'GET',data:null})
  b.reply(ok({ user_info:{account:'other',name:'Other'} }))
  await b.api.login('other','else')
  finish(a.response(ok({sensitive:'from-old-request'})))
  assert.equal((await stale).success,false)
  assert.equal(a.api.getAuthAccount(),'')
  const write = await a.api.request({url:'/api/records',method:'POST',data:{old:true}})
  assert.equal(write.success,false)
  assert.equal(a.calls.filter(req=>req.method==='POST' && req.url.endsWith('/api/records')).length,0)
  assert.equal((await a.api.logout()).success,false)
  assert.equal(a.calls.filter(req=>req.url.endsWith('/api/auth/logout')).length,0)
  a.reply(ok({user_info:{account:'other',name:'Other'}}))
  assert.equal((await a.api.restoreSession()).success,true)
  assert.equal(a.api.getAuthAccount(),'other')
})

const rejected = { 'X-Eva-Auth-Rejected': '1' }
const expired = '0x000-00005'
const get = { url: '/api/items', method: 'GET', data: null }
const save = { url: '/api/save', method: 'POST', data: null }

for (const platform of ['WEB', 'APP-ANDROID', 'APP-IOS', 'MP-WEIXIN']) {
  const web = platform === 'WEB'
  test(platform + ' JWT only refreshes on auth rejection and never replays writes', async () => {
    const h = client(platform)
    await h.signIn()
    assert.equal(h.calls[0].header.Authorization, undefined)
    h.reply(fail(expired), 200, rejected)
    h.reply(fail(expired), 401, rejected)
    h.reply(ok(web ? null : { access_token: 'a2', refresh_token: 'r2' }))
    h.reply(ok(user))
    const [write, restore] = await Promise.all([h.api.request(save), h.api.restoreSession()])
    assert.equal(write.success, false)
    assert.equal(restore.success, true)
    assert.equal(h.calls.filter(c => c.url.endsWith('/auth/getAlpha')).length, 1)
    assert.equal(h.calls.filter(c => c.url.endsWith('/save')).length, 1)
    assert.equal(h.calls[1].header.Authorization, web ? undefined : 'Bearer a1')
    assert.equal(h.calls[3].header.Authorization, web ? undefined : 'Bearer r1')
    assert.equal(h.calls[3].data, null)
    assert.equal(h.calls[4].header.Authorization, web ? undefined : 'Bearer a2')
    assert.equal(h.calls.every(c => (c.withCredentials === true) === web), true)
    assert.equal([...h.store.values()].some(v => /access_token|refresh_token/.test(String(v))), false)
    if (web || platform === 'MP-WEIXIN') assert.equal(h.vault.value, '')
    else assert.deepEqual(JSON.parse(h.vault.value), { access_token: 'a2', refresh_token: 'r2' })
    h.reply(ok(null))
    assert.equal((await h.api.logout()).success, true)
    assert.equal(h.calls.at(-1).header.Authorization, web ? undefined : 'Bearer r2')
    assert.equal(h.vault.value, '')
    assert.equal(h.api.signedOut(), true)
  })

  test(platform + ' JWT 409 rechecks once, no retries on outage or gateway 401', async () => {
    const h = client(platform)
    await h.signIn()
    for (const [status, code] of [[401, ''], [200, expired], [200, '0x000-00024']]) {
      h.reply(fail(code), status)
      assert.equal((await h.api.request(get)).success, false)
      assert.equal(h.api.signedOut(), false)
    }
    assert.equal(h.calls.length, 4)
    for (const status of [0, 503, 409]) {
      h.reply(fail(expired), 200, rejected)
      if (!status) h.queue.push(null)
      else h.reply(fail(expired), status)
      if (status === 409) h.reply(fail(expired), 401, rejected)
      assert.equal((await h.api.restoreSession()).success, false)
      assert.equal(h.api.signedOut(), status === 409 && !web)
    }
    assert.equal(h.calls.filter(c => c.url.endsWith('/auth/getAlpha')).length, 3)
    assert.equal(h.calls.at(-1).url.endsWith(readPath), true)
  })
}

test('JWT authorization withdrawal is terminal without refreshing an AT', async () => {
  for (const code of ['0x000-00003', '0x000-00011', '0x000-00012', '0x000-00023']) {
    const h = client('APP-IOS')
    await h.signIn()
    h.reply(fail(code))
    await h.api.request(get)
    assert.equal(h.calls.length, 2)
    assert.equal(h.api.signedOut(), true)
  }
})

test('JWT native recovery loads an atomic pair and clears invalid refresh credentials', async () => {
  const h = client('APP-ANDROID')
  await h.signIn()
  const cold = client('APP-ANDROID', h.store, h.vault)
  cold.reply(fail(expired), 200, rejected)
  cold.reply(ok({access_token: 'a2', refresh_token: 'r2'}))
  cold.reply(ok(user))
  assert.equal((await cold.api.restoreSession()).success, true)
  assert.deepEqual(cold.calls.map(c => c.header.Authorization), ['Bearer a1', 'Bearer r1', 'Bearer a2'])
  cold.reply(fail(expired), 401, rejected)
  cold.reply(fail(expired))
  assert.equal((await cold.api.restoreSession()).success, false)
  assert.equal(cold.api.signedOut(), true)
  assert.equal(cold.vault.value, '')
})

test('JWT does not mix old and new credentials on an incomplete refresh', async () => {
  const h = client('APP-ANDROID')
  await h.signIn()
  h.reply(fail(expired), 200, rejected)
  h.reply(ok({ access_token: 'a2' }))
  assert.equal((await h.api.restoreSession()).success, false)
  assert.equal(h.api.signedOut(), true)
  assert.equal(h.vault.value, '')
})

test('JWT logout waits for in-flight refresh and revokes the new pair', async () => {
  const h = client('APP-IOS')
  await h.signIn()
  h.reply(fail(expired), 200, rejected)
  let finish
  h.queue.push(new Promise(resolve => { finish = resolve }))
  const restore = h.api.restoreSession()
  await new Promise(resolve => setImmediate(resolve))
  const logout = h.api.logout()
  h.reply(ok(user))
  h.reply(ok(null))
  finish(h.response(ok({access_token: 'a2', refresh_token: 'r2'})))
  await Promise.all([restore, logout])
  assert.equal(h.calls.at(-1).header.Authorization, 'Bearer r2')
  assert.equal(h.api.signedOut(), true)
  assert.equal(h.api.getAuthAccount(), '')
})

test('JWT logout never probes /session with RT or treats a stale logout as confirmed', async () => {
  for (const platform of ['WEB', 'APP-ANDROID', 'APP-IOS', 'MP-WEIXIN']) {
    const h = client(platform)
    await h.signIn()
    h.reply(fail(expired), 401)
    if (platform === 'WEB') h.reply(ok(user))
    assert.equal((await h.api.logout()).success, false)
    assert.equal(h.api.revokePending(), true)
    assert.equal(h.api.signedOut(), true)
    assert.equal(h.calls.length, platform === 'WEB' ? 3 : 2)
    if (platform === 'WEB') h.reply(fail(expired), 200)
    await h.signIn()
    assert.equal(h.api.revokePending(), false)
    assert.equal(h.calls.filter(c => c.url.endsWith(readPath)).length, platform === 'WEB' ? 1 : 0)
  }
})

test('JWT H5 allows manual login after two confirmed stale cookie rejections only', async () => {
  const h = client('WEB')
  await h.signIn()
  h.reply(fail(expired), 401)
  h.reply(fail(expired), 200, rejected)
  await h.api.logout()
  assert.equal(h.api.revokePending(), true)
  assert.equal(h.api.signedOut(), true)
  assert.equal((await h.api.restoreSession()).success, false)
  h.reply(fail(expired), 401)
  h.reply(fail(expired), 200, rejected)
  h.reply(fail('0x000-00000'))
  assert.equal((await h.api.login('fixture','wrong')).success, false)
  assert.equal(h.calls.at(-1).url.endsWith('/auth/login'), true)
  assert.equal(h.api.revokePending(), true)
  assert.equal(h.api.signedOut(), true)
  h.reply(fail(expired), 401)
  h.reply(ok(user))
  assert.equal((await h.api.login('fixture','wrong')).success, false)
  assert.equal(h.calls.at(-1).url.endsWith(readPath), true)
  assert.equal(h.api.revokePending(), true)
})
