import { readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** Electron safeStorage 的最小结构（便于测试 mock）。 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

/**
 * 加密凭据的存取后端。值为 base64 编码密文的字节，
 * 使存储中不会出现原始加密字节（与 FileBlobStore 的落盘编码一致）。
 * 签名贴合 `Map<string, Buffer>`，使内存 Map 与 FileBlobStore 均可直接注入。
 */
export interface BlobStore {
  get(k: string): Buffer | undefined
  set(k: string, v: Buffer): void
  delete(k: string): void
}

/** 内存/文件双态加密凭据存取核心（不含 Electron 依赖，可单测）。 */
export class SafeStorageCredentialStore {
  constructor(private readonly ss: SafeStorageLike, private readonly blobs: BlobStore) {}

  set(ref: string, value: string): void {
    if (!this.ss.isEncryptionAvailable()) throw new Error('OS encryption unavailable')
    this.blobs.set(ref, Buffer.from(this.ss.encryptString(value).toString('base64')))
  }

  get(ref: string): string | undefined {
    const b = this.blobs.get(ref)
    return b === undefined
      ? undefined
      : this.ss.decryptString(Buffer.from(b.toString('utf8'), 'base64'))
  }

  has(ref: string): boolean {
    return this.blobs.get(ref) !== undefined
  }

  unset(ref: string): void {
    this.blobs.delete(ref)
  }
}

/** 文件态 BlobStore：加密值以 base64 存 JSON（0600）。 */
export class FileBlobStore implements BlobStore {
  private data: Record<string, string> = {}

  constructor(private readonly file: string) {
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      this.data = {}
    }
  }

  private flush(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify(this.data))
    chmodSync(this.file, 0o600)
  }

  get(k: string): Buffer | undefined {
    const v = this.data[k]
    return v === undefined ? undefined : Buffer.from(v)
  }

  set(k: string, v: Buffer): void {
    this.data[k] = v.toString('utf8')
    this.flush()
  }

  delete(k: string): void {
    delete this.data[k]
    this.flush()
  }
}
