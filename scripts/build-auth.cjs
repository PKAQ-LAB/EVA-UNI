// 使用独立的 uni-app x 构建目录，避免混入其他入口或覆盖开发产物。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const plugins = process.env.UNI_HBUILDERX_PLUGINS

// 未指定插件目录时停止，避免误用系统中其他编译器。
if (!plugins) throw new Error('请将 UNI_HBUILDERX_PLUGINS 指向 HBuilderX 的 plugins 目录')

const cli = path.resolve(plugins, 'uniapp-cli-vite')
const entry = path.join(cli, 'node_modules/@dcloudio/vite-plugin-uni/bin/uni.js')

// 确认 HBuilderX 的 uni-app x 编译入口已经安装。
if (!fs.existsSync(entry)) throw new Error('HBuilderX 未安装 uniapp-cli-vite')

const input = fs.mkdtempSync(path.join(os.tmpdir(), 'eva-uni-session-'))
const output = path.join(input, 'unpackage/dist/build/h5')

// 只复制当前应用的入口和依赖，避免混入并存的旧版工程。
for (const item of ['App.uvue', 'main.uts', 'index.html', 'manifest.json', 'pages.json',
  'common/config', 'common/i18n', 'common/utils',
  'components', 'pages', 'uni_modules']) {
  const from = path.join(root, item)

  // 仅复制实际存在的源码目录，保留项目原工作区。
  if (fs.existsSync(from)) fs.cpSync(from, path.join(input, item), { recursive: true })
}

const result = spawnSync(process.execPath, [entry, 'build', '-p', 'h5'], {
  cwd: cli, stdio: 'inherit', env: { ...process.env, UNI_INPUT_DIR: input, UNI_OUTPUT_DIR: output,
    UNI_APP_X: 'true', UNI_PLATFORM: 'h5', UNI_HBUILDERX_PLUGINS: path.resolve(plugins) }
})

// 无法启动编译进程时保留系统的诊断信息。
if (result.error) throw result.error
// 仅在编译成功且首页确实存在时交付构建目录。
if (result.status !== 0 || !fs.existsSync(path.join(output, 'index.html'))) process.exit(result.status || 1)
console.log('EVA_H5_BUILD=' + output)
