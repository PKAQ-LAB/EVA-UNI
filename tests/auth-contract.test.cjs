const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { stripTypeScriptTypes } = require('node:module')

// 直接加载条件编译后的请求与凭据代码，替换平台 API，不写入真实账号或访问网络。
function source(file) { return fs.readFileSync(path.join(__dirname, '..', file), 'utf8') }
const renewPath = '/api/auth/rotate'
const readPath = '/api/auth/session'
const user = { user_info: { account: 'fixture', name: 'Fixture' } }
function credentials(number) {
  return { session_token: 's' + number }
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
    'common/utils/auth-session.uts', 'common/utils/login-digest.uts', 'common/utils/auth.uts', 'common/utils/request.uts']
  const text = files.map(f => compile(f, platform)).join('\n').replace(/const API_BASE_URL\s*=\s*''/, "const API_BASE_URL='https://eva.invalid'")
  const api = vm.runInContext(text + '\n;({login, request, restoreSession, logout, signedOut, revokePending, getAuthAccount, credential})', context)
  function response(body, status = 200, headers = {}) {
    if (body) { Object.defineProperty(body, 'getBoolean', { value: key => body[key], configurable: true }) }
    return { body, status, headers }
  }
  function reply(body, status, headers) { queue.push(response(body, status, headers)) }
  async function signIn() {
    const pair = credentials(1)
    reply(ok({ ...user, ...(platform === 'WEB' ? {} : pair), generation: 1, rotateAt: Date.now() + 600000 }))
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
    h.reply(ok({ ...user, generation: 1, rotateAt: Date.now() + 600000 }))
    assert.equal((await h.api.restoreSession()).success, true)
    assert.equal(h.calls[1].header.Authorization, web ? undefined : 'Bearer s1')
    assert.equal(h.api.getAuthAccount(), 'fixture')
    assert.equal([...h.store.keys()].some(k => k !== 'eva_web_identity_revision'), false)
    const boot = client(platform, h.store, h.vault)
    assert.equal(boot.api.credential('session_token'), platform.startsWith('APP') ? 's1' : '')
    h.queue.push(null)
    assert.equal((await h.api.logout()).success, false)
    assert.equal(h.calls[2].header.Authorization, web ? undefined : 'Bearer s1')
    assert.equal(h.api.signedOut(), true)
    assert.equal(h.api.revokePending(), true)
    assert.equal(h.api.getAuthAccount(), '')
    assert.equal((await h.api.restoreSession()).success, false)
    assert.equal(h.calls.length, 3)
  })
}
test('新旧成功码只在没有 success 时生效，明确拒绝和未知码不通过', async () => {
  const h = client('WEB')
  await h.signIn()

  // 精确核对通用成功码和认证成功码，防止把提示码误判为成功。
  for (const code of ['0000', '0001', '0003', '0005', '0x00100-00001', '0x00100-00002',
    '0x00100-00003', '0x00100-00004', '0x00100-00005', '0x00203-00001', '0x00203-00002', '0x00203-00003']) {
    h.reply({ code })
    assert.equal((await h.api.request({ url:'/api/read', method:'GET', data:null })).success, true)
    h.reply(fail(code))
    assert.equal((await h.api.request({ url:'/api/read', method:'GET', data:null })).success, false)
  }
  h.reply({ code: '0x00203-00004' })
  assert.equal((await h.api.request({ url:'/api/read', method:'GET', data:null })).success, false)
})

test('新码轮换后只读复核一次，禁止自动重放写入及把 403 误当作过期', async () => {
  const h = client('APP-ANDROID')
  await h.signIn()
  h.reply(fail('0x00200-00005'), 401)
  h.reply({ code:'0x00100-00001', data:user })
  assert.equal((await h.api.request({ url:'/api/write', method:'POST', data:null })).success, false)
  assert.deepEqual(h.calls.slice(1).map(c => new URL(c.url).pathname), ['/api/write', readPath])
  h.reply(fail('0x00200-00005'), 403, { 'X-EVA-Auth-Rejected': '1' })
  assert.equal((await h.api.restoreSession()).success, false)
  assert.equal(h.api.signedOut(), false)
  assert.equal(h.calls.length, 4)
})

test('新码明确锁定与强制下线直接结束身份，不触发会话复核', async () => {
  // 认证拒绝与凭据轮换采用不同处理链。
  for (const code of ['0x00200-00003', '0x00200-00009', '0x00200-00010', '0x00200-00011']) {
    const h = client('WEB')
    await h.signIn()
    h.reply(fail(code))
    assert.equal((await h.api.restoreSession()).success, false)
    assert.equal(h.api.signedOut(), true)
    assert.equal(h.calls.length, 2)
  }
})

test('ordinary business denial or unavailable backend preserves session', async () => {
  const h = client('APP-ANDROID')
  await h.signIn()
  for (const [code, status] of [['0x000-00024',200], ['0x000-00003',200], ['conflict',409], ['0x000-00005',503]]) {
    h.reply(fail(code), status)
    assert.equal((await h.api.request({ url:'/api/records', method:'POST', data:null })).success, false)
    assert.equal(h.api.signedOut(), false)
  }
  assert.equal(h.calls.length, 5)
})

for (const platform of ['WEB','APP-ANDROID','APP-IOS','MP-WEIXIN']) {
  test(platform + ' confirms a 401 with the current credential before clearing the session', async () => {
    const h = client(platform)
    await h.signIn()
    h.reply(fail('0x000-00005'),401)
    h.queue.push(null)
    assert.equal((await h.api.restoreSession()).success,false)
    assert.equal(h.api.signedOut(),false)
    h.reply(fail('0x000-00005'),401)
    h.reply(fail('0x000-00005'),401)
    assert.equal((await h.api.restoreSession()).success,false)
    assert.equal(h.api.signedOut(),true)
    assert.deepEqual(h.calls.slice(1).map(c => new URL(c.url).pathname),Array(4).fill(readPath))
  })

  test(platform + ' never replays a denied write; only a same-device native GET may retry once', async () => {
    const h = client(platform)
    await h.signIn()
    for (const method of ['POST','GET']) {
      h.reply(fail('0x000-00005'),401)
      h.reply(ok(user))
      const retry = platform !== 'WEB' && method === 'GET'
      if (retry) h.reply(ok(null))
      assert.equal((await h.api.request({url:'/api/test',method,data:null})).success,retry)
    }
    assert.equal(h.api.signedOut(),false)
    assert.equal(h.calls.filter(c => c.url.endsWith('/api/test') && c.method==='POST').length,1)
    assert.equal(h.calls.filter(c => c.url.endsWith('/api/test') && c.method==='GET').length,platform==='WEB'?1:2)
  })
}

test('revalidation under a different account never replays a request or clears the next account', async () => {
  const h=client('APP-ANDROID')
  await h.signIn()
  h.reply(fail('0x000-00005'),401)
  h.reply(ok({user_info:{ account:'other' }}))
  assert.equal((await h.api.request({url:'/api/items',method:'GET',data:null})).success,false)
  assert.equal(h.api.signedOut(),false)
  assert.equal(h.calls.filter(c=>c.url.endsWith('/api/items')).length,1)
})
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
test('when rotation is due, concurrent actions share one renewal and carry the new credential', async () => {
  const h = client('APP-ANDROID')
  h.reply(ok({ ...user, ...credentials(1), generation:1, rotateAt:Date.now() - 1 }))
  await h.api.login('fixture','fixture')
  h.reply(ok({ ...credentials(2), generation:2, rotateAt:Date.now() + 600000 }))
  h.reply(ok(null)); h.reply(ok(null))
  const [a,b] = await Promise.all(['GET','POST'].map(method => h.api.request({url:'/api/items', method, data:null})))
  assert.equal(a.success && b.success, true)
  assert.ok(h.calls[1].url.endsWith(renewPath))
  assert.deepEqual(h.calls.slice(2).map(r=>r.header.Authorization), ['Bearer s2','Bearer s2'])
})
test('offline and 503 do not launch pending business writes', async () => {
  const h = client('APP-IOS')
  h.reply(ok({ ...user, ...credentials(1), generation:1, rotateAt:Date.now()-1 }))
  await h.api.login('fixture','fixture')
  for (const status of [503,0]) {
    if (status === 0) { h.queue.push(null) } else { h.reply(fail('unavailable'),status) }
    assert.equal((await h.api.request({url:'/api/save',method:'POST',data:null})).success,false)
    assert.equal(h.api.signedOut(),false)
  }
  assert.equal(h.calls.filter(c=>c.url.endsWith('/api/save')).length,0)
})

test('revoke-pending web login fails closed, then revokes before establishing the new session', async () => {
  const h = client('WEB')
  await h.signIn()
  h.reply(fail('0x000-00005'),503)
  assert.equal((await h.api.logout()).success,false)
  for (const status of [503,409,403,0]) {
    if (status === 0) { h.queue.push(null) } else { h.reply(fail('0x000-00005'),status) }
    assert.equal((await h.api.login('user','pending')).success,false)
    assert.ok(h.calls.at(-1).url.endsWith('/api/auth/logout'))
    assert.equal(h.api.revokePending(),true)
    assert.equal(h.calls.filter(req=>req.url.endsWith('/api/auth/login')).length,1)
  }
  h.reply(fail('0x000-00005'),401)
  h.reply(fail('0x000-00005'),401)
  await h.signIn()
  assert.equal(h.api.revokePending(),false)
  assert.deepEqual(h.calls.slice(-3).map(req=>new URL(req.url).pathname),['/api/auth/logout',readPath,'/api/auth/login'])
})

test('a stale logout response cannot confirm revocation of a still-live browser cookie',async () => {
  const h = client('WEB')
  await h.signIn()
  h.reply(fail('0x000-00005'),401)
  h.reply(ok(user))
  assert.equal((await h.api.logout()).success,false)
  assert.equal(h.api.signedOut(),true)
  assert.equal(h.api.revokePending(),true)
  assert.equal(h.calls.filter(c=>c.url.endsWith('/auth/logout')).length,1)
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

test('browser surviving concurrent rotation checks the shared cookie once and preserves a failed store',async () => {
  for (const next of [200,401,503]) {
    const h = client('WEB')
    await h.signIn()
    h.reply(fail('0x000-00005'),401)
    h.reply(next === 200 ? ok({...user,generation:2,rotateAt:Date.now()+600000}) : fail('0x000-00005'),next)
    assert.equal((await h.api.restoreSession()).success,next===200)
    assert.equal(h.api.signedOut(),next===401)
    assert.equal(h.calls.length,3)
  }
})

test('another tab changing account invalidates the old view before a write and discards in-flight reads', async () => {
  const shared = new Map()
  const a = client('WEB',shared), b = client('WEB',shared)
  await a.signIn()
  let finish
  a.queue.push(new Promise(resolve=>{finish=resolve}))
  const stale = a.api.request({url:'/api/records',method:'GET',data:null})
  b.reply(ok({ user_info:{account:'other',name:'Other'}, generation:1, rotateAt:Date.now()+600000 }))
  await b.api.login('other','else')
  finish(a.response(ok({sensitive:'from-old-request'})))
  assert.equal((await stale).success,false)
  assert.equal(a.api.getAuthAccount(),'')
  const write = await a.api.request({url:'/api/records',method:'POST',data:{old:true}})
  assert.equal(write.success,false)
  assert.equal(a.calls.filter(req=>req.method==='POST' && req.url.endsWith('/api/records')).length,0)
  assert.equal((await a.api.logout()).success,false)
  assert.equal(a.calls.filter(req=>req.url.endsWith('/api/auth/logout')).length,0)
  a.reply(ok({user_info:{account:'other',name:'Other'},generation:1,rotateAt:Date.now()+600000}))
  assert.equal((await a.api.restoreSession()).success,true)
  assert.equal(a.api.getAuthAccount(),'other')
})

test('native current-session verification interrupted by a server or network failure retains the credential', async () => {
  for (const platform of ['APP-ANDROID','APP-IOS','MP-WEIXIN']) {
    for (const reachable of [true,false]) {
      const h = client(platform)
      await h.signIn()
      h.reply(fail('0x000-00005'),401)
      let finish
      h.queue.push(new Promise(resolve=>{finish=resolve}))
      const restore = h.api.restoreSession()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(h.api.signedOut(),false)
      assert.equal(h.api.credential('session_token'),'s1')
      finish(reachable ? h.response(fail('unavailable'),503) : null)
      const result = await restore
      assert.equal(result.success,false)
      assert.equal(h.api.revokePending(),false)
      assert.equal(h.calls.filter(req=>req.url.endsWith('/api/auth/logout')).length,0)
      assert.equal(h.calls.at(-1).header.Authorization,'Bearer s1')
      h.reply(ok(user))
      assert.equal((await h.api.restoreSession()).success,true)
    }
  }
})
test('late loss of an earlier tab never logs out the new identity or marks it for revocation', async () => {
  const store = new Map()
  const a = client('WEB',store), b = client('WEB',store)
  await a.signIn()
  // 旧代的状态检查将被其他标签页切换帐号打断。
  a.reply(fail('0x000-00005'),401)
  let finish
  a.queue.push(new Promise(resolve=>{finish=resolve}))
  const recovery = a.api.restoreSession()
  await new Promise(resolve => setTimeout(resolve,200))
  b.reply(ok({...user,user_info:{account:'new'},generation:1,rotateAt:Date.now()+600000}))
  await b.api.login('new','fixture')
  finish(a.response(fail('0x000-00005'),401))
  assert.equal((await recovery).success,false)
  assert.equal(b.api.getAuthAccount(),'new')
  assert.equal(b.api.signedOut(),false)
  assert.equal(b.api.revokePending(),false)
  assert.equal(a.calls.some(req=>req.url.endsWith('/api/auth/logout')),false)
})

test('H5 may establish a new session after confirmed expiry without revoking any other session',async () => {
  const h = client('WEB')
  await h.signIn()
  h.reply(fail('0x000-00005'),401)
  h.reply(fail('0x000-00005'),401)
  assert.equal((await h.api.restoreSession()).success,false)
  assert.equal(h.api.signedOut(),true)
  assert.equal(h.api.revokePending(),false)
  assert.equal(h.calls.filter(req=>req.url.endsWith('/api/auth/logout')).length,0)
  await h.signIn()
  assert.equal(h.api.revokePending(),false)
  assert.deepEqual(h.calls.slice(-2).map(req=>new URL(req.url).pathname),[readPath,'/api/auth/login'])
})


test('switching H5 identity discards the previous Session rotation generation', async () => {
  const shared = new Map()
  const a = client('WEB', shared), b = client('WEB', shared)
  a.reply(ok({ ...user, generation: 8, rotateAt: Date.now() - 1 }))
  await a.api.login('fixture','fixture')
  await b.signIn()
  a.reply(ok({ ...user, generation: 0, rotateAt: Date.now() + 600000 }))
  assert.equal((await a.api.restoreSession()).success, true)
  assert.equal(a.calls.length, 2)
})
