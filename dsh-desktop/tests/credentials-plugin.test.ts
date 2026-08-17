/**
 * 桌面凭据插件（desktop-profile/plugins/credentials-safe-storage）单测：
 * 插件是随 profile 分发的纯 Node ESM JS，这里直接 import 源文件测试其
 * 存储核心与明文→密文迁移逻辑（纯函数化），不经过 cordis 装配。
 * Provider 的装配级行为由集成测试（tests/integration）覆盖。
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EncryptedCredentialStore,
  FileBlobStore,
  migratePlaintextEntries,
  readLegacyPlaintextDocument,
} from '../desktop-profile/plugins/credentials-safe-storage/index.js'

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from('enc:' + s),
  decryptString: (b: Buffer) => b.toString().replace(/^enc:/, ''),
}

describe('EncryptedCredentialStore（插件移植核心）', () => {
  it('round-trips a secret without plaintext on disk', () => {
    const mem = new Map<string, Buffer>()
    const store = new EncryptedCredentialStore(fakeSafeStorage as never, mem)
    store.set('DEEPSEEK_API_KEY', 'sk-secret')
    expect(String(mem.get('DEEPSEEK_API_KEY')!)).not.toContain('sk-secret')
    expect(store.get('DEEPSEEK_API_KEY')).toBe('sk-secret')
    store.unset('DEEPSEEK_API_KEY')
    expect(store.get('DEEPSEEK_API_KEY')).toBeUndefined()
  })
  it('throws when encryption unavailable（set 与 get 均拒绝）', () => {
    const no = { ...fakeSafeStorage, isEncryptionAvailable: () => false }
    const store = new EncryptedCredentialStore(no as never, new Map())
    expect(() => store.set('K', 'v')).toThrow(/encryption unavailable/i)
    // 已有条目在加密不可用时同样拒绝解密（不得静默失败）。
    const seeded = new EncryptedCredentialStore(no as never, new Map([['K', Buffer.from('e')]]))
    expect(() => seeded.get('K')).toThrow(/encryption unavailable/i)
  })
})

describe('FileBlobStore（插件文件后端）', () => {
  it('persists base64 ciphertext at 0600 and reloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-blob-'))
    try {
      const file = join(dir, '.credentials.enc.json')
      const blobs = new FileBlobStore(file)
      blobs.set('REF', Buffer.from('ct'))
      expect((statSync(file).mode & 0o777)).toBe(0o600)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ REF: 'ct' })
      expect(new FileBlobStore(file).get('REF')?.toString()).toBe('ct')
      new FileBlobStore(file).delete('REF')
      expect(new FileBlobStore(file).get('REF')).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('原子写：落盘后无临时文件残留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-atomic-'))
    try {
      const file = join(dir, '.credentials.enc.json')
      const blobs = new FileBlobStore(file)
      blobs.set('A', Buffer.from('1'))
      blobs.set('B', Buffer.from('2'))
      expect(existsSync(`${file}.tmp`)).toBe(false)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ A: '1', B: '2' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('损坏文件：保留 .corrupt 现场并 fail loud（绝不重置为空）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-corrupt-'))
    try {
      const file = join(dir, '.credentials.enc.json')
      writeFileSync(file, '{not-json')
      expect(() => new FileBlobStore(file)).toThrow(/corrupted/)
      expect(existsSync(file)).toBe(false)
      expect(readFileSync(`${file}.corrupt`, 'utf8')).toBe('{not-json')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('明文→密文迁移（纯函数）', () => {
  function legacyDoc(dir: string, text: string): string {
    const file = join(dir, '.credentials.yaml')
    writeFileSync(file, text, { mode: 0o600 })
    return file
  }

  it('parses the upstream legacy format strictly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-mig-'))
    try {
      const file = legacyDoc(dir, 'DEEPSEEK_API_KEY: sk-001\nOTHER_KEY: v2\n')
      const entries = readLegacyPlaintextDocument(file)
      expect([...entries]).toEqual([['DEEPSEEK_API_KEY', 'sk-001'], ['OTHER_KEY', 'v2']])
      // 非法文档（非标识符键）fail loud，与 credentials-local 同语义。
      const bad = legacyDoc(dir, '1bad-key: v\n')
      expect(() => readLegacyPlaintextDocument(bad)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates only missing entries（幂等、不覆盖后续写入）', () => {
    const store = new EncryptedCredentialStore(fakeSafeStorage as never, new Map())
    // 用户后续经 UI 写入的值已在密文库：迁移不得顶替它。
    store.set('DEEPSEEK_API_KEY', 'sk-user-newer')
    const legacy = new Map([['DEEPSEEK_API_KEY', 'sk-legacy'], ['OTHER_KEY', 'v2']])
    const migrated = migratePlaintextEntries(legacy, store)
    expect(migrated).toEqual(['OTHER_KEY'])
    expect(store.get('DEEPSEEK_API_KEY')).toBe('sk-user-newer')
    expect(store.get('OTHER_KEY')).toBe('v2')
    // 重跑：无可迁移项。
    expect(migratePlaintextEntries(legacy, store)).toEqual([])
  })

  it('end-to-end：legacy 文档 → 密文库，全程无明文', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-e2e-'))
    try {
      const file = legacyDoc(dir, 'LEGACY_KEY: sk-legacy-plaintext-001\n')
      const blobs = new FileBlobStore(join(dir, '.credentials.enc.json'))
      const store = new EncryptedCredentialStore(fakeSafeStorage as never, blobs)
      const migrated = migratePlaintextEntries(readLegacyPlaintextDocument(file), store)
      expect(migrated).toEqual(['LEGACY_KEY'])
      const onDisk = readFileSync(join(dir, '.credentials.enc.json'), 'utf8')
      expect(onDisk).not.toContain('sk-legacy-plaintext-001')
      expect(store.get('LEGACY_KEY')).toBe('sk-legacy-plaintext-001')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
