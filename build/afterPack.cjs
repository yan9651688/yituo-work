/**
 * electron-builder macOS 打包后置脚本：
 * 在无 Apple Developer 证书时执行 ad-hoc 深度签名，确保 Apple Silicon macOS 上可稳定启动与校验。
 */
const { execFileSync } = require('node:child_process')
const { join } = require('node:path')

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  const appBundle = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' })
}
