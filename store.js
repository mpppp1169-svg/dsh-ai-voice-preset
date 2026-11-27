/**
 * Preset storage for dsh-ai-voice-preset.
 *
 * One JSON file per DSH home, written atomically (tmp + rename) with a `.bak`
 * copy of the previous good state. The store is the only writer of that file,
 * so writes are serialized through one promise chain instead of a lock.
 *
 * A file that cannot be parsed is never overwritten: every write fails until
 * the user fixes or moves the file, so a corrupt file cannot erase presets.
 *
 * @module dsh-ai-voice-preset/store
 */

import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** On-disk envelope version this build reads and writes. */
export const SCHEMA_VERSION = 1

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

/** True for an object that looks like a stored preset envelope entry. */
function looksLikePreset(value) {
  return value !== null && typeof value === 'object' && typeof value.id === 'string' && Array.isArray(value.pairs)
}

/**
 * Open the preset store.
 * @param {{dir?: string, onSkip?: (count: number) => void}} [options] overrides.
 */
export function createStore(options = {}) {
  const dir = options.dir ?? defaultDataDir()
  const file = join(dir, 'presets.json')
  const tmpFile = join(dir, 'presets.json.tmp')
  const bakFile = join(dir, 'presets.json.bak')

  /** @type {{schemaVersion: number, presets: object[]} | null} */
  let cache = null
  /** Reason the on-disk file is unusable, once discovered. @type {string | null} */
  let broken = null
  /** Serialized write chain: the store is the single writer of `presets.json`. */
  let tail = Promise.resolve()

  function emptyState() {
    return { schemaVersion: SCHEMA_VERSION, presets: [] }
  }

  /** Read the file once; a failed read throws until the file changes on disk. */
  async function load() {
    if (cache !== null) return cache
    if (!existsSync(file)) {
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
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.presets)) {
      broken = '预设文件结构无法识别（缺少 presets 数组）'
      throw new StorageError('corrupt', broken)
    }
    const version = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : SCHEMA_VERSION
    if (version > SCHEMA_VERSION) {
      broken = `预设文件版本 ${version} 高于本插件支持的 ${SCHEMA_VERSION}`
      throw new StorageError('newer', broken)
    }
    const presets = parsed.presets.filter(looksLikePreset)
    const skipped = parsed.presets.length - presets.length
    if (skipped > 0 && typeof options.onSkip === 'function') options.onSkip(skipped)
    cache = { schemaVersion: SCHEMA_VERSION, presets }
    return cache
  }

  /** Atomic write of the cache: tmp file, backup of the last good file, rename. */
  async function persist() {
    const state = cache
    if (state === null) throw new StorageError('not-loaded', '预设尚未加载')
    const write = async () => {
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
    }
    const next = tail.then(write, write)
    tail = next.then(
      () => undefined,
      () => undefined,
    )
    await next
  }

  return {
    /** Absolute path of the backing file (diagnostics). */
    file,
    /** Directory that holds the file. */
    dir,

    /** Read the whole list, newest first. */
    async list() {
      const state = await load()
      return state.presets.map((preset) => ({ ...preset }))
    },

    /** Read one preset. */
    async get(id) {
      const state = await load()
      const found = state.presets.find((preset) => preset.id === id)
      return found === undefined ? undefined : { ...found }
    },

    /** Insert or replace one already-validated preset. */
    async upsert(preset) {
      const state = await load()
      const index = state.presets.findIndex((candidate) => candidate.id === preset.id)
      const next = { ...preset, updatedAt: Date.now() }
      if (index === -1) {
        state.presets.unshift({ ...next, createdAt: preset.createdAt ?? Date.now() })
      } else {
        state.presets[index] = { ...state.presets[index], ...next }
      }
      await persist()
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
