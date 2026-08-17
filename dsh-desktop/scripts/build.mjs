import { execSync } from 'node:child_process'

const platform = process.argv.includes('--platform')
  ? process.argv[process.argv.indexOf('--platform') + 1]
  : process.platform

execSync('pnpm run build', { stdio: 'inherit' })

const targets = { darwin: '--mac', win32: '--win', linux: '--linux' }[platform] ?? `--${platform}`
if (!/^--[a-z0-9]+$/.test(targets)) {
  throw new Error(`unsupported platform: ${platform}`)
}
execSync(`pnpm exec electron-builder ${targets}`, { stdio: 'inherit' })
