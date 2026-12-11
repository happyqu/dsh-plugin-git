/** Regression checks for write scope and push confirmation, using local Git only. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, resolveGitPath } from '../lib/git/exec.js'
import { RepoRegistry } from '../lib/git/repo.js'
import { createRpc } from '../lib/rpc.js'
import { DEFAULT_CONFIG } from '../lib/config.js'
import { changelists } from '../lib/git/changelists.js'

for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete process.env[key]
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_COUNT = '0'
const base = await mkdtemp(join(tmpdir(), 'dsh-write-safety-')), root = join(base, 'local'), remote = join(base, 'remote.git')
const gitPath = await resolveGitPath()
assert(gitPath)
await mkdir(root)
const run = async (args, cwd = root) => {
  const result = await git({ gitPath, cwd, args, timeoutMs: 60000 })
  assert.equal(result.code, 0, result.stderr || result.stdout)
  return result.stdout.trim()
}
await run(['init', '-b', 'main'])
for (const [key, value] of Object.entries({ 'user.name': 'Write safety check', 'user.email': 'check@example.invalid',
  'core.autocrlf': 'false', 'commit.gpgsign': 'false', 'core.hooksPath': join(base, 'no-hooks') })) await run(['config', key, value])
for (const name of ['a[1].txt', 'a1.txt', 'outside.txt']) await writeFile(join(root, name), 'before\n')
await run(['add', '-A']); await run(['commit', '-m', 'initial'])
const registry = new RepoRegistry({ gitPath }), { session: repo } = await registry.open(root)
const rpc = createRpc({ registry, config: { get: () => ({ ...DEFAULT_CONFIG }), load: async () => ({ ...DEFAULT_CONFIG }) }, logger: { warn() {} } })
for (const name of ['a[1].txt', 'a1.txt', 'outside.txt']) await writeFile(join(root, name), 'after\n')
await run(['add', '--', 'outside.txt'])
// A wildcard-expanded commit must not silently include a blocked sibling.
let lists = await changelists(repo, {})
lists = await changelists(repo, { action: 'create', name: 'Blocked', paths: ['a1.txt'], version: lists.version })
await changelists(repo, { action: 'commitBlock', id: lists.lists.find(list => list.name === 'Blocked').id, blocked: true, version: lists.version })
const committed = await rpc.call('write.commit', { root, message: 'literal file only', paths: ['a[1].txt'] })
assert.equal(committed.ok, true, committed.error?.message)
assert.equal(await run(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']), 'a[1].txt')
assert.equal(await run(['show', 'HEAD:a1.txt']), 'before')
assert.equal(await run(['show', ':outside.txt']), 'after')
assert.equal(await run(['show', 'HEAD:outside.txt']), 'before')
assert.equal((await rpc.call('write.commit', { root, message: 'blocked', paths: ['a1.txt'] })).ok, false)
console.log('PASS literal selected commits preserve wildcard siblings, blocked files and outside staging')

await run(['init', '--bare', remote], base)
await run(['remote', 'add', 'origin', remote])
assert.equal((await rpc.call('write.push', { root, remote: 'origin', branch: 'main', setUpstream: true })).ok, true)
const published = await run(['rev-parse', 'HEAD'])
await run(['reset', '--hard', 'HEAD~1'])
await writeFile(join(root, 'replacement.txt'), 'replacement\n')
await run(['add', '--', 'replacement.txt']); await run(['commit', '-m', 'divergent replacement'])
const remoteHead = () => run(['--git-dir=' + remote, 'rev-parse', 'refs/heads/main'], base)
for (const branch of ['+main:main', ':main', ':', 'main:', 'main:main:other', 'main:--force', '--force', 'refs/heads/*:refs/heads/*', null]) {
  const result = await rpc.call('write.push', { root, remote: 'origin', branch })
  assert.equal(result.ok, false, 'Unsafe push accepted: ' + branch)
  assert.equal(await remoteHead(), published)
}
assert.equal((await rpc.call('write.push', { root, remote: '--mirror', branch: 'main' })).ok, false)
assert.equal((await rpc.call('write.push', { root, remote: 'origin', branch: 'main:main' })).ok, false, 'Ordinary push must reject divergent history')
assert.equal(await remoteHead(), published)
const request = { root, remote: 'origin', branch: 'main:main', forceWithLease: true }
assert.equal((await rpc.call('write.push', request)).error?.code, 'git/needs-confirmation')
assert.equal(await remoteHead(), published)
assert.equal((await rpc.call('write.push', { ...request, confirm: true })).ok, true)
assert.equal(await remoteHead(), await run(['rev-parse', 'HEAD']))
// Advance the remote without updating the local tracking ref: even confirmed
// force-with-lease must now refuse to overwrite the unseen remote commit.
await run(['--git-dir=' + remote, 'update-ref', 'refs/heads/main', published], base)
assert.equal((await rpc.call('write.push', { ...request, confirm: true })).ok, false)
assert.equal(await remoteHead(), published)
// A bare `--force` must stay UNREACHABLE, not merely discouraged: guessing the
// flag name must not work. `force` is not a key the push handler reads, so this
// request is an ORDINARY push of divergent history — refused by git itself —
// and the remote is untouched. This is the assertion that keeps the lease the
// only force form, and it is what a future "just add force too" change breaks.
const bareForce = await rpc.call('write.push', { ...request, force: true, confirm: true })
assert.equal(bareForce.ok, false, 'A bare --force must not be honoured')
assert.equal(await remoteHead(), published)
const replacement = await run(['rev-parse', 'HEAD'])
assert.equal((await rpc.call('write.push', { root, remote: 'origin', sourceBranch: 'main', targetBranch: 'review/target' })).ok, true)
assert.equal(await run(['--git-dir=' + remote, 'rev-parse', 'refs/heads/review/target'], base), replacement)
await run(['tag', 'review-v1'])
assert.equal((await rpc.call('write.push', { root, remote: 'origin', branch: 'refs/tags/review-v1' })).ok, true)
assert.equal(await run(['--git-dir=' + remote, 'rev-parse', 'refs/tags/review-v1'], base), replacement)
console.log('PASS push rejects force/deletion/option refspecs and retains confirmation and lease protection')

// Embedded repositories are VCS roots, never ordinary discard targets. Exercise
// both .git directories and .git files (linked worktrees), and a mixed selection.
const nested = join(root, 'embedded'), linked = join(root, 'linked')
await mkdir(nested)
await run(['init', '-b', 'main'], nested)
await writeFile(join(nested, 'keep.txt'), 'nested work\n')
await run(['worktree', 'add', '-b', 'linked', linked])
await writeFile(join(linked, 'keep.txt'), 'linked work\n')
await mkdir(join(root, 'ordinary'))
await writeFile(join(root, 'ordinary', 'discard.txt'), 'ordinary work\n')
const trackedBefore = await readFile(join(root, 'outside.txt'), 'utf8')
await writeFile(join(root, 'outside.txt'), 'discard tracked work\n')
for (const details of [false, true]) {
  const status = await repo.status({ force: true, details })
  for (const name of ['embedded', 'linked']) {
    const file = status.files.find(file => file.path === name + '/')
    assert.equal(file?.nestedRepository?.root, join(root, name))
  }
  assert.equal(status.files.find(file => file.path === 'ordinary/discard.txt')?.nestedRepository, undefined)
}
const discarded = await rpc.call('write.discardPaths', { root, confirm: true,
  paths: ['embedded/', 'linked/', 'ordinary/discard.txt', 'outside.txt'],
  untrackedPaths: ['embedded/', 'linked/', 'ordinary/discard.txt'] })
assert.equal(discarded.ok, false)
assert.equal(discarded.error.code, 'git/nested-repository')
assert.equal(discarded.error.details.nestedRepositories.length, 2)
assert.match(discarded.error.message, /已丢弃 2 个文件/)
assert.match(discarded.error.message, /独立 Git 仓库，已保留/)
await assert.rejects(access(join(root, 'ordinary', 'discard.txt')), { code: 'ENOENT' })
assert.equal(await readFile(join(root, 'outside.txt'), 'utf8'), trackedBefore)
assert.equal(await readFile(join(nested, 'keep.txt'), 'utf8'), 'nested work\n')
assert.equal(await readFile(join(linked, 'keep.txt'), 'utf8'), 'linked work\n')
await access(join(nested, '.git'))
await access(join(linked, '.git'))
assert.equal((await rpc.call('write.ignoreLocalPath', { root, path: 'embedded/' })).ok, true)
assert.match(await readFile(join(root, '.git', 'info', 'exclude'), 'utf8'), /\/embedded\//)
assert.equal((await repo.status({ force: true })).files.some(file => file.path === 'embedded/'), false)
await assert.rejects(access(join(root, '.gitignore')), { code: 'ENOENT' })
assert.equal((await rpc.call('write.ignorePath', { root, path: 'linked/' })).ok, true)
assert.match(await readFile(join(root, '.gitignore'), 'utf8'), /\/linked\//)
assert.equal((await repo.status({ force: true })).files.some(file => file.path === 'linked/'), false)
assert.equal(await readFile(join(nested, 'keep.txt'), 'utf8'), 'nested work\n')
assert.equal(await readFile(join(linked, 'keep.txt'), 'utf8'), 'linked work\n')
console.log('PASS nested repositories and linked worktrees survive mixed discards; local and shared ignore preserve content')

/**
 * The commit a tag really points at.
 *
 * A lightweight tag's `objectname` IS the commit; an annotated one is a tag
 * object whose `*objectname` is the peeled commit. Formatting both into one row
 * avoids a second git call, and the fields are TAB-separated because the second
 * is empty for lightweight tags.
 *
 * @param name - the tag name.
 * @param cwd - the directory to run in.
 * @returns the commit sha.
 */
const tagCommit = async (name, cwd = root) => {
  const [object, peeled] = (await run(['for-each-ref', '--format=%(objectname)%09%(*objectname)', `refs/tags/${name}`], cwd)).split('\t')
  return (peeled || object).trim()
}

/**
 * Did a write RPC FAIL?
 *
 * The RPC layer turns a handler's `{ ok: false, message }` into an `error`
 * rather than into a value, so a refused write has NO `value` at all. Testing
 * `value.ok === false` therefore reads as "undefined !== false" and silently
 * passes for every refusal — the exact kind of assertion that looks like a
 * check and proves nothing.
 *
 * @param result - the `rpc.call` result.
 * @returns true when the write did not happen.
 */
const writeFailed = result => result.error !== undefined || result.value?.ok !== true

// ---------------------------------------------------------------------------
// Tags are refs a user manages, not just labels to look at.
//
// The panel used to render tags as dead rows. These checks pin the writes that
// make them useful — and, more importantly, the ARGUMENT ORDER they depend on:
// `git tag` stops parsing flags after the NAME positional, so `-m <msg> <name>
// <commit>` created the tag on the WORKING HEAD while reporting success. The
// tag therefore pointed somewhere the user never chose, and only a check that
// reads git's own storage can see it.
// ---------------------------------------------------------------------------
{
  const tip = await run(['rev-parse', 'HEAD'])
  // A tag on an OLDER commit than HEAD is the case the bug hid: a tag created
  // "at HEAD by accident" and one created on purpose are indistinguishable
  // when HEAD is the target.
  await run(['reset', '--hard', 'HEAD~1'])
  const baseCommit = await run(['rev-parse', 'HEAD'])
  await run(['reset', '--hard', tip])
  assert.notEqual(baseCommit, tip)

  const createLight = await rpc.call('write.createTag', { root, name: 'check-light', ref: baseCommit, message: '' })
  assert.equal(createLight.value?.ok, true, createLight.error?.message || createLight.value?.message)
  assert.equal(await tagCommit('check-light'), baseCommit, 'a lightweight tag must land on the requested commit, not on HEAD')

  const createAnnotated = await rpc.call('write.createTag', { root, name: 'check-ann', ref: baseCommit, message: 'notes' })
  assert.equal(createAnnotated.value?.ok, true, createAnnotated.error?.message || createAnnotated.value?.message)
  assert.equal(await tagCommit('check-ann'), baseCommit, 'an annotated tag must land on the requested commit, not on HEAD')

  // Moving a tag replaces its target while keeping the name.
  const moved = await rpc.call('write.moveTag', { root, name: 'check-light', ref: tip })
  assert.equal(moved.value?.ok, true, moved.error?.message || moved.value?.message)
  assert.equal(await tagCommit('check-light'), tip)

  // Renaming carries the commit across and removes the old name.
  const renamed = await rpc.call('write.renameTag', { root, from: 'check-ann', to: 'release/check' })
  assert.equal(renamed.value?.ok, true, renamed.error?.message || renamed.value?.message)
  assert.equal(await tagCommit('release/check'), baseCommit, 'a renamed tag must keep pointing at the old commit')
  // `run` asserts on exit 0, so the "old name is gone" probe goes through git directly.
  const oldName = await git({ gitPath, cwd: root, args: ['rev-parse', '--verify', 'refs/tags/check-ann'], timeoutMs: 30_000 })
  assert.notEqual(oldName.code, 0, 'the old tag name must no longer exist after a rename')
  // A rename of a MISSING tag is refused instead of creating a stray one.
  const stray = await rpc.call('write.renameTag', { root, from: 'not-there', to: 'stray' })
  assert.equal(writeFailed(stray), true, 'renaming a missing tag must fail')
  assert.equal((await git({ gitPath, cwd: root, args: ['rev-parse', '--verify', 'refs/tags/stray'], timeoutMs: 30_000 })).code !== 0, true, 'no tag may be created for a missing source')

  // Renaming onto an existing name is refused unless the caller asks to force it.
  const clash = await rpc.call('write.renameTag', { root, from: 'release/check', to: 'check-light' })
  assert.equal(writeFailed(clash), true, 'rename onto an existing tag must not silently replace it')
  assert.equal(await tagCommit('check-light'), tip)
  const forced = await rpc.call('write.renameTag', { root, from: 'release/check', to: 'check-light', force: true })
  assert.equal(forced.value?.ok, true, forced.error?.message || forced.value?.message)
  assert.equal(await tagCommit('check-light'), baseCommit)

  // Tag names are validated the way git validates refs.
  for (const bad of ['bad..name', 'a/b~c', '-leading', 'has space']) {
    const refused = await rpc.call('write.renameTag', { root, from: 'check-light', to: bad })
    assert.equal(writeFailed(refused), true, 'invalid tag name was accepted: ' + JSON.stringify(bad))
    assert.equal(await tagCommit('check-light'), baseCommit, 'a refused rename must leave the tag alone')
  }

  // Pushing one tag is its own method, so the branch refspec guard is untouched.
  const pushed = await rpc.call('write.pushTag', { root, name: 'check-light', remote: 'origin' })
  assert.equal(pushed.value?.ok, true, pushed.error?.message || pushed.value?.message)
  assert.equal(await tagCommit('check-light', remote), baseCommit, 'the pushed tag must reach the remote')
  const missing = await rpc.call('write.pushTag', { root, name: 'no-such-tag', remote: 'origin' })
  assert.equal(writeFailed(missing), true, 'pushing a missing tag must fail')

  console.log('PASS tags can be created on a chosen commit, moved, renamed, pushed and refused by name validation')
}


//
// The RPC layer demands a confirmation token for anything that is not `safe`, and
// the class it reports is what the UI's dialog is built from. Two classifications
// were wrong in ways a user would feel:
//
// - `rebase` sat in DESTRUCTIVE, so its confirmation read "discards your uncommitted
//   changes" — describing something a rebase refuses to do.
// - `cherryPick` was SAFE, so picking a commit onto the current branch produced a
//   commit with no confirmation at all.
//
// Both are rewrites, and a rewrite must be reachable only after a human saw it.
// ---------------------------------------------------------------------------
{
  for (const method of ['rebase', 'applyPlan', 'cherryPick', 'rewriteCommits']) {
    const refused = await rpc.call('write.' + method, { root, confirm: false })
    assert.equal(refused.ok, false, `${method} must not run without a token`)
    assert.equal(refused.error.code, 'git/needs-confirmation', `${method} must be classified as a rewrite`)
  }
  // A plain stage stays safe: demanding confirmation for it would train the user to
  // click through the dialogs that matter.
  const plainStage = await rpc.call('write.stage', { root, paths: [] })
  assert.notEqual(plainStage.error?.code, 'git/needs-confirmation')
  const skip = await rpc.call('write.continueOperation', { root, kind: 'cherry-pick', skip: true })
  assert.equal(skip.error?.code, 'git/needs-confirmation', 'skipping discards current resolutions and requires confirmation')
  // Deleting an undo point only removes a marker; the commits survive in the reflog,
  // so it needs no token either.
  const undoDelete = await rpc.call('write.deleteUndoPoint', { root, ref: 'refs/dsh-rewrite/0-x' })
  assert.notEqual(undoDelete.error?.code, 'git/needs-confirmation')
  console.log('PASS rebase, cherry-pick and the planner demand confirmation while staging and undo deletion do not')
}
console.log('Write safety checks passed; fixture: ' + base)
