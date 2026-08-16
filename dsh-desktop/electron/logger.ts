import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 1024 * 1024
const MAX_FILES = 5

export function createLogger(logsDir: string, tag = 'app') {
  mkdirSync(logsDir, { recursive: true })
  const file = join(logsDir, `${tag}.log`)
  const write = (level: string, msg: string) => {
    rotate(file)
    appendFileSync(file, `${new Date().toISOString()} [${level}] ${msg}\n`)
    if (level === 'error') console.error(`[${tag}]`, msg)
  }
  return {
    info: (m: string) => write('info', m),
    warn: (m: string) => write('warn', m),
    error: (m: string) => write('error', m),
    file,
  }
}

function rotate(file: string) {
  if (!existsSync(file) || statSync(file).size < MAX_BYTES) return
  for (let i = MAX_FILES - 1; i >= 1; i--) {
    const from = i === 1 ? file : `${file}.${i - 1}`
    const to = `${file}.${i}`
    if (existsSync(from)) renameSync(from, to)
  }
}
