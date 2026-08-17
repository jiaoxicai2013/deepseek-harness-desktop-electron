import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileBlobStore, SafeStorageCredentialStore } from '../electron/credentials/safe-storage-provider.js'

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from('enc:' + s),
  decryptString: (b: Buffer) => b.toString().replace(/^enc:/, ''),
}

describe('SafeStorageCredentialStore', () => {
  it('round-trips a secret without plaintext on disk', () => {
    const mem = new Map<string, Buffer>()
    const store = new SafeStorageCredentialStore(fakeSafeStorage as never, mem)
    store.set('DEEPSEEK_API_KEY', 'sk-secret')
    expect(String(mem.get('DEEPSEEK_API_KEY')!)).not.toContain('sk-secret')
    expect(store.get('DEEPSEEK_API_KEY')).toBe('sk-secret')
    store.unset('DEEPSEEK_API_KEY')
    expect(store.get('DEEPSEEK_API_KEY')).toBeUndefined()
  })
  it('throws when encryption unavailable', () => {
    const no = { ...fakeSafeStorage, isEncryptionAvailable: () => false }
    const store = new SafeStorageCredentialStore(no as never, new Map())
    expect(() => store.set('K', 'v')).toThrow(/encryption unavailable/i)
  })
})

describe('FileBlobStore（主进程文件后端）', () => {
  it('原子写：临时文件 + rename，无残留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ts-blob-'))
    try {
      const file = join(dir, '.credentials.enc.json')
      const blobs = new FileBlobStore(file)
      blobs.set('K', Buffer.from('v'))
      expect(existsSync(`${file}.tmp`)).toBe(false)
      expect(new FileBlobStore(file).get('K')?.toString()).toBe('v')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('损坏文件：改名 .corrupt 保留现场并抛错，不重置为空', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ts-corrupt-'))
    try {
      const file = join(dir, '.credentials.enc.json')
      writeFileSync(file, 'garbage')
      expect(() => new FileBlobStore(file)).toThrow(/corrupted/)
      expect(existsSync(file)).toBe(false)
      expect(existsSync(`${file}.corrupt`)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
