/**
 * Desktop credentials provider: secrets live only as OS-encrypted ciphertext.
 *
 * Drop-in replacement for `@deepseek-ai/dsh-credentials-local` in the Electron
 * shell. Where the local provider writes plaintext to `$DSH_HOME/.credentials.yaml`,
 * this provider stores each value encrypted with the host OS credential facility
 * (Electron `safeStorage`, injected by the shell on `globalThis` before boot —
 * a dsh plugin must never import Electron itself) and persists the ciphertext
 * as base64 in `$DSH_HOME/.credentials.enc.json` (0600).
 *
 * Layering mirrors credentials-local exactly:
 *
 * ```text
 * inherited process environment      (read-only, wins)
 * > $DSH_HOME/.credentials.enc.json  (provider-managed, writable)
 * > <invocation cwd>/.env            (read-only fallback)
 * > $DSH_HOME/.env                   (read-only fallback)
 * ```
 *
 * One-time migration: on activation, entries still sitting in the legacy
 * plaintext `.credentials.yaml` are encrypted into the store and the legacy
 * file is removed, so an existing installation never keeps plaintext behind.
 *
 * Failure semantics follow credentials-local: resolution is per call (no
 * caching), an empty stored value is absent, a read-only environment layer
 * shadows writes (set/unset reject), and an undecipherable store fails loud
 * rather than masquerading as "no credentials stored". When OS encryption is
 * unavailable the provider degrades: environment layers still resolve, the
 * managed store is reported unwritable, and migration is skipped (the legacy
 * file stays untouched rather than being destroyed without a ciphertext copy).
 * @module dsh-desktop-credentials-safe-storage
 */

import { unlinkSync, readFileSync, writeFileSync, chmodSync, mkdirSync, existsSync, renameSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CredentialProvider, credentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { CREDENTIALS_FILENAME, parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'

/** Basename of the encrypted credentials document inside the harness home. */
export const ENCRYPTED_CREDENTIALS_FILENAME = '.credentials.enc.json'

/**
 * Global injection seam: the Electron main process assigns its `safeStorage`
 * module to `globalThis.__dshDesktopSafeStorage` before booting the host.
 * Shaped structurally (not via an Electron import) so this plugin stays pure
 * Node and unit-testable with a fake.
 */
const SAFE_STORAGE_GLOBAL_KEY = '__dshDesktopSafeStorage'

/** Plugin config: file location only; layering is fixed by the seam contract. */
export const ENCRYPTED_PROVIDER_NAME = 'credentials-safe-storage'

/**
 * Encrypted-credential storage backend. Values are stored as the base64
 * encoding of the ciphertext bytes, so the persisted document never contains
 * raw cipher bytes (same on-disk encoding discipline as the shell's
 * FileBlobStore). Signature fits `Map<string, Buffer>` so an in-memory map
 * and the file-backed store are interchangeable for tests.
 */
export class EncryptedCredentialStore {
  constructor(safeStorage, blobs) {
    this.ss = safeStorage
    this.blobs = blobs
  }

  set(ref, value) {
    if (!this.ss.isEncryptionAvailable()) throw new Error('credentials-safe-storage: OS encryption unavailable')
    this.blobs.set(ref, Buffer.from(this.ss.encryptString(value).toString('base64')))
  }

  get(ref) {
    const blob = this.blobs.get(ref)
    if (blob === undefined) return undefined
    if (!this.ss.isEncryptionAvailable()) throw new Error('credentials-safe-storage: OS encryption unavailable')
    return this.ss.decryptString(Buffer.from(blob.toString('utf8'), 'base64'))
  }

  has(ref) {
    return this.blobs.get(ref) !== undefined
  }

  unset(ref) {
    this.blobs.delete(ref)
  }
}

/** File-backed blob store: base64 ciphertext values in one JSON document (0600). */
export class FileBlobStore {
  constructor(file) {
    this.file = file
    if (existsSync(file)) {
      try {
        this.data = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        // The document exists but does not parse: NEVER reset to empty (that
        // would silently destroy the user's credentials). Preserve the scene
        // under `.corrupt` and fail loud — activation must surface the damage.
        const corrupt = `${file}.corrupt`
        renameSync(file, corrupt)
        throw new Error(`credentials-safe-storage: store corrupted; preserved at ${corrupt}`)
      }
    } else {
      this.data = {}
    }
  }

  flush() {
    mkdirSync(dirname(this.file), { recursive: true })
    // Atomic commit: write a temp file, then rename over the target, so a
    // crash mid-write can never leave a half-written credentials document.
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data))
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.file)
  }

  get(key) {
    const value = this.data[key]
    return value === undefined ? undefined : Buffer.from(value)
  }

  set(key, value) {
    this.data[key] = value.toString('utf8')
    this.flush()
  }

  delete(key) {
    delete this.data[key]
    this.flush()
  }
}

/**
 * Parse the legacy plaintext credentials document. Reuses the upstream parser
 * so the legacy format is interpreted byte-for-byte as credentials-local
 * wrote it (strict ref-to-string mapping; invalid documents throw with the
 * same diagnostics, never quoting values).
 * @param {string} legacyFile - absolute path of the legacy document.
 * @returns {Map<string, string>} parsed entries.
 */
export function readLegacyPlaintextDocument(legacyFile) {
  return parseCredentialsDocument(readFileSync(legacyFile, 'utf8'), legacyFile)
}

/**
 * Migrate plaintext entries into the encrypted store (pure over its inputs):
 * every legacy entry without a ciphertext counterpart is encrypted in; legacy
 * entries that already exist in the store are left alone (the ciphertext copy
 * wins — migration must never displace a value the user stored afterwards).
 * Idempotent: re-running with an already-migrated document migrates nothing.
 * The caller owns the legacy file's removal, after the migration committed.
 * @param {Map<string, string>} legacyEntries - parsed plaintext entries.
 * @param {EncryptedCredentialStore} store - the encrypted store to fill.
 * @returns {string[]} the references actually migrated.
 */
export function migratePlaintextEntries(legacyEntries, store) {
  const migrated = []
  for (const [ref, value] of legacyEntries) {
    credentialRef(ref)
    if (store.has(ref)) continue
    store.set(ref, value)
    migrated.push(ref)
  }
  return migrated
}

/**
 * Desktop credentials provider (`$DSH_HOME/.credentials.enc.json` behind the
 * shell-injected OS safe storage).
 */
export class SafeStorageCredentialProvider extends CredentialProvider {
  static Config = z.object({
    path: z.string(),
    dshHome: z.string(),
  })

  constructor(ctx, config) {
    super(ctx)
    // Programmatic construction may bypass Schemastery normalization; resolve
    // the same defaults in one explicit step either way.
    this.spec = {
      filename: resolve(config.path ?? join(resolveDshHome(config.dshHome), ENCRYPTED_CREDENTIALS_FILENAME)),
      legacyFilename: resolve(join(resolveDshHome(config.dshHome), CREDENTIALS_FILENAME)),
    }
    this.safeStorage = globalThis[SAFE_STORAGE_GLOBAL_KEY]
    this.store = this.safeStorage === undefined
      ? undefined
      : new EncryptedCredentialStore(this.safeStorage, new FileBlobStore(this.spec.filename))
    this.closed = false
  }

  /** The injected safeStorage, or `undefined` when the shell did not provide it. */
  encryption() {
    if (this.safeStorage === undefined) return undefined
    return this.safeStorage.isEncryptionAvailable() ? this.safeStorage : undefined
  }

  /** The inherited-environment value for a reference, or `undefined` when empty or unset. */
  inherited(ref) {
    const entry = launchEnvironmentOf(this.ctx).getFrom(ref, ['process'])
    return entry !== undefined && entry.value.length > 0 ? entry.value : undefined
  }

  /**
   * The `.env` fallback for a reference — below the managed store, never above
   * it. The invoking project ranks over the user's home file, matching the
   * environment layering: the more specific location wins.
   */
  dotenvFallback(ref) {
    const entry = launchEnvironmentOf(this.ctx).getFrom(ref, ['project-env', 'user-env'])
    return entry !== undefined && entry.value.length > 0 ? entry : undefined
  }

  async * [Service.init]() {
    yield () => {
      this.closed = true
    }
    this.migrateLegacyPlaintext()
  }

  /**
   * One-time plaintext-to-ciphertext migration: legacy `.credentials.yaml`
   * entries are encrypted into the store, then the plaintext file is removed.
   * Skipped (with a warning, legacy file untouched) when OS encryption is
   * unavailable — destroying the only copy without a ciphertext counterpart
   * would lose the user's credentials. An invalid legacy document fails the
   * activation loud, exactly like credentials-local's boot read.
   */
  migrateLegacyPlaintext() {
    if (!existsSync(this.spec.legacyFilename)) return
    if (this.encryption() === undefined || this.store === undefined) {
      this.ctx.logger.warn(
        'credentials-safe-storage: legacy plaintext %s found but OS encryption is unavailable; keeping it untouched',
        this.spec.legacyFilename,
      )
      return
    }
    const entries = readLegacyPlaintextDocument(this.spec.legacyFilename)
    const migrated = migratePlaintextEntries(entries, this.store)
    unlinkSync(this.spec.legacyFilename)
    this.ctx.logger.info(
      'credentials-safe-storage: migrated %d plaintext entr%s from %s to the encrypted store',
      migrated.length,
      migrated.length === 1 ? 'y' : 'ies',
      this.spec.legacyFilename,
    )
  }

  resolve(ref) {
    const inherited = this.inherited(ref)
    if (inherited !== undefined) return Promise.resolve({ value: inherited, source: 'env' })
    // Per-call decryption: resolution is re-read on every operation, never
    // cached, so a changed credential reaches the next operation.
    const stored = this.store?.get(ref)
    if (stored !== undefined && stored.length > 0) return Promise.resolve({ value: stored, source: 'safe-storage' })
    const fallback = this.dotenvFallback(ref)
    if (fallback !== undefined) return Promise.resolve({ value: fallback.value, source: fallback.source })
    return Promise.resolve(undefined)
  }

  describe(ref) {
    // Only the inherited environment is unwritable: it is the one layer this
    // process cannot edit. The managed store is writable only while OS
    // encryption is actually available.
    const writable = this.encryption() !== undefined
    if (this.inherited(ref) !== undefined) {
      return Promise.resolve({ configured: true, source: 'env', writable: false })
    }
    if (this.store?.has(ref) === true) return Promise.resolve({ configured: true, source: 'safe-storage', writable })
    const fallback = this.dotenvFallback(ref)
    if (fallback !== undefined) return Promise.resolve({ configured: true, source: fallback.source, writable: true })
    return Promise.resolve({ configured: false, writable })
  }

  async set(ref, value) {
    if (value.length === 0) {
      throw new Error(`credentials-safe-storage: an empty value cannot be stored for "${ref}"; use unset`)
    }
    if (this.closed) throw new Error(`credentials-safe-storage is disposed: cannot set "${ref}"`)
    this.assertUnshadowed(ref, 'set')
    if (this.store === undefined || this.encryption() === undefined) {
      throw new Error('credentials-safe-storage: OS encryption unavailable; refusing to store a plaintext secret')
    }
    this.store.set(ref, value)
    // After the commit: a broken observer must never make the durable write
    // look failed (an INVARIANT failure still rethrows).
    this.notifyUpdated(ref)
  }

  async unset(ref) {
    if (this.closed) throw new Error(`credentials-safe-storage is disposed: cannot unset "${ref}"`)
    this.assertUnshadowed(ref, 'unset')
    if (this.store?.has(ref) === true) {
      this.store.unset(ref)
      this.notifyUpdated(ref)
    }
  }

  /**
   * Reject a write the inherited environment would shadow into apparent
   * no-effect — same seam rule as credentials-local.
   */
  assertUnshadowed(ref, verb) {
    if (this.inherited(ref) !== undefined) {
      throw new Error(
        `credentials-safe-storage: "${ref}" is supplied read-only by the launching environment, so ${verb} would be`
        + ' shadowed; unset it in the shell you start the app from instead',
      )
    }
  }
}

export default SafeStorageCredentialProvider
