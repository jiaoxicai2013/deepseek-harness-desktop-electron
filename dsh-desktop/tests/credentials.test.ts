import { describe, expect, it } from 'vitest'
import { SafeStorageCredentialStore } from '../electron/credentials/safe-storage-provider.js'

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
