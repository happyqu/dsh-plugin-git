/**
 * dsh-plugin-git — write operations.
 *
 * Every mutation of the working tree, the index, or the refs lives here, and
 * only here. That is a safety property, not tidiness: DSH's file sandbox
 * governs its *own* file tools and cannot constrain a git process we spawn, so
 * `git checkout` run from this plugin would rewrite the user's files no matter
 * what the session's file policy says. The defence has to be architectural:
 *
 *   1. one module owns every write, so an audit has one place to look;
 *   2. every operation declares whether it is destructive, so the UI can
 *      confirm the ones that are;
 *   3. nothing here is reachable from a read-only tool.
 *
 * Each function returns `{ ok, code, stdout, stderr, message }` rather than
 * throwing, because a failed `git push` is a normal user-facing outcome
 * (rejected non-fast-forward, auth refused, nothing to commit) and must reach
 * the UI as a message, not as a 500.
 */
import { git, meaningfulStderr, reportGitPhase } from './exec.js'
import { runCommitWithDiagnostics } from './commitDiagnostics.js'
import { summarizeCommitOutput } from './commitSummary.js'
import { readChangelistCommitPolicy } from './changelists.js'
import { blockedChangelistIds, blockedChangelistCommitPaths } from '../shared/changelistCommitPolicy.js'
export { commitPaths } from './scopedCommit.js'
export { stashChangelist } from './changelistStash.js'
export { launchConflictTool } from './conflictTool.js'
import { operationReview } from './operationReview.js'
import { canSkipOperation } from '../shared/operation.js'
export { resolveConflict, setIdentity } from './conflicts.js'
export { lfsInitialize, lfsTrack, lfsTransfer, lfsMigrate, lfsRestore } from './lfs.js'
export { rewriteCommits } from './rewrite.js'
// The interactive planner and the undo-point store are writes from the RPC layer's
// point of view — they are registered in WRITE_METHODS below — so they are
// re-exported here rather than reached into directly from rpc.js.
export { applyPlan } from './rebasePlan.js'
export { restoreUndoPoint, deleteUndoPoint } from './undo.js'
// Hunk-level staging: the same reasoning, and the RPC layer's write gate (confirmation
// token, write lock, cache invalidation) is what makes them safe to expose.
export { stageHunks, unstageHunks, discardHunks } from './hunks.js'
import { applyChangelistStash } from './changelistStash.js'
import { changelists, captureChangelistSnapshots } from './changelists.js'
import { isAbsolute, resolve } from 'node:path'
import { lstat } from 'node:fs/promises'
import { workbenchState, checkWorkbenchIdentity, resolveCommit } from './workbench.js'
export { createHostingRepository } from './hosting.js'
import { hostingPushArgs } from './hosting.js'
import { normalizedPath, openWorktree, worktreeManagementPreview, worktreeCreatePreview } from './worktrees.js'

/**
 * Risk levels a caller can use to decide how much confirmation to demand.
 * `safe` still mutates something, but nothing is lost.
 */
export const Risk = {
  /** Changes index or refs without discarding any content. */
  SAFE: 'safe',
  /** Can discard uncommitted work. */
  DESTRUCTIVE: 'destructive',
  /** Can rewrite published history. */
  HISTORY_REWRITE: 'history-rewrite',
}

/** Operations that discard uncommitted content, by method name. */
const DESTRUCTIVE_METHODS = new Set([
  'resolveConflict',
  'discardPath',
  'discardPaths',
  'discardAll',
  'checkout',
  'stashDrop',
  'clean',
  // `reset --hard` throws away every uncommitted change.
  'resetTo',
  // Aborting a merge/rebase/cherry-pick discards every conflict resolution made
  // so far. The commits themselves survive, but the user's work on the conflict
  // does not — that is worth a confirmation.
  'abortOperation',
  'workbenchAction',
  'removeWorktree',
  'manageWorktree',
  'restoreRevision',
  // Discarding a hunk reverts lines on disk, so it needs the same confirmation as
  // discarding a whole file. Staging and unstaging only move content between the index
  // and the working tree and cannot lose either, so they stay safe.
  'discardHunks',
  // NOTE: `rebase` is deliberately NOT here. It replaces commits on the current
  // branch, which is a history rewrite rather than a discard of uncommitted work —
  // and the old placement made the confirmation say "discards your uncommitted
  // changes", which was simply untrue. See `riskOf` below.
])

/**
 * Classify a write method's risk, so the UI can pick its confirmation level.
 *
 * The risk depends on the ARGUMENTS, not just the method name, wherever the
 * method is only *capable* of harm in some of its modes:
 *
 * - `push` rewrites published history ONLY when forced. A plain `git push` is
 *   fast-forward-only — git itself rejects a non-fast-forward update — so it
 *   cannot discard anyone's commits. Demanding a "will rewrite published
 *   history" confirmation for every ordinary push trains the user to click
 *   through the dialog, which is exactly what makes the real force-push warning
 *   worthless. Only `--force-with-lease` is classified as a history rewrite.
 * - `resetTo` is treated as destructive in EVERY mode, even though `--soft` and
 *   `--mixed` keep the working tree: the caller can ask for `hard`, and erring
 *   toward an extra confirmation on a destructive-capable operation is the only
 *   safe direction to be wrong in.
 *
 * @param method - the write method name.
 * @param request - the write payload, when the caller has one. Callers that only
 *   know the method name (e.g. a tool listing) may omit it and get the
 *   conservative answer.
 * @returns a {@link Risk} value.
 */
export function riskOf(method, request) {
  if (method === 'continueOperation' && request?.skip === true) return Risk.DESTRUCTIVE
  if (method === 'lfsMigrate' || method === 'lfsRestore') return Risk.HISTORY_REWRITE
  // Rewording or squashing unpushed commits replaces them with new SHAs. Even
  // when nothing is pushed, the old SHAs stop resolving, so this can never be
  // classified as safe.
  if (method === 'rewriteCommits') return Risk.HISTORY_REWRITE
  // `rebase` replaces commits on the current branch, which is the definition of a
  // history rewrite, whether or not they were published. It used to be classified
  // as destructive, and the confirmation read "discards your uncommitted changes" —
  // describing something this operation does not do (a rebase refuses to start on a
  // dirty tree). Sharing the rewrite class is also what lets the panel offer the
  // same undo point for a rebase, a reword and an interactive cleanup.
  if (method === 'rebase' || method === 'applyPlan') return Risk.HISTORY_REWRITE
  // Restoring an undo point by moving the branch is a rewrite; the `.keep` mode
  // refuses rather than overwrite, so it cannot lose uncommitted work.
  if (method === 'restoreUndoPoint' && request?.mode !== 'branch') return Risk.HISTORY_REWRITE
  // Deleting an undo point only removes a marker; the commits survive in the reflog
  // until Git prunes them, so it cannot lose content by itself.
  if (method === 'deleteUndoPoint') return Risk.SAFE
  // `cherry-pick` does not rewrite anything, but it DOES create a new commit on the
  // current branch. It was classified as safe, which meant a commit appeared with no
  // confirmation at all — the one write in this table that asked nothing. It shares
  // the rewrite class because the panel's confirmation for that class is exactly the
  // question worth asking here: "this changes commits without a commit form".
  // The QUEUE form does the same thing N times at once, so the same reasoning applies
  // and it would be worse to confirm one pick but not a batch of them.
  if (method === 'cherryPick' || method === 'cherryPickQueue') return Risk.HISTORY_REWRITE
  if (method === 'commit' && request?.amend === true) return Risk.HISTORY_REWRITE
  if (DESTRUCTIVE_METHODS.has(method)) return Risk.DESTRUCTIVE
  if (method === 'push') {
    return request?.forceWithLease === true ? Risk.HISTORY_REWRITE : Risk.SAFE
  }
  // Deleting a REMOTE branch or tag is a push of a deletion, so it removes a ref
  // other people may already have — the same class of harm as a force push, and
  // it must not be reachable without a confirmation token. Deleting a LOCAL ref
  // only touches this checkout, so it stays safe.
  if ((method === 'deleteBranch' || method === 'deleteTag') && request?.remote === true) {
    return Risk.HISTORY_REWRITE
  }
  return Risk.SAFE
}

/**
 * Normalize a git write outcome into a UI-friendly result.
 * @param result - raw exit facts.
 * @returns `{ ok, code, stdout, stderr, message }`.
 */
export function writeResult(result) {
  const stderr = meaningfulStderr(result.stderr)
  return {
    ok: result.code === 0,
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.commitDiagnostics ? { commitDiagnostics: result.commitDiagnostics } : {}),
    message: result.code === 0 ? (result.stdout.trim() || stderr || '完成') : (stderr || result.stdout.trim() || `退出码 ${result.code}`),
  }
}

/**
 * Stage paths, or everything.
 * @param repo - the repository session.
 * @param request - `{ paths }`; empty means `add -A`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function stage(repo, request, options = {}) {
  if (Array.isArray(request.paths) && (!request.paths.length || !request.paths.every(isSafePath))) throw new Error('请选择有效文件')
  const paths = Array.isArray(request.paths) ? request.paths.filter(isSafePath) : []
  const unmerged = await repo.run(['ls-files', '-u', '-z'], options)
  if (unmerged.code !== 0) throw new Error('无法检查冲突状态，请刷新后重试')
  const selected = paths.map(path => path.replaceAll('\\', '/').split('/').filter(part => part && part !== '.').join('/'))
  const conflicts = unmerged.stdout.split('\0').filter(Boolean).map(record => record.slice(record.indexOf('\t') + 1))
    .filter(path => !selected.length || selected.some(target => target === '' || target === path || path.startsWith(target + '/')))
  if (conflicts.length) throw new Error('存在未解决的冲突，请在冲突编辑器中检查结果并标记已解决。\n' + [...new Set(conflicts)].slice(0, 20).join('\n'))
  if (paths.length) return writePathSelection(repo, ['add'], paths, options)
  return writeResult(await repo.runWrite(['add', '-A'], { timeoutMs: 60_000, signal: options.signal }))
}

/**
 * Unstage paths, or everything.
 *
 * `git restore --staged` needs git 2.23; `reset HEAD --` is the form that works
 * everywhere and means the same thing for this purpose.
 *
 * The pathspec form tolerates an unborn HEAD, but the bare form does not:
 * `git reset -q HEAD` answers "ambiguous argument 'HEAD'" before the first
 * commit exists. Unstaging everything is exactly what a user does in a brand new
 * repository, so that case falls back to `git reset -q`, which defaults to HEAD
 * when there is one and to the empty tree when there is not.
 *
 * @param repo - the repository session.
 * @param request - `{ paths }`; empty means everything.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function unstage(repo, request, options = {}) {
  if (Array.isArray(request.paths) && (!request.paths.length || !request.paths.every(isSafePath))) throw new Error('请选择有效文件')
  const paths = Array.isArray(request.paths) ? request.paths.filter(isSafePath) : []
  if (paths.length) return writePathSelection(repo, ['reset', '-q', 'HEAD'], paths, options)
  const head = await repo.run(['rev-parse', '--verify', 'HEAD'], options)
  const args = head.code === 0 ? ['reset', '-q', 'HEAD'] : ['reset', '-q']
  return writeResult(await repo.runWrite(args, { timeoutMs: 60_000, signal: options.signal }))
}

async function writePathSelection(repo, command, paths, options) {
  let completed = 0
  const items = [...new Set(paths)]
  for (let index = 0; index < items.length;) {
    const chunk = []; let length = 0
    while (index < items.length && chunk.length < 100 && length + items[index].length < 12000) { length += items[index].length + 3; chunk.push(items[index++]) }
    if (!chunk.length) throw new Error('文件路径过长')
    const result = writeResult(await repo.runWrite(['--literal-pathspecs', ...command, '--', ...chunk], { timeoutMs: 60000, signal: options.signal }))
    if (!result.ok) return { ...result, message: `已处理 ${completed}/${items.length} 个文件；${result.message}` }
    completed += chunk.length
  }
  return { ok: true, message: `已${command[0] === 'add' ? '暂存' : '取消暂存'} ${completed} 个文件`, stdout: '', stderr: '' }
}

/**
 * Discard working-tree changes in one path.
 *
 * Tracked files are restored from the index; untracked files are removed. Those
 * are different git operations and conflating them either silently deletes an
 * untracked file the user wanted or leaves a modified one behind.
 *
 * @param repo - the repository session.
 * @param request - `{ path, untracked }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function discardPath(repo, request, options = {}) {
  return discardPaths(repo, { paths: [request.path], untrackedPaths: request.untracked === true ? [request.path] : [] }, options)
}

const discardPathKey = path => path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
const hasDiscardableChange = file => file.kind === 'untracked' || (file.worktree && file.worktree !== '.')

/** Discard explicit paths; preserve staged, ignored and nested repository content. */
export async function discardPaths(repo, request, options = {}) {
  if (!Array.isArray(request.paths) || !request.paths.length || !request.paths.every(path => isSafePath(path, { allowLeadingDash: true }))) throw new Error('请选择有效文件')
  const paths = [...new Map(request.paths.map(path => [discardPathKey(path), path])).values()]
  const status = await repo.status({ force: true, signal: options.signal })
  const files = new Map(status.files.map(file => [discardPathKey(file.path), file]))
  const expectedUntracked = Array.isArray(request.untrackedPaths) ? new Set(request.untrackedPaths.map(discardPathKey)) : null
  const tracked = [], untracked = [], skipped = []
  const nestedRepositories = []
  for (const path of paths) {
    const file = files.get(discardPathKey(path))
    let reason
    if (!file || !hasDiscardableChange(file)) reason = '已无未暂存改动'
    else if (file.nestedRepository) {
      reason = '独立 Git 仓库，已保留；请使用列表中的“打开仓库”或“本地忽略”'
      nestedRepositories.push({ path: file.path, root: file.nestedRepository.root })
    }
    else if (file.kind === 'unmerged') reason = '存在冲突，请在冲突面板处理'
    else if (file.submodule?.startsWith('S')) reason = '子模块改动，请在子模块仓库中处理'
    else if (file.kind === 'ignored') reason = '已被忽略，保留此文件'
    else if (expectedUntracked && expectedUntracked.has(discardPathKey(path)) !== (file.kind === 'untracked')) reason = '文件状态已变化，请重新确认'
    if (reason) { skipped.push(`${path}：${reason}`); continue }
    ;(file.kind === 'untracked' ? untracked : tracked).push(file.path)
  }
  let completed = 0
  const selected = tracked.concat(untracked)
  const restore = ['restore', '--worktree']
  for (const [items, command] of [[tracked, restore], [untracked, ['clean', '-f']]]) {
    for (let index = 0; index < items.length;) {
      const chunk = []; let length = 0
      while (index < items.length && chunk.length < 100 && length + items[index].length < 12000) { length += items[index].length + 3; chunk.push(items[index++]) }
      if (!chunk.length) throw new Error('文件路径过长')
      const result = writeResult(await repo.runWrite(['--literal-pathspecs', ...command, '--', ...chunk], { timeoutMs: 60000, signal: options.signal }))
      if (!result.ok) return { ...result, message: `已处理 ${completed}/${paths.length} 个文件；${result.message}` }
      completed += chunk.length
    }
  }
  // Git clean/restore can exit successfully without removing a nested repo or
  // restoring a submodule. Verify the actual worktree instead of reporting success.
  const remaining = selected.length ? await repo.status({ force: true, signal: options.signal }) : status
  const selectedKeys = new Set(selected.map(discardPathKey))
  const untrackedKeys = new Set(untracked.map(discardPathKey))
  const unresolved = remaining.files.filter(file => selectedKeys.has(discardPathKey(file.path)) && (hasDiscardableChange(file) || untrackedKeys.has(discardPathKey(file.path))))
  for (const path of untracked) {
    if (unresolved.some(file => discardPathKey(file.path) === discardPathKey(path))) continue
    try {
      const info = await lstat(resolve(repo.root, path))
      // An empty directory with ignored contents may legitimately remain.
      if (!info.isDirectory()) unresolved.push({ path })
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error }
  }
  const details = skipped.concat(unresolved.map(file => `${file.path}：改动仍存在，请刷新后检查；嵌套仓库需单独处理`))
  const message = `已丢弃 ${Math.max(0, completed - unresolved.length)} 个文件的未暂存改动` + (details.length ? `；${details.length} 项未处理：\n${details.slice(0, 20).join('\n')}${details.length > 20 ? '\n…' : ''}` : '')
  return { ok: details.length === 0, message, stdout: '', stderr: '',
    ...(nestedRepositories.length ? { errorCode: 'git/nested-repository', nestedRepositories } : {}) }
}

/** Discard unstaged changes only, including repositories with no tracked files. */
export async function discardAll(repo, request, options = {}) {
  const status = await repo.status({ force: true, signal: options.signal })
  const files = status.files.filter(hasDiscardableChange)
  if (!files.length) return { ok: true, message: '没有未暂存改动', stdout: '', stderr: '' }
  return discardPaths(repo, { paths: files.map(file => file.path), untrackedPaths: files.filter(file => file.kind === 'untracked').map(file => file.path) }, options)
}

/**
 * Remove untracked files only.
 * @param repo - the repository session.
 * @param request - `{ directories, dryRun }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function clean(repo, request, options = {}) {
  const args = ['clean', '-f']
  if (request.directories === true) args.push('-d')
  if (request.dryRun === true) args.push('-n')
  return writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal }))
}

/**
 * Create a commit.
 *
 * @param repo - the repository session.
 * @param request - `{ message, signoff, noVerify, allowEmpty, paths }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function commit(repo, request, options = {}) {
  reportGitPhase(options.signal, 'commit.phase.validating')
  const unmerged = await repo.run(['ls-files', '-u'], options)
  if (unmerged.code !== 0 || unmerged.stdout.trim()) throw new Error('请先解决并暂存全部冲突文件')
  const message = typeof request.message === 'string' ? request.message : ''
  if (message.trim() === '') {
    return { ok: false, code: null, message: '提交信息不能为空', stdout: '', stderr: '' }
  }
  const args = ['commit']
  if (request.amend === true) args.push('--amend')
  if (request.signoff === true) args.push('--signoff')
  if (request.noVerify === true) args.push('--no-verify')
  if (request.allowEmpty === true) args.push('--allow-empty')
  if (message.trim() !== '') args.push('-m', message)
  else args.push('--no-edit')
  const paths = Array.isArray(request.paths) ? request.paths.filter(isSafePath) : []
  const policy = await readChangelistCommitPolicy(repo, options)
  if (blockedChangelistIds(policy).size) {
    const status = await repo.status({ ...options, force: true })
    const candidates = paths.length ? paths : (status.files || []).filter(file => file.kind !== 'untracked' && !['.', ' ', '?'].includes(file.index)).map(file => file.path)
    const checked = new Set(candidates)
    if (paths.length) {
      const matched = await repo.run(['ls-files', '-z', '--', ...paths], options)
      if (matched.code !== 0) throw new Error('无法检查提交范围中的屏蔽列表')
      for (const path of matched.stdout.split('\0').filter(Boolean)) checked.add(path)
      for (const file of status.files || []) if (paths.some(path => file.path.startsWith(path.replace(/\/$/, '') + '/'))) checked.add(file.path)
    }
    for (const file of status.files || []) if (checked.has(file.path) && file.originalPath) checked.add(file.originalPath)
    const blocked = blockedChangelistCommitPaths(policy, Array.from(checked))
    if (blocked.length) throw new Error('暂存区包含已屏蔽提交的改动列表，请先取消这些文件的暂存或允许提交。\n' + blocked.slice(0, 20).join('\n'))
  }
  if (paths.length > 0) args.push('--', ...paths)
  const before = await repo.run(['rev-parse', '--verify', 'HEAD'], options)
  options.signal?.throwIfAborted()
  const result = await runCommitWithDiagnostics(repo, args, {
    timeoutMs: 180_000,
    signal: options.signal,
    // Match the literal paths checked above, including route names like [id].
    env: { GIT_LITERAL_PATHSPECS: '1' },
    // A commit can legitimately open an editor when neither -m nor --no-edit is
    // given; we always pass one of them, and this keeps a stray hook from
    // blocking forever.
    input: undefined,
  })
  if (result.code !== 0 && (result.timedOut || result.killed || options.signal?.aborted)) {
    reportGitPhase(options.signal, 'commit.phase.confirming')
    try {
      const after = await repo.run(['rev-parse', '--verify', 'HEAD'], { signal: undefined })
      if (after.code !== before.code || after.stdout.trim() !== before.stdout.trim()) {
        return { ...writeResult(result), message: 'HEAD 已变化，提交结果需确认，请查看提交历史，勿重复提交。\n' + result.stderr,
          recovery: { kind: 'commit-result-uncertain', before: before.code === 0 ? before.stdout.trim() : null, after: after.code === 0 ? after.stdout.trim() : null } }
      }
    } catch { return { ...writeResult(result), message: '无法确认提交结果，请查看提交历史，勿重复提交。\n' + result.stderr } }
  }
  if (result.code === 0) {
    // `git commit` lists one line per created/deleted/renamed file, which is
    // thousands of lines for a large commit. The summary keeps the commit
    // header and the change totals; the raw text stays in `stdout`.
    const outcome = writeResult(result)
    return { ...outcome, message: summarizeCommitOutput(result.stdout, outcome.message) }
  }
  return writeResult(result)
}

/**
 * Create a branch.
 * @param repo - the repository session.
 * @param request - `{ name, startPoint, checkout, force }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function createBranch(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (name === '') return { ok: false, code: null, message: '分支名不能为空', stdout: '', stderr: '' }
  await validateBranchName(repo, name, options)
  if (request.startPoint) await resolveCommit(repo, request.startPoint, options)
  const args = request.checkout === true ? ['checkout', '-b', name] : ['branch', name]
  if (request.force === true && request.checkout !== true) args.splice(1, 0, '-f')
  if (typeof request.startPoint === 'string' && request.startPoint !== '') args.push(request.startPoint)
  if (request.track === true) args.splice(1, 0, '--track')
  else if (request.track === false) args.splice(1, 0, '--no-track')
  return writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal }))
}

/**
 * Check out a ref. Destructive: uncommitted work can be lost.
 * @param repo - the repository session.
 * @param request - `{ ref, detached, force }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function checkout(repo, request, options = {}) {
  const ref = typeof request.ref === 'string' ? request.ref.trim().replace(/^refs\/heads\//, '') : ''
  if (ref === '') return { ok: false, code: null, message: '缺少目标分支或提交', stdout: '', stderr: '' }
  if (ref.startsWith('-') || /[\0\r\n]/.test(ref)) throw new Error('无效的引用')
  if (request.localBranch === true) {
    if (request.force === true || request.detached === true) throw new Error('直接切换本地分支不支持强制或游离检出')
    await validateBranchName(repo, ref, options)
    const exists = await repo.run(['show-ref', '--verify', '--quiet', `refs/heads/${ref}`], options)
    if (exists.code !== 0) throw new Error('本地分支不存在，请刷新分支列表')
    return writeResult(await repo.runWrite(['checkout', '--no-guess', ref, '--'], { timeoutMs: 180_000, signal: options.signal }))
  }
  // Tags (including annotated tags) identify commits, never local branches.
  // Resolve the fully qualified ref so a same-named branch cannot be selected.
  if (ref.startsWith('refs/tags/')) {
    const sha = await resolveCommit(repo, ref, options)
    return writeResult(await repo.runWrite(['checkout', ...(request.force === true ? ['--force'] : []), '--detach', sha, '--'], { timeoutMs: 180_000, signal: options.signal }))
  }
  const args = ['checkout']
  if (request.force === true) args.push('--force')
  args.push(request.detached === true ? '--detach' : ref)
  if (request.detached === true) args.push(ref)
  return writeResult(await repo.runWrite(args, { timeoutMs: 180_000, signal: options.signal }))
}

/**
 * Delete a branch.
 * @param repo - the repository session.
 * @param request - `{ name, force, remote }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function deleteBranch(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (name === '') return { ok: false, code: null, message: '分支名不能为空', stdout: '', stderr: '' }
  await validateBranchName(repo, name, options)
  if (request.remote === true) await validateRemote(repo, request.remoteName || 'origin', options)
  const args = request.remote === true
    ? ['push', request.remoteName ?? 'origin', '--delete', name]
    : ['branch', request.force === true ? '-D' : '-d', name]
  return writeResult(await repo.runWrite(args, { timeoutMs: 180_000, signal: options.signal }))
}

/**
 * Create a tag.
 * @param repo - the repository session.
 * @param request - `{ name, ref, message, force }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function createTag(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (name === '') return { ok: false, code: null, message: '标签名不能为空', stdout: '', stderr: '' }
  if (name.startsWith('-') || /[\0\r\n]/.test(name)) throw new Error('标签名称不合法')
  const valid = await repo.run(['check-ref-format', `refs/tags/${name}`], options)
  if (valid.code !== 0) throw new Error('标签名称不合法')
  const target = request.ref ? await resolveCommit(repo, request.ref, options) : null
  const args = ['tag']
  if (request.force === true) args.push('-f')
  if (typeof request.message === 'string' && request.message.trim() !== '') args.push('-a', '-m', request.message, name)
  else args.push(name)
  // A target needed `--`: without it git reads the value after NAME as a path
  // filter instead of a commit, and the tag silently landed on HEAD.
  if (target) args.push('--', target)
  return writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal }))
}

/**
 * Delete a tag.
 * @param repo - the repository session.
 * @param request - `{ name, remote }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function deleteTag(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (name === '') return { ok: false, code: null, message: '标签名不能为空', stdout: '', stderr: '' }
  const args = request.remote === true
    ? ['push', request.remoteName ?? 'origin', '--delete', name]
    : ['tag', '-d', name]
  return writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal }))
}

/**
 * Rename a tag.
 *
 * `git tag` has no rename verb: `git tag NEW OLD` creates a second tag on the
 * same commit and leaves the old one in place, which is a duplicate, not a
 * rename. So the new ref is created first and the old one removed only after
 * that succeeded — a failure half-way leaves BOTH names pointing at the commit,
 * which the user can see and resolve, rather than leaving the tag missing.
 *
 * @param repo - the repository session.
 * @param request - `{ from, to, force }`.
 * @param options - cancellation.
 * @returns the write outcome; `ok` is false if the new name was not created,
 *   while a failure to remove the OLD name is reported in `warning` (the tag
 *   still exists under both names).
 */
export async function renameTag(repo, request, options = {}) {
  const tagName = value => typeof value === 'string' ? value.trim() : ''
  const from = tagName(request.from), to = tagName(request.to)
  if (to === '') return { ok: false, code: null, message: '需要新的标签名', stdout: '', stderr: '' }
  if (from === to) return { ok: true, code: 0, message: '标签名称未变化', stdout: '', stderr: '' }
  await validateTagName(repo, to, options)
  if (from !== '') await validateTagName(repo, from, options)
  // The source must exist; `git tag NAME refs/tags/…` would otherwise fail
  // later with a message about the wrong thing.
  if (from !== '') {
    const existing = await repo.run(['rev-parse', '--verify', '--quiet', `refs/tags/${from}`], options)
    if (existing.code !== 0) return { ok: false, code: null, message: '标签不存在，请刷新后重试', stdout: '', stderr: '' }
  }
  const args = ['tag']
  if (request.force === true) args.push('-f')
  // The new ref points at the OLD tag's commit (or, for an annotated source, at
  // its peeled commit): `refs/tags/<from>` resolves to the commit, so the copy
  // is a lightweight tag even when the old one was annotated. That is the
  // honest outcome — the old tag's message belongs to the old name.
  args.push(to, '--', `refs/tags/${from}`)
  const created = writeResult(await repo.runWrite(args, { timeoutMs: 60_000, signal: options.signal }))
  if (!created.ok) return created
  const removed = await repo.runWrite(['tag', '-d', '--', from], { timeoutMs: 60_000, signal: options.signal })
  const warning = removed.code === 0 ? null
    : `已创建 ${to}，但删除旧名 ${from} 失败：${meaningfulStderr(removed.stderr) || `退出码 ${removed.code}`}`
  return { ...created, message: warning || created.message, ...(warning ? { warning } : {}) }
}

/**
 * Push one tag to a remote.
 *
 * Deliberately its own method rather than a `push` request: `push` validates its
 * refspec through {@link validatePushRefspec}, which refuses everything that is
 * not a plain branch→branch form. A tag needs `refs/tags/<name>:refs/tags/<name>`,
 * and loosening that validator to accept it would also let `+force` and
 * `:delete` refspecs through the ordinary branch path.
 *
 * @param repo - the repository session.
 * @param request - `{ name, remote }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function pushTag(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (name === '') return { ok: false, code: null, message: '标签名不能为空', stdout: '', stderr: '' }
  await validateTagName(repo, name, options)
  const remotes = await repo.remotes(options)
  const remote = typeof request.remote === 'string' && request.remote !== '' ? request.remote : remotes.length === 1 ? remotes[0].name : ''
  if (remote === '') {
    return { ok: false, code: null, stdout: '', stderr: '', message: remotes.length === 0 ? '尚未配置远端，请先添加远端' : '有多个远端，请选择推送到的远端' }
  }
  await validateRemote(repo, remote, options)
  const args = ['push', '--', remote, `refs/tags/${name}:refs/tags/${name}`]
  return writeResult(await repo.runWrite(args, { timeoutMs: 180_000, signal: options.signal }))
}

/**
 * Move a tag to another commit.
 *
 * Offered as its own verb because "delete and recreate" is how a user would
 * otherwise do it, and the delete half can leave the tag missing entirely when
 * the create half fails. `-f` is explicit here: the method exists to REPLACE a
 * ref, so requiring the flag keeps a bare call from silently overwriting a tag
 * somebody else may already have fetched.
 *
 * @param repo - the repository session.
 * @param request - `{ name, ref, message }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function moveTag(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (name === '') return { ok: false, code: null, message: '标签名不能为空', stdout: '', stderr: '' }
  await validateTagName(repo, name, options)
  const target = await resolveCommit(repo, request.ref, options)
  if (!target) return { ok: false, code: null, message: '目标提交不存在，请刷新后重试', stdout: '', stderr: '' }
  const message = typeof request.message === 'string' ? request.message.trim() : ''
  // An annotated tag keeps its tagger metadata when moved with a message; a
  // bare `tag -f` only moves the ref and leaves no new object behind.
  const args = message !== ''
    ? ['tag', '-f', '-a', '-m', message, name, '--', target]
    : ['tag', '-f', name, '--', target]
  return writeResult(await repo.runWrite(args, { timeoutMs: 60_000, signal: options.signal }))
}

/**
 * Stash the working tree.
 * @param repo - the repository session.
 * @param request - `{ message, includeUntracked, stagedOnly, keepIndex }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function stashPush(repo, request, options = {}) {
  if (Array.isArray(request.paths) && (!request.paths.length || !request.paths.every(isSafePath))) throw new Error('请选择有效文件')
  const stdinPaths = request.paths?.length > 0
  const state = await changelists(repo, {}, options)
  const before = await repo.run(['rev-parse', '--verify', 'refs/stash'], options)
  const args = request.paths?.length ? ['--literal-pathspecs', 'stash', 'push'] : ['stash', 'push']
  if (request.includeUntracked === true) args.push('-u')
  if (request.stagedOnly === true) args.push('--staged')
  if (request.keepIndex === true) args.push('--keep-index')
  if (typeof request.message === 'string' && request.message.trim() !== '') {
    args.push('-m', request.message)
  }
  if (Array.isArray(request.paths) && request.paths.length > 0) {
    args.push('--pathspec-from-file=-', '--pathspec-file-nul')
  }
  const result = writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal,
    input: stdinPaths ? [...new Set(request.paths)].join('\0') + '\0' : undefined }))
  if (result.ok) {
    const after = await repo.run(['rev-parse', '--verify', 'refs/stash'], options)
    if (after.code === 0 && after.stdout.trim() !== before.stdout.trim()) {
      repo.cache.invalidate()
      try { await changelists(repo, { action: 'stashImport', internal: true, sha: after.stdout.trim(), snapshots: captureChangelistSnapshots(state, request.paths) }, options) }
      catch (error) { result.message += '；列表归属保存失败：' + error.message }
    }
  }
  return result
}

/** Add one untracked path to the root .gitignore. */
export async function ignorePath(repo, request) {
  if (!isSafePath(request.path)) return { ok: false, message: '路径不安全' }
  const { readFile, appendFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const target = join(repo.root, '.gitignore')
  const pattern = '/' + request.path.replace(/\\/g, '/').replace(/[\*?\[\]#! ]/g, '\\$&')
  let current = ''
  try { current = await readFile(target, 'utf8') } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (current.split(/\r?\n/).includes(pattern)) {
    return { ok: true, code: 0, message: '已在 .gitignore 中', stdout: '', stderr: '' }
  }
  await appendFile(target, (current !== '' && !current.endsWith('\n') ? '\n' : '') + pattern + '\n', 'utf8')
  return { ok: true, code: 0, message: '已添加到 .gitignore', stdout: '', stderr: '' }
}

export { ignoreLocalPath, removeLocalIgnoreRules } from './localIgnore.js'

/** Verify a selected stash still has the identity the UI reviewed. */
async function checkStashIdentity(repo, request, options) {
  if (typeof request.expectedSha !== 'string' || request.expectedSha === '') return null
  const result = await repo.run(['rev-parse', '--verify', request.ref], { signal: options.signal, timeoutMs: 15_000 })
  if (result.code === 0 && result.stdout.trim() === request.expectedSha) return null
  return { ok: false, code: 1, stdout: '', stderr: '', message: '储藏列表已变化，请刷新后重试' }
}

/**
 * Apply or pop a stash.
 * @param repo - the repository session.
 * @param request - `{ ref, pop, expectedSha? }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function stashApply(repo, request, options = {}) {
  const changed = await checkStashIdentity(repo, request, options)
  if (changed) return changed
  const identity = await repo.run(['rev-parse', '--verify', request.ref || 'refs/stash'], options)
  const state = await changelists(repo, {}, options)
  const restoreIndex = typeof request.restoreIndex === 'boolean' ? request.restoreIndex : state.stashLists?.[identity.stdout.trim()]?.kind === 'changelist'
  const args = ['stash', request.pop === true ? 'pop' : 'apply']
  if (restoreIndex) args.push('--index')
  if (typeof request.ref === 'string' && request.ref !== '') args.push(request.ref)
  const result = restoreIndex && state.stashLists?.[identity.stdout.trim()]?.kind === 'changelist'
    ? await applyChangelistStash(repo, request, identity.stdout.trim(), options)
    : writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal }))
  if (identity.code === 0) {
    repo.cache.invalidate()
    try { await changelists(repo, { action: 'stashRestore', sha: identity.stdout.trim(), internal: true }, options) }
    catch (error) { result.message += '；改动列表归属恢复失败：' + error.message }
    if (result.ok && request.pop && result.dropped !== false) await changelists(repo, { action: 'stashForget', sha: identity.stdout.trim(), internal: true }, options).catch(() => {})
  }
  return result
}

/**
 * Drop a stash entry. Destructive.
 * @param repo - the repository session.
 * @param request - `{ ref, expectedSha? }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function stashDrop(repo, request, options = {}) {
  const changed = await checkStashIdentity(repo, request, options)
  if (changed) return changed
  const args = ['stash', 'drop']
  if (typeof request.ref === 'string' && request.ref !== '') args.push(request.ref)
  const identity = await repo.run(['rev-parse', '--verify', request.ref || 'refs/stash'], options)
  const result = writeResult(await repo.runWrite(args, { timeoutMs: 60_000, signal: options.signal }))
  if (result.ok && identity.code === 0) await changelists(repo, { action: 'stashForget', sha: identity.stdout.trim(), internal: true }, options).catch(() => {})
  return result
}

/**
 * Fetch from a remote.
 * @param repo - the repository session.
 * @param request - `{ remote, branch, prune, all, tags }`, or `{ name, upstream }`
 *   to fetch a local branch's configured upstream without changing its checkout.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function fetch(repo, request, options = {}) {
  let destination = null
  if (request.name) {
    await validateBranchName(repo, request.name, options)
    if (request.updateLocal === true) {
      const trees = await repo.worktrees(options)
      if (trees.some(tree => tree.branch === `refs/heads/${request.name}`)) throw new Error('此分支已被工作树检出，请在对应工作树中拉取')
    }
    const [refs, remote, mergeRef] = await Promise.all([
      repo.run(['for-each-ref', '--format=%(refname)%00%(upstream)', `refs/heads/${request.name}`], options),
      repo.run(['config', '--get', `branch.${request.name}.remote`], options),
      repo.run(['config', '--get', `branch.${request.name}.merge`], options),
    ])
    const record = refs.stdout.split('\n').map(line => line.split('\0')).find(row => row[0] === `refs/heads/${request.name}`)
    const upstream = record?.[1]?.trim(), remoteName = remote.stdout.trim(), merge = mergeRef.stdout.trim()
    if (!upstream?.startsWith('refs/remotes/') || remote.code !== 0 || mergeRef.code !== 0 || !merge.startsWith('refs/heads/')) throw new Error('请先设置远程上游分支')
    if (request.upstream && request.upstream !== upstream) throw new Error('上游分支已变化，请刷新后重试')
    destination = upstream
    request = { ...request, remote: remoteName, branch: merge.slice(11), all: false }
  }
  const args = ['fetch']
  if (request.updateLocal === true) args.push('--refmap=')
  if (request.all === true) args.push('--all')
  if (request.prune === true) args.push('--prune')
  if (request.tags === true) args.push('--tags')
  if (typeof request.remote === 'string' && request.remote !== '') args.push(request.remote)
  if (request.branch) {
    if (request.all || !request.remote) throw new Error('获取分支时必须指定远端')
    await validateRemote(repo, request.remote, options)
    await validateBranchName(repo, request.branch, options)
    args.push(`+refs/heads/${request.branch}:${destination || `refs/remotes/${request.remote}/${request.branch}`}`)
    // No '+' on the local destination: Git must refuse non-fast-forward updates.
    if (request.updateLocal === true && request.name) args.push(`refs/heads/${request.branch}:refs/heads/${request.name}`)
  }
  // Never block on a credential prompt: this runs inside a GUI request, and a
  // hung git would hold the RPC open forever. The user is told to use a
  // terminal when authentication is required.
  return writeResult(await repo.runWrite(args, { timeoutMs: 300_000, signal: options.signal }))
}

/**
 * Pull.
 * @param repo - the repository session.
 * @param request - `{ remote, branch, rebase, ffOnly }`, or `{ name, upstream,
 *   ffOnly }` to pull a selected local branch; an unchecked branch only fast-forwards.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function pull(repo, request, options = {}) {
  if (request.name) {
    await validateBranchName(repo, request.name, options)
    const ref = `refs/heads/${request.name}`
    const refs = await repo.run(['for-each-ref', '--format=%(refname)%00%(upstream)', ref], options)
    const record = refs.stdout.split('\n').map(line => line.split('\0')).find(row => row[0] === ref)
    if (!request.upstream || record?.[1]?.trim() !== request.upstream) throw new Error('上游分支已变化，请重新预览并设置上游')
    const head = await repo.run(['symbolic-ref', '--quiet', 'HEAD'], options)
    if (head.code !== 0 || head.stdout.trim() !== ref) {
      if (request.ffOnly !== true || request.rebase === true || request.merge === true) throw new Error('其他分支仅支持快进拉取；需要合并或变基时请先切换到该分支')
      const result = await fetch(repo, { name: request.name, upstream: request.upstream, updateLocal: true }, options)
      if (!result.ok && /non.fast.forward/i.test(result.stderr || '')) return { ...result, message: '此分支与上游已分叉，请先切换到该分支，再选择合并或变基拉取' }
      return result
    }
    request = { ...request, remote: undefined, branch: undefined }
  }
  const args = ['pull']
  if (request.rebase === true) args.push('--rebase')
  if (request.rebase === true && request.ffOnly === false) args.push('--ff')
  if (request.ffOnly === true) args.push('--ff-only')
  if (request.merge === true) args.push('--no-rebase', '--ff')
  if (typeof request.remote === 'string' && request.remote !== '') args.push(request.remote)
  if (typeof request.branch === 'string' && request.branch !== '') args.push(request.branch)
  return writeResult(await repo.runWrite(args, { timeoutMs: 300_000, signal: options.signal }))
}

/**
 * Push.
 *
 * Force pushing is expressed as `--force-with-lease` and there is no way to ask
 * for a bare `--force` from this API. A plain force push can silently discard a
 * colleague's commits that the user never saw; lease refuses instead. Making the
 * dangerous form unreachable is cheaper than remembering not to use it.
 *
 * @param repo - the repository session.
 * @param request - `{ remote, branch, setUpstream, forceWithLease, tags }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function push(repo, request, options = {}) {
  if (request.remote !== undefined && (typeof request.remote !== 'string' || /^-|[\0\r\n]/.test(request.remote))) throw new Error('推送远端不合法')
  if (request.sourceBranch) {
    await validateBranchName(repo, request.sourceBranch, options)
    await validateBranchName(repo, request.targetBranch || request.sourceBranch, options)
    await validateRemote(repo, request.remote, options)
    request = { ...request, branch: `refs/heads/${request.sourceBranch}:refs/heads/${request.targetBranch || request.sourceBranch}` }
  }
  if (request.setUpstream === true) {
    let remote = request.remote
    if (typeof remote !== 'string' || remote === '') {
      const remotes = await repo.remotes(options)
      if (remotes.length !== 1) {
        return { ok: false, code: null, stdout: '', stderr: '', message: remotes.length === 0
          ? '尚未配置远端，请先添加远端再发布分支'
          : '有多个远端，请选择发布到的远端' }
      }
      remote = remotes[0].name
    }
    let branch = request.branch
    if (typeof branch !== 'string' || branch === '') {
      const head = await repo.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal: options.signal })
      branch = head.code === 0 ? head.stdout.trim() : ''
      if (branch === '') return { ok: false, code: null, stdout: '', stderr: '', message: '游离 HEAD 无法发布，请先创建或切换到本地分支' }
    }
    request = { ...request, remote, branch }
  }
  // '+' forces an update and ':destination' deletes a ref; neither belongs
  // in a normal push. History rewrites must use forceWithLease + confirmation.
  if (request.branch !== undefined && request.branch !== '') await validatePushRefspec(repo, request.branch, options)
  const args = ['push']
  if (request.setUpstream === true) args.push('--set-upstream')
  if (request.forceWithLease === true) args.push('--force-with-lease')
  if (request.tags === true) args.push('--tags')
  args.push('--')
  if (typeof request.remote === 'string' && request.remote !== '') args.push(request.remote)
  if (typeof request.branch === 'string' && request.branch !== '') args.push(request.branch)
  return writeResult(await repo.runWrite(await hostingPushArgs(repo, request, args, options), { timeoutMs: 300_000, signal: options.signal }))
}

async function validatePushRefspec(repo, value, options) {
  if (typeof value !== 'string') throw new Error('推送引用不合法')
  const refs = value.split(':')
  if (refs.length > 2 || refs.some(ref => !ref || /^[+-]|[\0\r\n]/.test(ref))) throw new Error('推送引用不合法；强推请使用带保护的强制推送，删除请使用删除分支或标签操作')
  for (const ref of refs) {
    const valid = await repo.run(['check-ref-format', '--allow-onelevel', ref], options)
    if (valid.code !== 0) throw new Error('推送引用不合法')
  }
}

/**
 * Apply a cherry-pick.
 * @param repo - the repository session.
 * @param request - `{ sha, noCommit }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function cherryPick(repo, request, options = {}) {
  if (typeof request.sha !== 'string' || request.sha.trim() === '') {
    return { ok: false, code: null, message: '缺少提交', stdout: '', stderr: '' }
  }
  const sha = await resolveCommit(repo, request.sha.trim(), options)
  const detail = await repo.commit(sha, options)
  if (detail.parents.length > 1) throw new Error('合并提交不支持直接挑选，请选择普通提交')
  const args = ['cherry-pick']
  if (request.noCommit === true) args.push('--no-commit')
  // A range keeps Git's sequencer options, including no-commit, after conflict.
  args.push(request.noCommit === true ? `${sha}^!` : sha)
  return writeResult(await repo.runWrite(args, { timeoutMs: 180_000, signal: options.signal }))
}

/**
 * Apply a cherry-pick queue.
 *
 * The queue is applied with ONE `git cherry-pick` invocation, not a loop. That matters
 * for three reasons: git records the whole queue in `.git/sequencer/`, so a conflict
 * half-way can be continued or skipped one commit at a time instead of abandoning all of
 * them; `--continue` then knows what "next" means; and a loop would leave the repository
 * mid-pick between two RPC calls with no state naming the remaining work.
 *
 * The WHOLE queue is validated before HEAD moves. A bad sha in the middle would otherwise
 * leave the first few commits applied and the rest lost.
 *
 * Merge commits are refused rather than silently flattened: `git cherry-pick` needs
 * `-m <parent>` for those, and picking the wrong parent discards one side of the merge.
 *
 * @param repo - the repository session.
 * @param request - `{ shas, recordOrigin }`.
 * @param options - cancellation.
 * @returns the write outcome plus `picked`.
 */
export async function cherryPickQueue(repo, request, options = {}) {
  const requested = (Array.isArray(request?.shas) ? request.shas : [])
    .map(value => (typeof value === 'string' ? value.trim() : ''))
    .filter(value => value !== '')
  if (requested.length === 0) throw new Error('请至少选择一个提交')
  if (requested.length > 200) throw new Error('一次最多挑选 200 个提交')

  const shas = []
  for (const value of requested) {
    const sha = await resolveCommit(repo, value, options)
    // A duplicate would apply the same change twice; the UI cannot produce one, but a
    // stale list could, and applying it twice is worse than refusing.
    if (shas.includes(sha)) throw new Error(`队列中有重复的提交：${sha.slice(0, 8)}`)
    shas.push(sha)
  }
  for (const sha of shas) {
    const detail = await repo.commit(sha, options)
    if (detail.parents.length > 1) {
      throw new Error(`合并提交不能放进队列：${sha.slice(0, 8)}；请单独挑选并指定基准父提交`)
    }
  }

  const args = ['cherry-pick']
  // `-x` appends `(cherry picked from commit …)` to every message. Opt-in because it
  // changes all of them, and backport branches legitimately want it either way.
  if (request.recordOrigin === true) args.push('-x')
  args.push(...shas)
  const result = writeResult(await repo.runWrite(args, { timeoutMs: 180_000, signal: options.signal }))
  return { ...result, picked: shas }
}

/**
 * Continue an in-progress multi-step operation.
 *
 * Only the commands that can actually finish the job are reachable: a rebase is
 * continued with `rebase --continue`, a merge/cherry-pick/revert with `commit`
 * (git uses the prepared message), and `git am` with `am --continue`. Mapping
 * each kind to its own command is the whole point — `git rebase --continue` in a
 * conflicted `git am` fails with a message about a missing rebase.
 *
 * A conflicted `--continue` legitimately exits non-zero (the user has not
 * resolved everything yet), so the outcome is passed through rather than thrown:
 * the UI shows git's own words, which name the still-unmerged paths.
 *
 * @param repo - the repository session.
 * @param request - `{ kind, message }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function continueOperation(repo, request, options = {}) {
  const review = await operationReview(repo, {}, options)
  if (review.operation?.kind !== request.kind || (request.reviewHash && review.hash !== request.reviewHash)) throw new Error('Git 操作或暂存内容已变化，请重新核对后继续')
  const kind = typeof request.kind === 'string' ? request.kind : ''
  const skip = request.skip === true
  // Unmerged paths block continue, but NOT skip. Skipping IS the answer to "this commit
  // cannot be resolved here", so requiring a resolution first made `--skip` unreachable
  // in the one situation that needs it — the most common reason a rebase or a queue of
  // picks had to be abandoned entirely.
  if (review.conflicts && !skip) throw new Error('请先解决并暂存全部冲突文件')
  let args
  if (skip) {
    // `--skip` exists for rebase, am, cherry-pick and revert. A merge has no "next
    // commit" to advance to, so saying so beats running a command git would reject.
    if (kind === 'merge') return { ok: false, code: null, message: '合并没有可跳过的提交，请继续或中止', stdout: '', stderr: '' }
    if (!['rebase', 'am', 'cherry-pick', 'revert'].includes(kind)) {
      return { ok: false, code: null, message: '没有正在进行的操作可以跳过', stdout: '', stderr: '' }
    }
    if (!canSkipOperation(review.operation)) {
      return { ok: false, code: null, message: review.operation?.stopReason === 'edit'
        ? '当前提交已应用，正在等待编辑；请修改后继续或中止变基'
        : '当前变基暂停点没有可丢弃的提交，请继续或中止变基', stdout: '', stderr: '' }
    }
    args = [kind, '--skip']
  } else if (kind === 'rebase') {
    args = ['rebase', '--continue']
  } else if (kind === 'am') {
    args = ['am', '--continue']
  } else if (kind === 'cherry-pick' || kind === 'revert') {
    const operation = await repo.operation(options)
    if (operation?.kind === kind && operation.noCommit === true) {
      const unmerged = await repo.run(['ls-files', '--unmerged'], options)
      if (unmerged.code !== 0 || unmerged.stdout.trim()) return { ok: false, code: 1, message: '请先解决并暂存全部冲突文件', stdout: '', stderr: '' }
      const result = writeResult(await repo.runWrite([kind, '--quit'], options))
      return result.ok ? { ...result, message: '改动已应用到暂存区，尚未提交' } : result
    }
    args = [kind, '--continue']
  } else if (kind === 'merge') {
    // The operation already wrote the message into `.git/*_MSG`; `--no-edit`
    // accepts it, and an explicit message overrides it when the user typed one.
    args = ['commit', '--no-edit']
    if (typeof request.message === 'string' && request.message.trim() !== '') {
      args = ['commit', '-m', request.message]
    }
  } else {
    return { ok: false, code: null, message: '没有正在进行的操作可以继续', stdout: '', stderr: '' }
  }
  // The exec layer forces `GIT_EDITOR=true`, so the `--continue` forms accept the
  // prepared message instead of opening an editor (which would hang a GUI).
  return writeResult(await repo.runWrite(args, { timeoutMs: 180_000, signal: options.signal }))
}

/**
 * Abort an in-progress multi-step operation, restoring the pre-operation state.
 *
 * Destructive by nature: an aborted merge discards nothing that was committed,
 * but it does throw away conflict resolutions made so far. The RPC layer marks
 * this DESTRUCTIVE so the UI asks first.
 *
 * @param repo - the repository session.
 * @param request - `{ kind }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function abortOperation(repo, request, options = {}) {
  const kind = typeof request.kind === 'string' ? request.kind : ''
  let args
  if (kind === 'rebase') {
    args = ['rebase', '--abort']
  } else if (kind === 'am') {
    args = ['am', '--abort']
  } else if (kind === 'merge') {
    args = ['merge', '--abort']
  } else if (kind === 'cherry-pick') {
    args = ['cherry-pick', '--abort']
  } else if (kind === 'revert') {
    args = ['revert', '--abort']
  } else {
    return { ok: false, code: null, message: '没有正在进行的操作可以中止', stdout: '', stderr: '' }
  }
  return writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal }))
}

/**
 * Add or update a remote.
 * @param repo - the repository session.
 * @param request - `{ name, url, push }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function addRemote(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  const url = typeof request.url === 'string' ? request.url.trim() : ''
  if (name === '' || url === '') {
    return { ok: false, code: null, message: '需要 remote 名称与地址', stdout: '', stderr: '' }
  }
  if (name.startsWith('-') || /[\s\0]/.test(name) || url.startsWith('-') || /[\0\r\n]/.test(url)) throw new Error('远端名称或地址不合法')
  const validName = await repo.run(['check-ref-format', `refs/remotes/${name}/validation`], options)
  if (validName.code !== 0) throw new Error('远端名称不合法')
  validateRemoteAddress(url)
  // `set-url` when it exists, `add` when it does not — using `set-url` blindly
  // fails on a fresh clone and using `add` blindly fails on a rename.
  const existing = await repo.run(['remote'], { timeoutMs: 15_000, signal: options.signal })
  const names = existing.stdout.split('\n').map((line) => line.trim())
  if (request.addOnly === true && names.includes(name)) throw new Error('该远端名称已存在，请换一个名称')
  const args = names.includes(name)
    ? ['remote', 'set-url', name, url]
    : ['remote', 'add', name, url]
  return writeResult(await repo.runWrite(args, { timeoutMs: 60_000, signal: options.signal }))
}

/**
 * Remove a remote.
 * @param repo - the repository session.
 * @param request - `{ name }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function removeRemote(repo, request, options = {}) {
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (name === '') return { ok: false, code: null, message: '需要 remote 名称', stdout: '', stderr: '' }
  return writeResult(await repo.runWrite(['remote', 'remove', name], {
    timeoutMs: 60_000,
    signal: options.signal,
  }))
}

/**
 * Rename the current branch.
 * @param repo - the repository session.
 * @param request - `{ from, to, force }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function renameBranch(repo, request, options = {}) {
  const to = typeof request.to === 'string' ? request.to.trim() : ''
  if (to === '') return { ok: false, code: null, message: '需要新的分支名', stdout: '', stderr: '' }
  await validateBranchName(repo, to, options)
  if (request.from) await validateBranchName(repo, request.from, options)
  const args = ['branch', '-m']
  if (request.force === true) args.push('-M')
  if (typeof request.from === 'string' && request.from !== '') args.push(request.from)
  args.push(to)
  return writeResult(await repo.runWrite(args, { timeoutMs: 60_000, signal: options.signal }))
}

/**
 * Undo the most recent commit, keeping its changes.
 *
 * `--soft` is the only mode offered: `--hard` would discard the work the user
 * is asking to un-commit, which is never what "undo the commit" means.
 *
 * @param repo - the repository session.
 * @param request - unused.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function undoCommit(repo, request, options = {}) {
  // Refuse on the root commit: `reset --soft HEAD~` has no parent to move to,
  // and failing with git's own cryptic message is worse than saying so.
  const count = await repo.run(['rev-list', '--count', 'HEAD'], {
    timeoutMs: 20_000,
    signal: options.signal,
  })
  if (count.code === 0 && Number(count.stdout.trim()) <= 1) {
    return { ok: false, code: null, message: '这是第一个提交，无法撤销', stdout: '', stderr: '' }
  }
  return writeResult(await repo.runWrite(['reset', '--soft', 'HEAD~1'], {
    timeoutMs: 60_000,
    signal: options.signal,
  }))
}

/**
 * Move the current branch to a ref, in one of git's reset modes.
 *
 * `hard` is classified as destructive by {@link riskOf}, so it can never run
 * without an explicit confirmation token.
 *
 * @param repo - the repository session.
 * @param request - `{ ref, mode }` where mode is `soft|mixed|hard`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function resetTo(repo, request, options = {}) {
  const ref = await resolveCommit(repo, typeof request.ref === 'string' && request.ref !== '' ? request.ref : 'HEAD', options)
  const mode = ['soft', 'mixed', 'hard'].includes(request.mode) ? request.mode : 'mixed'
  return writeResult(await repo.runWrite(['reset', `--${mode}`, ref], {
    timeoutMs: 120_000,
    signal: options.signal,
  }))
}

/**
 * Merge a ref into the current branch.
 * @param repo - the repository session.
 * @param request - `{ ref, noFf, message, abort }`.
 * @param options - cancellation.
 * @returns the write outcome.
 */
export async function merge(repo, request, options = {}) {
  if (request.abort === true) {
    return writeResult(await repo.runWrite(['merge', '--abort'], {
      timeoutMs: 120_000,
      signal: options.signal,
    }))
  }
  const ref = typeof request.ref === 'string' ? request.ref.trim() : ''
  if (ref === '') return { ok: false, code: null, message: '缺少要合并的分支', stdout: '', stderr: '' }
  const args = ['merge']
  if (request.noFf === true) args.push('--no-ff')
  if (typeof request.message === 'string' && request.message.trim() !== '') {
    args.push('-m', request.message)
  }
  args.push(ref)
  return writeResult(await repo.runWrite(args, { timeoutMs: 180_000, signal: options.signal }))
}

function validateRemoteAddress(url) {
  if (url.startsWith('-') || /[\0\r\n]/.test(url)) throw new Error('Invalid repository address')
  if (/^[a-z][a-z\d+.-]*::/i.test(url)) throw new Error('请使用 HTTPS、SSH 或本地仓库地址')
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(url)) {
    const parsed = new URL(url)
    if (!['http:', 'https:', 'ssh:', 'git:', 'file:'].includes(parsed.protocol) || parsed.password || [...parsed.searchParams.keys()].some((key) => /^(token|access_token|api_key|password|secret)$/i.test(key))) throw new Error('请使用不包含密码或令牌的仓库地址')
  }
}

/**
 * Clone a repository into a directory.
 *
 * This is the one operation that cannot be a method on a repository session —
 * there is no repository yet — so it takes a bare git path and destinations
 * instead. It lives in the write module because it creates files on disk.
 *
 * @param options - `{ gitPath, url, directory, depth, branch, recursive, signal }`.
 * @returns the write outcome plus the created path.
 */
export async function clone(options) {
  const url = typeof options.url === 'string' ? options.url.trim() : ''
  const directory = typeof options.directory === 'string' ? options.directory.trim() : ''
  if (url === '' || directory === '') {
    return { ok: false, code: null, message: '需要仓库地址与目标目录', stdout: '', stderr: '' }
  }
  if (typeof options.gitPath !== 'string' || options.gitPath === '') {
    return { ok: false, code: null, message: '未找到 git，无法克隆', stdout: '', stderr: '' }
  }
  validateRemoteAddress(url)
  const args = ['clone', '--progress']
  if (Number.isInteger(options.depth) && options.depth > 0) args.push('--depth', String(options.depth))
  if (typeof options.branch === 'string' && options.branch !== '') args.push('--branch', options.branch)
  if (options.recursive === true) args.push('--recurse-submodules')
  args.push('--', url, directory)
  const result = await git({
    gitPath: options.gitPath,
    // Clone must run OUTSIDE the target, which does not exist yet.
    cwd: options.cwd ?? process.cwd(),
    args,
    timeoutMs: 900_000,
    signal: options.signal,
    maxBuffer: 8 * 1024 * 1024,
  })
  const outcome = writeResult(result)
  return { ...outcome, directory }
}

/** Every write method name this module exposes, for the RPC dispatcher. */
async function validateBranchName(repo, name, options) {
  if (typeof name !== 'string' || !name || name.startsWith('-') || name.startsWith('@{-') || /[\0\r\n]/.test(name)) throw new Error('无效的分支名')
  const result = await repo.run(['check-ref-format', '--branch', name], options)
  if (result.code !== 0) throw new Error('分支名称不合法')
}

/**
 * Reject a tag name git would refuse.
 *
 * Shares the tag branch of `check-ref-format`, without `--branch`: a tag is an
 * ordinary ref, so `v1` is valid there while `refs/tags/../x` is not.
 *
 * @param repo - the repository session.
 * @param name - the proposed tag name.
 * @param options - cancellation.
 */
async function validateTagName(repo, name, options) {
  if (typeof name !== 'string' || !name || name.startsWith('-') || /[\0\r\n]/.test(name)) throw new Error('无效的标签名')
  const result = await repo.run(['check-ref-format', `refs/tags/${name}`], options)
  if (result.code !== 0) throw new Error('标签名称不合法')
}

async function validateRemote(repo, name, options) {
  if (!(await repo.remotes(options)).some(remote => remote.name === name)) throw new Error('远端不存在，请重新选择')
}

export async function setUpstream(repo, request, options = {}) {
  await validateBranchName(repo, request.name, options)
  if (request.upstream) await resolveCommit(repo, request.upstream, options)
  return writeResult(await repo.runWrite(request.upstream
    ? ['branch', `--set-upstream-to=${request.upstream}`, request.name]
    : ['branch', '--unset-upstream', request.name], options))
}

export async function revert(repo, request, options = {}) {
  const sha = await resolveCommit(repo, request.sha, options)
  const detail = await repo.commit(sha, options)
  const args = ['revert', '--no-edit']
  if (detail.parents.length > 1) {
    if (!Number.isInteger(request.mainline) || request.mainline < 1 || request.mainline > detail.parents.length) throw new Error('请选择合并提交的基准父提交')
    args.push('-m', String(request.mainline))
  }
  if (request.noCommit) args.push('--no-commit')
  args.push(request.noCommit === true ? `${sha}^!` : sha)
  const result = writeResult(await repo.runWrite(args, { ...options, timeoutMs: 180_000 }))
  if (result.ok && !request.noCommit && request.message?.trim()) {
    const amended = await commit(repo, { amend: true, message: request.message }, options)
    return amended.ok ? amended : { ...amended, message: `反向提交已生成，但修改提交说明失败：${amended.message}` }
  }
  return result
}

export async function rebase(repo, request, options = {}) {
  const sha = await resolveCommit(repo, request.ref, options)
  return writeResult(await repo.runWrite(['rebase', sha], { ...options, timeoutMs: 180_000 }))
}

export async function restoreRevision(repo, request, options = {}) {
  if (!isSafePath(request.path)) throw new Error('文件路径不安全')
  const sha = await resolveCommit(repo, request.ref, options)
  return writeResult(await repo.runWrite(['--literal-pathspecs', 'restore', `--source=${sha}`, '--worktree', '--', request.path], options))
}

/** A reviewed write with optional content protection and commit backup. */
/** Add a worktree without forcing an occupied branch or overwriting files. */
export async function addWorktree(repo, request, options = {}) {
  const preview = await worktreeCreatePreview(repo, request, options)
  if (!preview.valid) throw new Error(Object.values(preview.errors).join('；'))
  const destination = preview.directory, sha = preview.head
  const args = ['worktree', 'add']
  if (request.name) {
    args.push('--no-track', '-b', request.name)
  }
  args.push('--', destination, request.name ? sha : request.ref.replace(/^refs\/heads\//, ''))
  const result = writeResult(await repo.runWrite(args, { timeoutMs: 120_000, signal: options.signal }))
  if (result.ok && request.name && request.track && request.ref.startsWith('refs/remotes/')) {
    try {
      const tracking = await setUpstream(repo, { name: request.name, upstream: request.ref }, options)
      if (!tracking.ok) return { ...result, message: '工作树已创建，但设置上游失败：' + tracking.message }
    } catch (error) { return { ...result, message: '工作树已创建，但设置上游失败：' + error.message } }
  }
  return result
}

/** No force mode: Git rechecks cleanliness immediately before removing files. */
export async function removeWorktree(repo, request, options = {}) {
  const { target, tree, main } = await openWorktree(repo, request.directory, options)
  if (main) throw new Error('不能删除主工作树')
  if (normalizedPath(tree.path) === normalizedPath(repo.root)) throw new Error('不能删除当前工作树，请先打开其他工作树')
  if (tree.locked) throw new Error('工作树已锁定，请先解锁')
  if (tree.head !== request.expectedHead || tree.branch !== request.expectedBranch) throw new Error('工作树已变化，请刷新后重新确认')
  const status = await target.status({ ...options, force: true, details: false })
  if (status.operation) throw new Error('工作树中有未完成的 Git 操作，请先处理')
  if (status.files.length) throw new Error('工作树存在本地改动或未跟踪文件，请先提交、储藏或处理')
  const ignored = await target.runOrThrow(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z'], options)
  if (ignored) throw new Error('工作树包含被忽略的文件，请先移走这些文件再删除')
  return writeResult(await repo.runWrite(['worktree', 'remove', '--', tree.path], { ...options, timeoutMs: 120_000 }))
}

/** Recheck the reviewed operation under the shared repository write lock. */
export async function manageWorktree(repo, request, options = {}) {
  const preview = await worktreeManagementPreview(repo, request, options)
  if (!request.token || request.token !== preview.token) throw new Error('工作树状态或操作参数已变化，请重新预览并确认')
  let args
  if (preview.action === 'prune') {
    if (preview.empty) throw new Error('没有需要清理的失效记录')
    args = ['worktree', 'prune', '--verbose', '--expire=now']
  } else if (preview.action === 'lock') args = ['worktree', 'lock', '--reason', preview.reason, '--', preview.tree.path]
  else if (preview.action === 'unlock') args = ['worktree', 'unlock', '--', preview.tree.path]
  else if (preview.action === 'move' || preview.action === 'repair') args = ['worktree', preview.action, '--',
    ...(preview.action === 'move' ? [preview.tree.path] : []), preview.destination]
  const result = writeResult(await repo.runWrite(args, { ...options, timeoutMs: 120_000 }))
  return result.ok ? { ...result, worktreeChange: { action: preview.action, from: preview.tree?.path, to: preview.destination } } : result
}

export async function workbenchAction(repo, request, options = {}) {
  const handlers = { checkout, createBranch, createTag, addWorktree, merge, renameBranch, deleteBranch, push, pull, setUpstream, fetch,
    cherryPick, undoCommit, resetTo, revert, rebase, commit, restoreRevision }
  const handler = handlers[request.action]
  if (!handler) throw new Error('不支持的分支操作')
  if (!request.guard) throw new Error('请先加载操作预览并确认')
  await checkWorkbenchIdentity(repo, request.guard, options)
  const before = await workbenchState(repo, options)
  if (request.guard && (before.head !== request.guard.head || before.branch !== request.guard.branch || before.state !== request.guard.state)) throw new Error('仓库已变化，请重新预览')
  if (before.operation && !['push', 'setUpstream', 'fetch'].includes(request.action)) throw new Error('请先继续或中止正在进行的操作')
  if (!before.branch && ['resetTo', 'undoCommit', 'merge', 'rebase', 'revert', 'commit'].includes(request.action)) throw new Error('请先创建或切换到本地分支')
  const recovery = { root: repo.root, kind: request.action, mode: request.parameters?.mode || null,
    head: before.head, branch: before.branch, backup: null, stash: null }
  try {
    const otherBranchPull = request.action === 'pull' && before.branch !== `refs/heads/${request.parameters?.name}`
    if (otherBranchPull && (request.stashFirst || request.backup)) throw new Error('更新其他分支无需储藏或备份当前分支，请重新预览')
    const cleanRequired = ['merge', 'rebase', 'cherryPick', 'revert'].includes(request.action) || (request.action === 'pull' && !otherBranchPull)
    if (cleanRequired && before.dirty && !request.stashFirst) throw new Error('请先提交或储藏本地改动')
    const args = { ...(request.parameters || {}) }
    if (['undoCommit', 'commit'].includes(request.action) && args.expectedHead && args.expectedHead !== before.head) throw new Error('只能操作当前分支最新提交，请重新选择')
    const currentName = before.branch?.replace(/^refs\/heads\//, '')
    if (request.action === 'pull') {
      if (!args.name) throw new Error('请选择要拉取的本地分支')
      // Use the selected branch's configured upstream, never an arbitrary remote/ref.
      delete args.remote; delete args.branch
    }
    if (['deleteBranch', 'renameBranch', 'checkout'].includes(request.action) && !args.remote) {
      const name = args.from || args.name || args.ref?.replace(/^refs\/heads\//, '')
      const trees = await repo.worktrees(options)
      const normalize = value => {
        const normalized = value.replace(/\\/g, '/').replace(/\/$/, '')
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized
      }
      if (trees.some(tree => tree.branch === `refs/heads/${name}` && normalize(tree.path) !== normalize(repo.root))) throw new Error('分支已被其他工作树占用')
      if (request.action === 'deleteBranch' && name === currentName) throw new Error('不能删除当前分支')
    }
    if (request.backup && before.head) {
      const name = `backup/${request.action}-${Date.now()}`
      const result = await createBranch(repo, { name, startPoint: before.head }, options)
      if (!result.ok) return result
      recovery.backup = `refs/heads/${name}`
    }
    if (request.stashFirst && before.dirty) {
      const result = await stashPush(repo, { message: `Before ${request.action}`, includeUntracked: true }, options)
      if (!result.ok) return { ...result, recovery }
      const stash = await repo.run(['rev-parse', '--verify', 'refs/stash'], options)
      recovery.stash = stash.code === 0 ? stash.stdout.trim() : null
    }
    // Re-assert the identity the caller confirmed. When nothing was done to the
    // tree in between, only head and branch can have moved — a full
    // `workbenchState` here cost 8 git processes (~890 ms) to answer two
    // questions. After a planned stash the tree HAS changed, so the full
    // fingerprint is required there.
    const protectedChanges = request.stashFirst && before.dirty
    if (protectedChanges) {
      const now = await workbenchState(repo, options)
      if (now.head !== before.head || now.branch !== before.branch) throw new Error('保护改动期间分支已变化，请重新预览；已创建的备份和储藏会保留')
      if (now.dirty) throw new Error('储藏后仍有本地改动，请重新预览；已有储藏会保留')
      await checkWorkbenchIdentity(repo, { ...request.guard, head: before.head, branch: before.branch, state: now.state }, options)
    } else {
      const [currentHead, currentBranch] = await Promise.all([
        repo.run(['rev-parse', '--verify', 'HEAD'], options),
        repo.run(['symbolic-ref', '--quiet', 'HEAD'], options),
      ])
      const head = currentHead.code === 0 ? currentHead.stdout.trim() : null
      const branch = currentBranch.code === 0 ? currentBranch.stdout.trim() : null
      if (head !== before.head || branch !== before.branch) throw new Error('保护改动期间分支已变化，请重新预览；已创建的备份和储藏会保留')
    }
    const result = await handler(repo, args, options)
    if (result.ok && request.action === 'createBranch' && request.upstream) {
      const tracking = await setUpstream(repo, { name: args.name, upstream: request.upstream }, options)
      if (!tracking.ok) return { ...tracking, message: `分支已创建，但设置上游失败：${tracking.message}`, recovery }
    }
    const after = await repo.run(['rev-parse', '--verify', 'HEAD'], options)
    recovery.after = after.code === 0 ? after.stdout.trim() : null
    return { ...result, recovery }
  } catch (error) { error.recovery = recovery; throw error }
}

export const WRITE_METHODS = [
  'addWorktree', 'removeWorktree', 'manageWorktree',
  'resolveConflict', 'setIdentity', 'launchConflictTool',
  'lfsInitialize', 'lfsTrack', 'lfsTransfer', 'lfsMigrate', 'lfsRestore',
  'rewriteCommits',
  'workbenchAction',
  'setUpstream',
  'revert',
  'rebase',
  'restoreRevision',
  'stage',
  'unstage',
  'discardPath',
  'discardPaths',
  'discardAll',
  'clean',
  'commit',
  'commitPaths',
  'createBranch',
  'checkout',
  'deleteBranch',
  'renameBranch',
  'createTag',
  'deleteTag',
  'renameTag',
  'pushTag',
  'moveTag',
  'stashPush',
  'stashChangelist',
  'ignorePath',
  'ignoreLocalPath',
  'removeLocalIgnoreRules',
  'stashApply',
  'stashDrop',
  'fetch',
  'pull',
  'push',
  'cherryPick',
  'merge',
  'continueOperation',
  'abortOperation',
  'resetTo',
  'undoCommit',
  'addRemote',
  'createHostingRepository',
  'removeRemote',
  'applyPlan',
  'restoreUndoPoint',
  'deleteUndoPoint',
  'cherryPickQueue',
  'stageHunks',
  'unstageHunks',
  'discardHunks',
]

/**
 * Reject a path that could escape the repository or be read as a git option.
 *
 * Leading dashes remain rejected by default. Discard operations explicitly
 * allow them because all their commands use literal pathspecs after `--`.
 * Parent segments and absolute paths are always rejected.
 *
 * @param path - a candidate path.
 * @returns true when the path is safe to pass to git.
 */
export function isSafePath(path, options = {}) {
  if (typeof path !== 'string' || path === '') return false
  if (path.startsWith('-') && options.allowLeadingDash !== true) return false
  if (/[\0\r\n]/.test(path) || isAbsolute(path) || /^[A-Za-z]:/.test(path) || /^[\\/]/.test(path)) return false
  const segments = path.split(/[\\/]/)
  return !segments.includes('..')
}
