/**
 * Preset storage for dsh-ai-voice-preset.
 *
 * One JSON file per DSH home, written atomically (tmp + rename) with a `.bak`
 * copy of the previous good state. The store is the only writer of that file,
 * so writes are serialized through one promise chain instead of a lock.
 *
 * On disk the envelope is `{ schemaVersion: 2, presets: [canonical v2...] }`.
 * A valid v1 library is migrated in memory and persisted once; its original
 * bytes are kept best-effort as `presets.v1.json` (never overwritten). A file
 * with any unreadable or unmigratable entry is never rewritten: every read and
 * write fails until the user fixes or moves it, so corruption cannot erase data.
 *
 * @module dsh-ai-voice-preset/store
 */

import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { constants as fsConstants, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { PresetError, migrateV1Preset, validatePreset } from './parse.js'

/** On-disk envelope version this build reads and writes. */
export const SCHEMA_VERSION = 2

/** A storage failure that the route layer turns into a structured answer. */
export class StorageError extends Error {
  /**
   * @param {string} reason machine-readable reason.
   * @param {string} message user-facing message.
   */
  constructor(reason, message) {
    super(message)
    this.name = 'StorageError'
    this.reason = reason
  }
}

/**
 * Where presets live: `$DSH_HOME/ai-voice-preset/presets.json`.
 * `DSH_HOME` is set for a profile-launched Harness; the fallbacks keep the
 * plugin usable in a bare Process launch.
 * @returns {string} absolute directory.
 */
export function defaultDataDir() {
  const home = process.env.DSH_HOME ?? process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh')
  return join(home, 'ai-voice-preset')
}

/** Detached copy of plain preset data, so callers can never alias the cache. */
function cloneValue(value) {
  return structuredClone(value)
}

/**
 * Open the preset store.
 * @param {{dir?: string}} [options] overrides.
 */
export function createStore(options = {}) {
  const dir = options.dir ?? defaultDataDir()
  const file = join(dir, 'presets.json')
  const tmpFile = join(dir, 'presets.json.tmp')
  const bakFile = join(dir, 'presets.json.bak')
  const v1BackupFile = join(dir, 'presets.v1.json')

  /** @type {{schemaVersion: number, presets: object[]} | null} */
  let cache = null
  /** Reason the on-disk file is unusable, once discovered. @type {string | null} */
  let broken = null
  /** Single-flight loader so concurrent callers share one migration. */
  let loading = null
  /** Serialized write chain: the store is the single writer of `presets.json`. */
  let tail = Promise.resolve()

  function emptyState() {
    return { schemaVersion: SCHEMA_VERSION, presets: [] }
  }

  /** Queue one filesystem write behind every earlier write. */
  function enqueue(task) {
    const next = tail.then(task, task)
    tail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** Atomically write the canonical cache: tmp, then `.bak` of the old file, then rename. */
  async function persist() {
    const state = cache
    if (state === null) throw new StorageError('not-loaded', '预设尚未加载')
    await enqueue(async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(tmpFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      if (existsSync(file)) {
        try {
          await copyFile(file, bakFile)
        } catch {
          // A missing backup is not fatal: the rename below still commits.
        }
      }
      await rename(tmpFile, file)
    })
  }

  /**
   * Persist a validated v1 library as v2. The original v1 bytes are copied
   * before the rename; `presets.v1.json` is created EXCL and never replaced.
   */
  async function persistMigration(state) {
    await enqueue(async () => {
      await mkdir(dir, { recursive: true })
      await writeFile(tmpFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      try {
        await copyFile(file, v1BackupFile, fsConstants.COPYFILE_EXCL)
      } catch {
        // Best effort: an existing v1 backup stays untouched and never blocks migration.
      }
      if (existsSync(file)) {
        try {
          await copyFile(file, bakFile)
        } catch {
          // A missing backup is not fatal: the rename below still commits.
        }
      }
      await rename(tmpFile, file)
    })
  }

  /** Read, migrate/validate every row, and (for v1) persist the migration. */
  async function doLoad() {
    if (!existsSync(file)) {
      broken = null
      cache = emptyState()
      return cache
    }
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      broken = `预设文件读不出来：${error instanceof Error ? error.message : String(error)}`
      throw new StorageError('unreadable', broken)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      broken = '预设文件不是合法 JSON，已拒绝写入以免覆盖'
      throw new StorageError('corrupt', broken)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.presets)) {
      broken = '预设文件结构无法识别（缺少 presets 数组）'
      throw new StorageError('corrupt', broken)
    }
    let version = 1
    if (parsed.schemaVersion !== undefined) {
      if (typeof parsed.schemaVersion !== 'number') {
        broken = `预设文件版本无法识别：${String(parsed.schemaVersion)}`
        throw new StorageError('corrupt', broken)
      }
      version = parsed.schemaVersion
    }
    if (version > SCHEMA_VERSION) {
      broken = `预设文件版本 ${version} 高于本插件支持的 ${SCHEMA_VERSION}`
      throw new StorageError('newer', broken)
    }
    if (version !== 1 && version !== 2) {
      broken = `预设文件版本无法识别：${version}`
      throw new StorageError('corrupt', broken)
    }
    let presets
    try {
      presets = parsed.presets.map((raw, index) => {
        try {
          return version === 1
            ? migrateV1Preset(raw, { preserveUpdatedAt: true })
            : validatePreset(raw, { preserveUpdatedAt: true })
        } catch (error) {
          if (error instanceof PresetError) {
            throw new PresetError(error.reason, `第 ${index + 1} 个预设无法迁移或校验：${error.message}`)
          }
          throw error
        }
      })
    } catch (error) {
      broken = `预设文件含无法迁移或校验的条目，已整库拒读以免覆盖原文件：${error instanceof Error ? error.message : String(error)}`
      throw new StorageError('corrupt', broken)
    }
    const state = { schemaVersion: SCHEMA_VERSION, presets }
    if (version === 1) {
      try {
        await persistMigration(state)
      } catch (error) {
        throw new StorageError(
          'migration-failed',
          `预设库迁移写入失败，原文件保持不动：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    broken = null
    cache = state
    return cache
  }

  function load() {
    if (cache !== null) return Promise.resolve(cache)
    if (loading === null) {
      loading = doLoad().finally(() => {
        loading = null
      })
    }
    return loading
  }

  return {
    /** Absolute path of the backing file (diagnostics). */
    file,
    /** Directory that holds the file. */
    dir,

    /** Read the whole list, newest first, as detached copies. */
    async list() {
      const state = await load()
      return state.presets.map((preset) => cloneValue(preset))
    },

    /** Read one preset as a detached copy. */
    async get(id) {
      const state = await load()
      const found = state.presets.find((preset) => preset.id === id)
      return found === undefined ? undefined : cloneValue(found)
    },

    /** Insert or replace already-validated canonical presets in one durable write. */
    async upsertMany(presets) {
      if (presets.length === 0) return []
      const state = await load()
      const now = Date.now()
      for (const preset of presets) {
        const incoming = cloneValue(preset)
        const index = state.presets.findIndex((candidate) => candidate.id === incoming.id)
        const next = { ...incoming, updatedAt: now }
        if (index === -1) {
          state.presets.unshift({ ...next, createdAt: incoming.createdAt ?? now })
        } else {
          const existing = state.presets[index]
          const createdAt = typeof existing.createdAt === 'number' ? existing.createdAt : incoming.createdAt ?? now
          state.presets[index] = { ...existing, ...next, createdAt }
        }
      }
      await persist()
      return presets.map((preset) => preset.id)
    },

    /** Insert or replace one already-validated canonical preset. */
    async upsert(preset) {
      await this.upsertMany([preset])
      return preset.id
    },

    /** Remove one preset; returns whether it existed. */
    async remove(id) {
      const state = await load()
      const index = state.presets.findIndex((preset) => preset.id === id)
      if (index === -1) return false
      state.presets.splice(index, 1)
      await persist()
      return true
    },

    /** Machine-readable reason the file is unusable, or null. */
    brokenReason() {
      return broken
    },
  }
}
