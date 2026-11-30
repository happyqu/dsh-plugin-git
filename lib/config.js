/**
 * dsh-plugin-git — durable plugin settings.
 *
 * Deliberately a plain JSON file rather than `ctx.storageDomain`: the values
 * here are a handful of scalars, the file must be readable/editable by hand when
 * the UI is the thing that is broken, and a git path is exactly the setting a
 * user needs to fix *before* any UI works. A service dependency would make the
 * plugin unable to start on the profile where it is most needed.
 *
 * Nothing secret is stored here — there are no credentials in this plugin. Git
 * authentication is left to git itself (credential helper, SSH agent), which is
 * both safer and the thing users already have configured.
 */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEFAULT_AI_EXCLUDE_PATTERNS } from './shared/aiContextPolicy.js'

/** Defaults, and the schema the settings page renders. */
export const DEFAULT_CONFIG = {
  /** Absolute path to the git executable; empty means "resolve from PATH". */
  gitPath: '',
  editorPath: '',
  /** Repository used when no path is supplied by the caller. */
  defaultRepo: '',
  /** Last project location on this Host, independent of the active repository. */
  projectParent: '',
  projectFolder: '',
  /** Rename-detection threshold, as a percentage. Matches git's own default. */
  similarityThreshold: 50,
  /** Background remote updates are opt-in, independently of local refresh. */
  autoFetch: false,
  autoFetchInterval: 5,
  /** Whether DSH's "add workspace" entry opens this plugin's project chooser. */
  workspaceAddDialog: true,
  /** Whether AI commit-message generation is offered in the UI. */
  aiEnabled: true,
  /** Pinned provider for AI calls; empty follows the current DSH session model. */
  aiProvider: '',
  /** Pinned model for AI calls; empty follows the current DSH session model. */
  aiModel: '',
  /** Empty inherits the session effort, or the fixed model's default. */
  aiReasoningEffort: '',
  /** Language for AI-generated messages: 'zh' | 'en'; empty defaults to zh. */
  aiLanguage: 'zh',
  /** Newline-delimited globs excluded from commit-message patch bodies. */
  aiExcludePatterns: DEFAULT_AI_EXCLUDE_PATTERNS,
  /** Locale override for the panel: '' follows the DSH locale. */
  locale: '',
}

/** Configuration keys with their expected type, used to reject junk patches. */
const SCHEMA = {
  gitPath: 'string',
  editorPath: 'string',
  defaultRepo: 'string',
  projectParent: 'string',
  projectFolder: 'string',
  similarityThreshold: 'number',
  autoFetch: 'boolean',
  autoFetchInterval: 'number',
  workspaceAddDialog: 'boolean',
  aiEnabled: 'boolean',
  aiProvider: 'string',
  aiModel: 'string',
  aiReasoningEffort: 'string',
  aiLanguage: 'string',
  aiExcludePatterns: 'string',
  locale: 'string',
}

/** Where the settings file lives. */
export function configPath() {
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home !== '' ? home : join(homedir(), '.dsh')
  return join(base, 'git-plugin.json')
}

/**
 * A small, self-healing settings store.
 *
 * Reads are cached in memory and writes are atomic (temp file + rename), so a
 * crash mid-write cannot leave a truncated JSON file that bricks the plugin's
 * settings page.
 */
export class ConfigStore {
  /**
   * @param options - `{ path, logger }`.
   */
  constructor(options = {}) {
    this.path = options.path ?? configPath()
    this.logger = options.logger ?? null
    this.current = { ...DEFAULT_CONFIG }
    this.loaded = false
    /** The in-flight read, shared by concurrent {@link load} callers. */
    this.loading = null
    this.writeChain = Promise.resolve()
  }

  /**
   * Read the settings from disk once, tolerating a missing or corrupt file.
   *
   * Concurrent callers share ONE in-flight read. The first version set the
   * `loaded` flag BEFORE awaiting the read, so a second caller arriving during
   * that await saw `loaded === true` and got the untouched defaults back. That
   * is a classic async race. The cache must represent a completed read.
   *
   * @returns the loaded settings.
   */
  async load() {
    if (this.loaded) return this.current
    // Share one read between concurrent callers instead of racing.
    if (this.loading !== null) return this.loading
    this.loading = (async () => {
      try {
        const text = await readFile(this.path, 'utf8')
        const parsed = JSON.parse(text)
        this.current = sanitize({ ...DEFAULT_CONFIG, ...parsed })
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // A corrupt file must not take the plugin down: keep defaults, tell the
          // log, and let the next write heal it.
          this.logger?.warn?.(`[git] settings unreadable (${error?.code || error?.name || 'invalid data'})`)
        }
        this.current = { ...DEFAULT_CONFIG }
      }
      // Only now is the result real, so only now is the store "loaded".
      this.loaded = true
      this.loading = null
      return this.current
    })()
    return this.loading
  }

  /** The in-memory settings; `load()` first if that has not happened. */
  get() {
    return this.current
  }

  /**
   * Merge a patch and persist it.
   *
   * The in-memory value is updated first so the caller sees its change
   * immediately, but a failed write is REPORTED rather than swallowed: the old
   * version caught it and still resolved with the new settings, so the settings
   * page said "saved" while the file on disk still held the previous values, and
   * the next start silently reverted them.
   *
   * @param patch - partial settings.
   * @returns the resulting settings.
   * @throws when the settings could not be written to disk.
   */
  async update(patch) {
    await this.load()
    const clean = sanitize({ ...this.current, ...patch })
    this.current = clean
    const write = this.writeChain.then(() => this.write())
    // Keep the chain alive after a failure so later updates are still ordered.
    this.writeChain = write.catch(() => {})
    try {
      await write
    } catch (error) {
      this.logger?.warn?.(`[git] settings write failed (${error?.code || error?.name || 'error'}); the change is not durable`)
      throw new Error(`设置未能保存到磁盘（${error?.code || error?.message || '未知错误'}），重启后可能恢复为旧值`)
    }
    return clean
  }

  /** Persist the current settings atomically. */
  async write() {
    await mkdir(dirname(this.path), { recursive: true })
    const temp = `${this.path}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(this.current, null, 2)}\n`, 'utf8')
    await rename(temp, this.path)
  }
}

/**
 * Coerce a candidate settings object into the schema.
 *
 * Out-of-range and wrong-typed values are replaced by the default rather than
 * rejected wholesale, so one bad key never discards the rest of the user's
 * settings.
 *
 * @param candidate - merged settings.
 * @returns a valid settings object.
 */
export function sanitize(candidate) {
  const out = { ...DEFAULT_CONFIG }
  for (const [key, type] of Object.entries(SCHEMA)) {
    const value = candidate?.[key]
    if (type === 'string') {
      out[key] = typeof value === 'string' ? value : DEFAULT_CONFIG[key]
    } else if (type === 'boolean') {
      out[key] = typeof value === 'boolean' ? value : DEFAULT_CONFIG[key]
    } else if (type === 'number') {
      out[key] = Number.isFinite(value) ? Number(value) : DEFAULT_CONFIG[key]
    }
  }
  out.aiExcludePatterns = out.aiExcludePatterns.slice(0, 8000).split(/\r?\n/).slice(0, 100).join('\n')
  if (!out.aiExcludePatterns.trim()) out.aiExcludePatterns = DEFAULT_AI_EXCLUDE_PATTERNS
  if (out.aiLanguage !== 'zh' && out.aiLanguage !== 'en') out.aiLanguage = 'zh'
  if (out.similarityThreshold < 1) out.similarityThreshold = 1
  if (out.similarityThreshold > 100) out.similarityThreshold = 100
  out.autoFetchInterval = Math.max(1, Math.min(120, Math.round(out.autoFetchInterval)))
  return out
}
