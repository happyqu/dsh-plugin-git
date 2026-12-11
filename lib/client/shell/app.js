import { Spinner } from '../ui/spinner.js'
import { navigate, requestNavigation } from '../core/navigation.js'
import { explainFailure } from '../core/errors.js'
import { externalEditorItem } from '../core/external.js'
import { Fragment, React, h } from '../core/runtime.js'
import { callRpc, mergeRpcFailures, withWorkspace } from '../core/rpc.js'
import { useChangelists } from '../features/changes/model.js'
import { getWindowState, publishPluginConfig, setWindowState } from '../core/state.js'
import { readWorkbenchStorage, writeWorkbenchStorage, readPreviewMode, writePreviewMode, withReviewPrefs, getReviewPrefs, subscribeReviewPrefs } from '../core/preferences.js'
import { hasCachedRepositoryStatus, readRepositorySnapshot, stableRepositoryStatus, useRepositoryUpdates } from '../core/repository.js'
import { watchOperation } from '../core/operations.js'
import { baseName, dirName, isImagePath, isStaged, isUnstaged } from '../core/files.js'
import { readAnnotatedPreview } from '../preview/code.js'
import { branchPushTarget, currentForcePushTarget, workbenchUpstream } from '../features/branches/model.js'
import { workbenchBranchItems, workbenchCommitItems } from '../features/branches/actions.js'
import { setDiscardTarget } from '../features/changes/actions.js'
import { IconBranchSync, IconClose, IconGit, IconMore, IconRefresh, svg } from '../ui/icons.js'
import { ComboBox, FileContextMenu } from '../ui/controls.js'
import { ActivityBar, StatusBar, moduleById } from './navigation.js'
import { SettingsNav, SettingsTab } from '../features/settings/view.js'
import { StashDetails, StashesSidebar } from '../features/stashes/view.js'
import { useWorktrees } from '../features/worktrees/model.js'
import { CreateWorktreeDialog, WorktreeDetails, WorktreesSidebar } from '../features/worktrees/view.js'
import { WorktreeManagementDialog } from '../features/worktrees/management.js'
import { WorktreeComparison } from '../features/worktrees/compare.js'
import { moveWorktreePreferences, touchWorktree } from '../features/worktrees/preferences.js'
import { moveWorktreeDraft } from '../features/worktrees/drafts.js'
import { worktreeWorkspace } from '../features/worktrees/workspace.js'
import { CompareSidebar, CompareTab } from '../features/compare/view.js'
import { OutputList, OutputSidebar } from '../features/output/view.js'
import { WorkbenchBranchSidebar, WorkbenchGraph } from '../features/branches/view.js'
import { HistorySidebar } from '../features/history/list.js'
import { historyRangeWindow } from '../core/history-range.js'
import { HistoryCommitDetails } from '../features/history/details.js'
import { RebaseDialog } from '../features/history/rebase.js'
import { UndoDialog } from '../features/history/undo.js'
import { PickQueueDialog } from '../features/history/pick.js'
import { unexpectedDrops } from '../features/history/rebase-model.js'
import { ChangelistModeToolbar, ChangelistPane, LeftPane } from '../features/changes/view.js'
import { openNestedRepository } from '../features/changes/nested-repositories.js'
import { CenterPane } from './content.js'
import { PaneResizeHandle } from '../ui/resize.js'
import { CommitComposer, CommitFormContainer } from '../features/changes/commit.js'
import { ChipNotice, OperationProgress, Toast } from '../ui/notifications.js'
import { isCommitMessageBusy, useCommitMessageBusy } from '../core/ai-commit.js'
import { ConfirmBar, PromptDialog, RemoteConfigDialog } from '../ui/dialogs.js'
import { RewriteDialog, WorkbenchDialog } from '../features/branches/dialogs.js'

function GitApp(props) {
  var connection = props.connection
  var t = props.t
  var alive = React.useRef(true)
  React.useEffect(function () {
    alive.current = true
    return function () { alive.current = false }
  }, [])

  var tabState = React.useState(props.focusTab === undefined ? 'changes' : props.focusTab)
  var tab = tabState[0]
  var setTab = React.useCallback(function (next) { navigate(function () { tabState[1](next) }) }, [])
  var auxiliaryRevision = React.useState(0)
  var historyPathState = React.useState(props.focusPath || '')
  var historyPath = historyPathState[0]
  var setHistoryPath = historyPathState[1]
  var contextState = React.useState(null)
  var contextMenu = contextState[0]
  var setContextMenu = contextState[1]

  // The settings module's sub-navigation, lifted here so the sidebar (which
  // renders the nav) and the editor (which renders the section) share it.
  var settingsSectionState = React.useState('general')
  var settingsSection = settingsSectionState[0]
  var setSettingsSection = settingsSectionState[1]

  // The output module's command log is fetched once by GitApp rather than by
  // the view, because the sidebar shows the count and the editor shows the
  // rows — two components that would otherwise fetch the same list twice.
  var outputEntriesState = React.useState(null)
  var outputEntries = outputEntriesState[0]
  var setOutputEntries = outputEntriesState[1]
  var outputFilterState = React.useState('all')
  var outputFilter = outputFilterState[0]
  var setOutputFilter = outputFilterState[1]

  // The window can hand the panel a tab to focus (e.g. "show me the full
  // history") and a ref to preload into Compare.
  React.useEffect(
    function () {
      if (props.focusTab !== undefined && props.focusTab !== '') setTab(props.focusTab)
    },
    [props.focusTab],
  )
  React.useEffect(function () {
    if (props.focusPath) setHistoryPath(props.focusPath)
  }, [props.focusPath])

  var repoState = React.useState(null)
  var repo = repoState[0]
  var setRepo = repoState[1]
  var workbenchContextRef = React.useRef(null)
  workbenchContextRef.current = String(props.sessionId || '') + ':' + (repo?.root || '')
  var discoveryState = React.useState(true)
  var discovering = discoveryState[0]
  var setDiscovering = discoveryState[1]

  var reposState = React.useState([])
  var knownRepos = reposState[0]
  var setKnownRepos = reposState[1]

  var initState = React.useState(false)
  var canInitialize = initState[0]
  var setCanInitialize = initState[1]
  var directoryState = React.useState(null)
  var directory = directoryState[0]
  var setDirectory = directoryState[1]

  var gitPathState = React.useState(null)
  var gitPath = gitPathState[0]
  var setGitPath = gitPathState[1]

  // Whether git itself is missing, as opposed to "a repository read failed".
  // Conflating the two made a failed `git status` render the "git not found"
  // banner and hide the real message behind it.
  var gitMissingState = React.useState(false)
  var gitMissing = gitMissingState[0]
  var setGitMissing = gitMissingState[1]

  var statusState = React.useState(null)
  var status = statusState[0]
  var setStatus = statusState[1]

  var refsState = React.useState(null)
  var refs = refsState[0]
  var setRefs = refsState[1]

  var stashesState = React.useState(null)
  var stashes = stashesState[0]
  var setStashes = stashesState[1]
  var stashErrorState = React.useState(null)
  var stashError = stashErrorState[0]
  var setStashError = stashErrorState[1]
  var selectedStashState = React.useState(null)
  var selectedStashId = selectedStashState[0]
  var setSelectedStashId = selectedStashState[1]
  var stashRepoRef = React.useRef(null)
  var stashActionState = React.useState(null)
  var stashAction = stashActionState[0]
  var setStashAction = stashActionState[1]

  var worktreesState = React.useState([])
  var worktrees = worktreesState[0]
  var setWorktrees = worktreesState[1]

  // Configured remotes, which exist independently of fetched branches.
  var remotesState = React.useState([])
  var remoteList = remotesState[0]
  var setRemotes = remotesState[1]

  var trackingState = React.useState(null)
  var tracking = trackingState[0]
  var setTracking = trackingState[1]

  var metaState = React.useState(null)
  var repoMeta = metaState[0]
  var setRepoMeta = metaState[1]

  // Ref a "Compare with …" action asked the Compare tab to preload.
  var compareWithState = React.useState(props.compareWith || 'HEAD')
  var compareWith = compareWithState[0]
  var setCompareWith = compareWithState[1]
  var compareToState = React.useState('HEAD'), compareTo = compareToState[0]
  var compareRetry = React.useState(0), compareData = React.useState(null), compareError = React.useState(null)
  var compareHistory = React.useState(null), comparePath = React.useState(null)
  var compareReturn = React.useRef('graph')
  var openComparison = function (ref) {
    return navigate(function () {
      if (tab !== 'compare') compareReturn.current = tab
      setCompareWith(ref); compareToState[1]('HEAD'); setTab('compare')
    })
  }
  React.useEffect(function () {
    if (tab !== 'compare' || !repo || !compareWith) return
    var active = true
    var comparisonKey = JSON.stringify([repo.root, compareWith, compareTo, compareRetry[0]])
    compareData[1](null); compareError[1](null); compareHistory[1](null); comparePath[1](null)
    run('compareFiles', { root: repo.root, from: compareWith, to: compareTo }, { silentError: true })
      .then(function (value) {
        if (!active) return
        compareData[1](Object.assign({}, value, { requestKey: comparisonKey })); comparePath[1](value.files?.[0]?.path || null)
        run('compareCommits', { root: repo.root, left: value.from, right: value.to }, { silentError: true })
          .then(function (history) { if (active) compareHistory[1](history) })
          .catch(function (failure) { if (active) compareHistory[1]({ error: failure.message }) })
      }).catch(function (failure) { if (active) compareError[1](failure.message) })
    return function () { active = false }
  }, [tab, repo?.root, compareWith, compareTo, compareRetry[0]])

  var commitsState = React.useState([])
  var commits = commitsState[0]
  var setCommits = commitsState[1]
  var historyRefState = React.useState('HEAD')
  var historyRef = historyRefState[0]
  var setHistoryRef = historyRefState[1]
  var historyLimitState = React.useState(60)
  var historyLimit = historyLimitState[0]
  var setHistoryLimit = historyLimitState[1]
  // Filters the Host has always understood but the panel never sent. They are
  // one object because they travel together: changing any of them is the same
  // "run this query again" event, and keeping them apart would mean five
  // dependencies on the same effect.
  //
  // `range` is a PRESET, not a free-text date: typing git's date grammar
  // ("2 weeks ago", "2026-10-01 09:30") is a developer skill, and a history
  // panel that demands it has simply moved the terminal into the GUI. The
  // preset is translated into `--since`/`--until` here, so the wire format
  // stays the Host's own and nothing about the backend changed.
  var historyFiltersState = React.useState({ author: '', range: '', merges: 'all' })
  var historyFilters = historyFiltersState[0]
  var setHistoryFilters = historyFiltersState[1]
  var historyLoadingState = React.useState(false), historyErrorState = React.useState(null), historyRetryState = React.useState(0)

  var graphState = React.useState(null)
  var graph = graphState[0]
  var setGraph = graphState[1]
  var graphConfigState = React.useState({ scope: 'all', selected: '', showRemote: true, ordering: 'date', limit: 200, refresh: 0 })
  var graphConfig = graphConfigState[0], setGraphConfig = graphConfigState[1]
  var graphLoadingState = React.useState(false), graphErrorState = React.useState(null)
  var workbenchRequestState = React.useState(null), workbenchRequest = workbenchRequestState[0]
  // The reword/squash dialog. Its own state rather than a `workbenchRequest`
  // action, because it previews through a different method and its result is
  // "history moved", which the branch-workbench result handling would treat as
  // an unrelated action.
  var rewriteRequestState = React.useState(null)
  // Multi-select for rewriting unpushed commits. `null` means multi-select is
  // OFF, an array means it is on and holds the ticked SHAs — so "is the mode
  // active" and "what is ticked" cannot drift apart, and leaving the mode is
  // one assignment rather than two.
  var rewriteSelectionState = React.useState(null)
  var branchSyncState = React.useState(null)
  var recoveryState = React.useState([])
  // The range editor (interactive rebase). Its own state rather than a
  // `workbenchRequest` action, for the same reason as `rewriteRequestState`: it
  // previews through `rebasePreview` and its result is "history moved", which the
  // branch-workbench handling would treat as an unrelated action.
  var rebaseRequestState = React.useState(null)
  // The pick queue. Separate state because it previews through a different method
  // (`cherryPickQueue` takes a list) and its result is "commits appeared here", which the
  // single-commit form would not report.
  var pickRequestState = React.useState(null)
  // The recovery-point list. Answers "where was this branch before a rewrite,
  // and how do I get back" — a different question from "what did I do recently",
  // so it is not a reflog dump: each entry is one recorded rewrite, listed here
  // and opened from the commit-graph detail pane.
  var undoOpenState = React.useState(false)

  var selectionState = React.useState(null)
  var selection = selectionState[0]
  var setSelection = React.useCallback(function (next) { if (typeof next === 'function') selectionState[1](next); else navigate(function () { selectionState[1](next) }) }, [])

  var diffState = React.useState(null)
  var diff = diffState[0]
  var setDiff = diffState[1]

  // Both sides of an image change, fetched only when the user is looking at
  // an image: the bytes are far too large to carry on every file selection.
  var imageDiffState = React.useState(null)
  var imageDiff = imageDiffState[0]
  var setImageDiff = imageDiffState[1]

  var commitState = React.useState(null)
  var commitDetail = commitState[0]
  var setCommitDetail = commitState[1]

  var fileState = React.useState(null)
  var fileView = fileState[0]
  var setFileView = fileState[1]
  var fileDisplayState = React.useState('diff')
  var fileDisplay = fileDisplayState[0]
  var setFileDisplay = fileDisplayState[1]
  var fileRequestRef = React.useRef(0)
  // Aborts the previous commit-browse read when another one starts. Kept as a
  // ref rather than derived from `fileRequestRef` because that counter also
  // guards working-tree file reads, and aborting those on a commit click would
  // cancel a fetch the user is still waiting for.
  var commitAbortRef = React.useRef(null)
  var filePreviewCache = React.useRef({ status: null, values: new Map() })
  var previewCacheEpoch = React.useRef(0), backgroundPreviewRef = React.useRef(false), statusReadEpoch = React.useRef(0)
  var stalePreview = React.useState(null)
  var revisionSideState = React.useState('after')
  var revisionSide = revisionSideState[0]
  var setRevisionSide = revisionSideState[1]
  var treeRefreshState = React.useState(0)
  var treeRefresh = treeRefreshState[0]
  var setTreeRefresh = treeRefreshState[1]

  var blameState = React.useState(null)
  var blameData = blameState[0]
  var setBlameData = blameState[1]
  var reviewRevisionState = React.useState(0)

  /**
   * Re-read whatever diff is on screen when the review switches change.
   *
   * The cache epoch is bumped so the retained previews are discarded: they were read
   * under the previous switches, so keeping them would show the old hunks next to a
   * changed toolbar — the switch would appear to do nothing.
   */
  React.useEffect(function () {
    return subscribeReviewPrefs(function () {
      previewCacheEpoch.current++
      filePreviewCache.current.values.clear()
      reviewRevisionState[1](function (value) { return value + 1 })
    })
  }, [])

  var busyState = React.useState(0)
  var busy = busyState[0] + (useCommitMessageBusy(repo?.root) ? 1 : 0)
  var setBusy = busyState[1]
  var pendingWriteRef = React.useRef(false)
  var writeMethodState = React.useState(null)
  var writeMethod = writeMethodState[0]
  var setWriteMethod = writeMethodState[1]
  var backgroundJob = React.useState(null)

  var errorState = React.useState(null)
  var error = errorState[0]
  var setError = errorState[1]

  var toastState = React.useState(null)
  var toast = toastState[0]
  var setToast = toastState[1]

  var queryState = React.useState('')
  var query = queryState[0]
  var setQuery = queryState[1]

  var confirmState = React.useState(null)
  var confirmRequest = confirmState[0]
  var setConfirmRequest = confirmState[1]

  // A small text/form dialog: clone, new branch, new tag, add remote. Inline
  // rather than window.prompt because several of these need more than one
  // field, and a native prompt cannot be styled or validated.
  var promptState = React.useState(null)
  var promptRequest = promptState[0]
  var setPromptRequest = promptState[1]
  var remoteRequest = React.useState(null)
  React.useEffect(function () { remoteRequest[1](null) }, [repo?.root])

  var messageState = React.useState('')
  var commitMessage = messageState[0]
  var setCommitMessage = messageState[1]

  var aiState = React.useState(null)
  var aiNotice = aiState[0]
  var setAiNotice = aiState[1]

  var versionRef = React.useRef(0)

  /** Run an RPC call with busy tracking and uniform error surfacing. */
  var run = React.useCallback(
    function (method, payload, options) {
      var opts = options || {}
      versionRef.current += 1
      var token = versionRef.current
      if (opts.silent !== true) setBusy(function (n) { return n + 1 })
      // Like the chips, the panel states the session it is rendering rather
      // than reading it back from the store: the store is what this
      // component is rendered FROM, so trusting it is circular during the
      // render that follows a conversation switch.
      return callRpc(connection, method, withWorkspace(payload, props.sessionId, props.directory, method), opts.signal)
        .then(function (value) {
          if (opts.silent !== true) setBusy(function (n) { return Math.max(0, n - 1) })
          return value
        })
        .catch(function (failure) {
          if (opts.silent !== true) setBusy(function (n) { return Math.max(0, n - 1) })
          if (opts.silentError !== true) {
            setError(t('error.load', { message: failure.message }))
          }
          throw failure
        })
    },
    [connection, t, props.sessionId, props.directory],
  )

  var initialChanges = React.useState(null)
  var changelistModel = useChangelists(repo, status, run, initialChanges[0])
  var worktreeModel = useWorktrees(repo, run, tab === 'worktrees' && props.active !== false, treeRefresh, busy > 0 || pendingWriteRef.current)
  var createWorktreeState = React.useState(null)
  var manageWorktreeState = React.useState(null)
  var metadataNeeded = ['history', 'graph', 'compare'].includes(tab) || !!workbenchRequest || !!createWorktreeState[0]
  var worktreeCompareState = React.useState(null)
  React.useEffect(function () {
    if (repo) { try { touchWorktree(repo.commonDir || repo.root, repo.root) } catch (error) { /* Recent usage is optional. */ } }
  }, [repo?.root, repo?.commonDir])
  if (changelistModel.mode === 'lists') {
    commitMessage = changelistModel.message
    setCommitMessage = changelistModel.setMessage
  }

  /** Refresh repository discovery plus everything derived from the repo. */
  var refresh = React.useCallback(
    function (options) {
      var opts = options || {}
      // `session: true` means "resolve from the session again", i.e. do not
      // name the repository we already had. Without it, switching
      // conversations would keep re-requesting the previous session's root.
      var payload = repo === null || opts.session === true ? {} : { path: repo.root }
      var includeChanges = opts.initial === true && !hasCachedRepositoryStatus(payload.path || props.directory)
      return run('repos', Object.assign({}, payload, { force: opts.force === true, includeChanges: includeChanges }), { silentError: true })
        .then(function (result) {
          if (!alive.current) return null
          if (result.config) publishPluginConfig(result.config)
          setGitPath(result.gitPath || null)
          setGitMissing(false)
          setKnownRepos(result.repos || [])
          setCanInitialize(result.canInitialize === true)
          setDirectory(result.directory || null)
          var next = null
          if (repo !== null) {
            for (var i = 0; i < (result.repos || []).length; i++) {
              if (result.repos[i].root === repo.root) next = result.repos[i]
            }
          }
          if (next === null && (result.repos || []).length > 0) next = result.repos[0]
          setRepo(next)
          // The title bar lives on GitWindow, a different component with no
          // shared ancestor, so the resolved repository travels through the
          // window store — the same bridge that carries `sessionId` the
          // other way. Published here, where discovery answers, so every
          // mode and every re-resolve keeps it current.
          setWindowState({ workspace: next !== null ? next.root : (result.directory || '') })
          setDiscovering(false)
          if (next === null) return null
          return loadRepo(next, Object.assign({}, opts, { changes: result.changes }))
        })
        .catch(function (failure) {
          if (!alive.current) return null
          // `repos` failing means the Host could not resolve git at all;
          // that is a state with its own screen, not an error banner.
          setGitPath(null)
          setGitMissing(failure.code === 'git/not-found' || failure.code === 'git/invalid-path' || failure.code === 'git/git-not-found')
          setKnownRepos([])
          setCanInitialize(false)
          setDirectory(null)
          setRepo(null)
          setDiscovering(false)
          setError(failure.message)
          return null
        })
    },
    [run, repo],
  )
  var lastRefreshToken = React.useRef(props.refreshToken)
  React.useEffect(function () {
    if (props.active === false) return
    if (props.refreshToken === lastRefreshToken.current) return
    lastRefreshToken.current = props.refreshToken
    if (repo === null) refresh({ force: true })
    else {
      // A completed operation reloads the opened repository, not the
      // conversation directory, which may not be a Git repository.
      loadRepo(repo, { force: true })
      setGraphConfig(function (value) { return Object.assign({}, value, { refresh: value.refresh + 1 }) })
      historyRetryState[1](function (value) { return value + 1 })
    }
  }, [props.refreshToken, props.active])

  /** Paint the file list first; other modules own their ancillary reads. */
  var loadRepo = React.useCallback(
    function (target, options) {
      var opts = options || {}
      var root = target.root
      var statusEpoch = ++statusReadEpoch.current
      var storedRecovery = readWorkbenchStorage('recovery:' + root, null)
      if (Array.isArray(storedRecovery)) recoveryState[1](storedRecovery)
      if (stashRepoRef.current !== root) {
        pendingWriteRef.current = false; setWriteMethod(null)
        setToast(null); setContextMenu(null)
        workbenchRequestState[1](null); branchSyncState[1](null); setGraph(null)
        // Rewrite ticks are SHAs from the repository being left, so they are
        // meaningless in the next one — and so is an open range plan, which names
        // commits and a base that belong to this checkout.
        rewriteRequestState[1](null); rewriteSelectionState[1](null)
        rebaseRequestState[1](null); undoOpenState[1](false); pickRequestState[1](null)
        setGraphConfig({ scope: 'all', selected: '', showRemote: true, ordering: 'date', limit: 200, refresh: 0 })
        recoveryState[1](readWorkbenchStorage('recovery:' + root, []))
        fileRequestRef.current++; setSelection(null); setCommitDetail(null); setDiff(null); setCommits([])
        stashRepoRef.current = root; setStashes(null); setStashError(null); setSelectedStashId(null)
        setRefs(null); setTracking(null); setWorktrees([]); setRemotes([]); setRepoMeta(null)
      }
      setRepoMeta(null)
      auxiliaryRevision[1](function (value) { return value + 1 })
      if (opts.initial && opts.changes?.root === root) {
        initialChanges[1](opts.changes)
        setStatus(opts.changes.status)
        var branch = opts.changes.status.branch
        setTracking({ ref: 'HEAD', upstream: branch?.upstream || null, ahead: branch?.ahead || 0, behind: branch?.behind || 0 })
        return Promise.resolve()
      }
      // A failed status is reported and then swallowed: it must not reject
      // the `repos` promise chain, or a broken repository would render as
      // "git is not installed" — the wrong screen entirely.
      var statusStep = readRepositorySnapshot(root, function (method, payload) {
        return run(method, payload, { silent: method !== 'status' || opts.background === true, silentError: method !== 'status' })
      }, { force: opts.force === true, basic: opts.initial === true, metadata: false })
        .then(function (snapshot) {
          if (stashRepoRef.current !== root) return null
          if (statusReadEpoch.current === statusEpoch) { setStatus(snapshot.status); setTracking(snapshot.tracking) }
        })
        .catch(function (failure) {
          if (stashRepoRef.current !== root) return
          setError(t('error.load', { message: failure.message }))
        })
      return statusStep
    },
    [run, t],
  )

  // Hydrate line counts and LFS labels after the basic file list has painted.
  React.useEffect(function () {
    if (!repo || props.active === false || !status?.basic) return
    var active = true, epoch = statusReadEpoch.current, root = repo.root
    var hydrate = function () {
      readRepositorySnapshot(root, function (method, payload) { return run(method, payload, { silent: true, silentError: true }) }, { metadata: false })
        .then(function (snapshot) { if (active && statusReadEpoch.current === epoch) setStatus(snapshot.status) }).catch(function () {})
    }
    var idle = typeof window.requestIdleCallback === 'function'
    var handle = idle ? window.requestIdleCallback(hydrate, { timeout: 1000 }) : setTimeout(hydrate, 0)
    return function () { active = false; if (idle) window.cancelIdleCallback(handle); else clearTimeout(handle) }
  }, [repo?.root, status?.basic, props.active, run])

  // Remote names are small and needed by the always-visible push controls.
  React.useEffect(function () {
    if (!repo || props.active === false) return
    var active = true
    run('remotes', { root: repo.root }, { silent: true, silentError: true }).then(function (value) { if (active) setRemotes(value) })
      .catch(function (failure) { if (active) setError(failure.code === 'git/unknown-method' ? t('error.hostOutdated') : t('error.remoteLoad', { message: failure.message })) })
    return function () { active = false }
  }, [repo?.root, props.active, auxiliaryRevision[0], run])

  React.useEffect(function () {
    if (!repo || props.active === false) return
    var active = true, root = repo.root
    if (metadataNeeded) {
      run('refs', { root: root }, { silent: true, silentError: true }).then(function (value) { if (active) setRefs(function (previous) { return JSON.stringify(previous) === JSON.stringify(value) ? previous : value }) }).catch(function () {})
      run('worktrees', { root: root }, { silent: true, silentError: true }).then(function (value) { if (active) setWorktrees(value) }).catch(function () {})
      run('repoMeta', { root: root }, { silent: true, silentError: true }).then(function (value) { if (active) setRepoMeta(value) }).catch(function () {})
    }
    if (tab === 'stashes') {
      run('stashes', { root: root }, { silent: true, silentError: true }).then(function (value) { if (active) { setStashes(value); setStashError(null) } })
        .catch(function (failure) { if (active) setStashError(failure.message) })
    }
    return function () { active = false }
  }, [repo?.root, metadataNeeded, tab, props.active, auxiliaryRevision[0], run])

  var autoFetchStatus = useRepositoryUpdates(repo?.root, props.active !== false, function (method, payload) {
    return run(method, payload, { silent: true, silentError: true })
  }, busy > 0 || pendingWriteRef.current, function (snapshot) {
    statusReadEpoch.current++
    var nextStatus = stableRepositoryStatus(status, snapshot.status)
    setStatus(nextStatus)
    var filesChanged = !status || nextStatus.files.length !== status.files.length || nextStatus.files.some(function (file, index) { return file !== status.files[index] })
    // Invalidate mutable previews independently of status/line-count equality.
    if (snapshot.versionChanged || snapshot.previewChanged || filesChanged) {
      previewCacheEpoch.current++; filePreviewCache.current.values.clear()
      if (selection?.kind === 'file' && (snapshot.previewChanged || filesChanged)) {
        backgroundPreviewRef.current = true
        stalePreview[1]({ root: repo.root, path: selection.path })
      }
    }
    if (snapshot.refs) setRefs(function (previous) { return JSON.stringify(previous) === JSON.stringify(snapshot.refs) ? previous : snapshot.refs })
    if (snapshot.tracking) setTracking(function (previous) { return JSON.stringify(previous) === JSON.stringify(snapshot.tracking) ? previous : snapshot.tracking })
  }, selection?.kind === 'file' ? selection.path : null, { metadata: metadataNeeded })

  // Resume from retained UI immediately; only older data needs a background read.
  React.useEffect(function () {
    if (props.active === false) setContextMenu(null)
  }, [props.active])

  // First load.
  React.useEffect(
    function () {
      refresh({ initial: true })
    },
    [],
  )

  /** Load commit history for the current search box. */
  React.useEffect(
    function () {
      if (repo === null) return
      if (tab !== 'history' && tab !== 'compare') return
      var active = true
      historyLoadingState[1](true); historyErrorState[1](null)
      var payload = { root: repo.root, limit: historyLimit, ref: historyRef }
      if (query.trim() !== '') payload.grep = query.trim()
      if (historyPath !== '') payload.path = historyPath
      if (historyFilters.author.trim() !== '') payload.author = historyFilters.author.trim()
      // One preset in, one git flag out. The lower bound is computed from the
      // current clock AT QUERY TIME, so "last 7 days" keeps its meaning after
      // the panel has been open for a while instead of freezing to a date.
      if (historyFilters.range !== '') {
        var window = historyRangeWindow(historyFilters.range)
        if (window !== null) payload.since = window.since
      }
      if (historyFilters.merges === 'only') payload.mergesOnly = true
      if (historyFilters.merges === 'none') payload.noMerges = true
      run('commits', payload, { silent: true, silentError: true })
        .then(function (value) { if (active) setCommits(value.commits || []) })
        .catch(function (failure) { if (active) { setCommits([]); historyErrorState[1](failure.message) } })
        .finally(function () { if (active) historyLoadingState[1](false) })
      return function () { active = false }
    },
    [tab, repo, refs, query, historyPath, historyRef, historyLimit, historyFilters, historyRetryState[0]],
  )

  /** Load the commit graph when its tab is visible. */
  React.useEffect(
    function () {
      if (repo === null || tab !== 'graph') return
      var active = true, target = graphConfig.scope === 'current' ? 'HEAD' : graphConfig.selected
      graphLoadingState[1](true); graphErrorState[1](null)
      run('commitGraph', { root: repo.root, limit: graphConfig.limit, all: graphConfig.scope === 'all',
        refs: graphConfig.scope !== 'all' && target ? [target] : undefined,
        showRemote: graphConfig.showRemote, ordering: graphConfig.ordering }, { silent: true, silentError: true })
        .then(function (value) {
          if (!active) return
          setGraph(value)
          setSelection(function (previous) {
            return previous?.kind === 'commit' && !(value.rows || []).some(function (row) { return row.sha === previous.sha }) ? null : previous
          })
        }).catch(function (failure) { if (active) graphErrorState[1](failure.message) })
        .finally(function () { if (active) graphLoadingState[1](false) })
      return function () { active = false }
    },
    [tab, repo, graphConfig, refs],
  )

  /**
   * Load the command log for the output module.
   *
   * Fetched here rather than in the view because the sidebar and the editor
   * both read it — the sidebar counts the entries, the editor lists them —
   * and two components fetching the same list would double every request.
   */
  var loadOutput = React.useCallback(
    function () {
      return run('gitOutput', { root: repo?.root, limit: 200 }, { silentError: true })
        .then(function (value) { setOutputEntries(value.entries || []) })
        .catch(function (failure) { setOutputEntries(mergeRpcFailures([], repo?.root)); setError(t('error.load', { message: failure.message })) })
    },
    [run, repo?.root],
  )
  React.useEffect(
    function () {
      if (tab !== 'output') return
      loadOutput()
    },
    [tab, loadOutput],
  )

  /** Empty the Host's command log and the local copy together. */
  var clearOutput = React.useCallback(
    function () {
      run('clearGitOutput', { root: repo?.root }, { silentError: true })
        .then(function () { setOutputEntries([]) })
        .catch(function (failure) { setError(t('error.action', { message: failure.message })) })
    },
    [run, repo?.root],
  )

  // Each group previews its own side of the index/worktree boundary.
  var openChangedFile = React.useCallback(
    function (file, display, section, quiet) {
      if (!quiet && !requestNavigation(function () { openChangedFile(file, display, section, quiet) })) return
      if (repo === null) return
      if (!display) display = readPreviewMode(repo.root, file.path, 'diff')
      if (display === 'diff' || display === 'content') writePreviewMode(repo.root, file.path, display)
      backgroundPreviewRef.current = false
      var cacheEpoch = previewCacheEpoch.current
      var samePreview = selection?.kind === 'file' && selection.path === file.path && (display === 'head' || display === 'content' || file.kind === 'untracked' ? 'content' : 'diff') === fileDisplay
      quiet = quiet || samePreview
      if (!quiet) stalePreview[1](null)
      section = section || (isUnstaged(file) ? 'unstaged' : 'staged')
      setSelection({ kind: 'file', path: file.path, file: file, section: section, conflict: file.kind === 'unmerged' || (quiet && selection?.path === file.path && selection?.conflict === true),
        rev: display === 'head' ? 'HEAD' : null })
      setFileDisplay(display === 'head' || display === 'content' || file.kind === 'untracked' ? 'content' : 'diff')
      setCommitDetail(null)
      if (!quiet) { setFileView(null); setDiff(null); setBlameData(null); setImageDiff(null) }
      var requestId = ++fileRequestRef.current
      if (file.kind === 'unmerged') return
      if (filePreviewCache.current.status !== status) filePreviewCache.current = { status: status, values: new Map() }
      var cache = filePreviewCache.current.values
      var contentMode = display === 'head' || display === 'content' || file.kind === 'untracked'
      var cacheKey = JSON.stringify([repo.root, file.path, section, display === 'head' ? 'HEAD' : null, contentMode,
        // The review switches change which hunks the Host returns, so a cached result
        // from different switches is a different answer. Without them in the key,
        // toggling "ignore whitespace" would keep showing the cached unfiltered diff
        // until something else invalidated the cache — the switch would look broken.
        contentMode ? null : getReviewPrefs()])
      if (!quiet && cache.has(cacheKey)) {
        var cached = cache.get(cacheKey)
        cache.delete(cacheKey); cache.set(cacheKey, cached)
        if (contentMode) setFileView(cached); else setDiff(cached)
        return
      }
      var remember = function (value) {
        // Bound both entry count and text size; huge previews are not retained.
        // Image payloads are skipped entirely: one data URL can be megabytes,
        // and four of them in a 4-entry cache is a memory leak.
        if (fileRequestRef.current !== requestId || previewCacheEpoch.current !== cacheEpoch) return
        stalePreview[1](null)
        if (typeof value.image === 'string') return
        var weight = (value.text || '').length
        ;(value.changeHunks || []).forEach(function (hunk) { (hunk.lines || []).forEach(function (line) { weight += line.length }) })
        if (weight > 500000) return
        if (cache.size >= 4) cache.delete(cache.keys().next().value)
        cache.set(cacheKey, value)
      }
      var payload = { root: repo.root, path: file.path, staged: section === 'staged' }
      if (display !== 'head' && display !== 'content' && file.kind !== 'untracked') run(section === 'working' ? 'changelistDiff' : 'diff', section === 'working' ? { root: repo.root, paths: [file.path] } : withReviewPrefs(payload), { silent: quiet === true, silentError: true })
        .then(function (value) { if (fileRequestRef.current === requestId) { remember(value); setDiff(value) } })
        .catch(function (failure) { if (fileRequestRef.current === requestId) { if (!quiet) setDiff({ text: '', files: [], hunks: [] }); setError(failure.message) } })
      // An image is the one case the text diff cannot show, because git
      // reports it as "Binary files differ". Fetch both sides as pixels,
      // using the same coordinates the text diff uses: staged compares
      // HEAD→INDEX, unstaged compares INDEX→working tree. Only fetched when
      // the diff is what will be rendered — the content view already shows
      // the pixels through `fileContent`.
      if (display !== 'head' && display !== 'content' && file.kind !== 'untracked' && file.kind !== 'unmerged' && isImagePath(file.path)) {
        var imagePayload = { root: repo.root, path: file.path, originalPath: file.originalPath,
          from: section === 'staged' ? 'HEAD' : 'INDEX',
          to: section === 'staged' ? 'INDEX' : undefined }
        run('imageDiff', imagePayload, { silent: true, silentError: true })
          .then(function (value) { if (fileRequestRef.current === requestId) setImageDiff(value?.image === true ? value : null) })
          .catch(function () { if (fileRequestRef.current === requestId) setImageDiff(null) })
      }
      if (display === 'head' || display === 'content' || file.kind === 'untracked') readAnnotatedPreview(run('fileContent', { root: repo.root, path: file.path,
        rev: display === 'head' ? 'HEAD' : section === 'staged' ? 'INDEX' : undefined }, { silent: quiet === true, silentError: true }), display === 'head' || file.kind === 'untracked' || isImagePath(file.path) ? null : function () {
          return run(section === 'working' ? 'changelistDiff' : 'diff', section === 'working' ? { root: repo.root, paths: [file.path] } : payload, { silent: true, silentError: true })
        }, file.path, file.kind === 'untracked')
        .then(function (value) { if (fileRequestRef.current === requestId) { remember(value); setFileView(value) } })
        .catch(function (failure) { if (fileRequestRef.current === requestId) { if (!quiet) setFileView({ exists: false }); setError(failure.message) } })
    },
    [repo, run, status, selection, fileDisplay],
  )

  // Preserve the selected file across staging, discarding and refreshes.
  React.useEffect(function () {
    if (reviewRevisionState[0] === 0 || selection?.kind !== 'file') return
    openChangedFile(selection.file, selection.rev === 'HEAD' ? 'head' : fileDisplay, selection.section, true)
  }, [reviewRevisionState[0]])

  React.useEffect(function () {
    if (repo === null || status === null || tab !== 'changes') return
    if (backgroundPreviewRef.current && selection?.kind === 'file') return
    var files = status.files || []
    var current = selection && selection.kind === 'file' && files.find(function (file) { return file.path === selection.path })
    if (selection?.conflict) return
    if (!current) {
      var next = files.find(isUnstaged) || files[0]
      if (next) openChangedFile(next, 'diff')
      else if (selection !== null) {
        fileRequestRef.current++
        setSelection(null); setDiff(null); setFileView(null); setBlameData(null)
      }
      return
    }
    var section = selection.section === 'working' && changelistModel.mode === 'lists' ? 'working'
      : selection.section === 'staged' && isStaged(current) ? 'staged'
      : selection.section === 'unstaged' && isUnstaged(current) ? 'unstaged'
      : isUnstaged(current) ? 'unstaged' : 'staged'
    if (current !== selection.file || section !== selection.section) {
      openChangedFile(current, selection.rev === 'HEAD' ? 'head' : fileDisplay, section, section === selection.section && current.kind === selection.file?.kind)
    }
  }, [repo, status, selection, tab, fileDisplay, openChangedFile])

  /** Open a commit: metadata plus its full diff. */
  var openCommit = React.useCallback(
    function (sha) {
      return navigate(function () {
        if (repo === null || typeof sha !== 'string') return
        setSelection({ kind: 'commit', sha: sha })
        setDiff(null)
        setCommitDetail(null)
        var requestId = ++fileRequestRef.current
        // Supersede any commit read already running: its result is about to be
        // irrelevant, and leaving it alive made rapid clicking queue up `git
        // show` processes that each new click then waited behind.
        if (commitAbortRef.current !== null) commitAbortRef.current.abort()
        if (tab === 'history' || tab === 'graph') return
        var controller = new AbortController()
        commitAbortRef.current = controller
        // Both are reads, so `silent`: browsing commits must not disable the
        // write controls or spin the status bar.
        run('commit', { root: repo.root, sha: sha },
          { silent: true, silentError: true, signal: controller.signal })
          .then(function (value) { if (fileRequestRef.current === requestId) setCommitDetail(value) })
          .catch(function () { if (fileRequestRef.current === requestId) setCommitDetail(null) })
        run('diff', withReviewPrefs({ root: repo.root, commit: sha, from: sha + '^', to: sha }),
          { silent: true, silentError: true, signal: controller.signal })
          .then(function (value) { if (fileRequestRef.current === requestId) setDiff(value) })
          .catch(function () { if (fileRequestRef.current === requestId) setDiff({ text: '', files: [], hunks: [] }) })
      })
    },
    [repo, run, tab],
  )

  var openRevisionFile = React.useCallback(function (sha, path, oldPath) {
    return navigate(function () {
      if (repo === null) return
      var requestId = ++fileRequestRef.current
      setSelection({ kind: 'revisionFile', sha: sha, path: path, oldPath: oldPath || path })
      setTab('history')
      setFileDisplay('diff')
      setRevisionSide('after')
      setFileView(null)
      setDiff(null)
      setImageDiff(null)
      // A commit's image change is shown as the two versions side by side,
      // which is the only readable form of "Binary files differ".
      run('imageDiff', { root: repo.root, path: path, originalPath: oldPath, from: sha + '^', to: sha }, { silent: true, silentError: true })
        .then(function (value) { if (fileRequestRef.current === requestId) setImageDiff(value?.image === true ? value : null) })
        .catch(function () { if (fileRequestRef.current === requestId) setImageDiff(null) })
    })
  }, [repo, run])

  var viewRevisionSide = function (side) {
    if (repo === null || selection === null || selection.kind !== 'revisionFile') return
    var requestId = ++fileRequestRef.current
    setRevisionSide(side)
    setFileDisplay('content')
    setFileView(null)
    run('fileContent', {
      root: repo.root,
      path: side === 'before' ? selection.oldPath : selection.path,
      rev: selection.sha + (side === 'before' ? '^' : ''),
    }, { silentError: true })
      .then(function (value) { if (fileRequestRef.current === requestId) setFileView(value) })
      .catch(function () { if (fileRequestRef.current === requestId) setFileView({ exists: false }) })
  }

  var openStash = React.useCallback(function (stash) {
    return navigate(function () {
      setSelectedStashId(stash.sha || stash.ref)
      setTab('stashes')
    })
  }, [])
  React.useEffect(function () {
    if (tab !== 'stashes' || stashes === null) return
    if (!stashes.some(function (stash) { return (stash.sha || stash.ref) === selectedStashId })) {
      setSelectedStashId(stashes.length > 0 ? stashes[0].sha || stashes[0].ref : null)
    }
  }, [tab, stashes, selectedStashId])

  var showRefHistory = function (refName) {
    return navigate(function () {
      fileRequestRef.current++
      setHistoryRef(refName || 'HEAD')
      setHistoryPath('')
      setHistoryLimit(60)
      setQuery('')
      // Show a ref's history unfiltered. Carrying an author or date filter
      // across a branch switch silently shows an empty list for a branch that
      // does have matching commits elsewhere, and the filter chip is easy to
      // miss when it is now describing a different branch.
      setHistoryFilters({ author: '', range: '', merges: 'all' })
      setSelection(null)
      setCommitDetail(null); setDiff(null); setFileView(null)
      setTab('history')
    })
  }

  /** Reload the repository after a mutation. */
  var afterWrite = React.useCallback(
    function () {
      if (repo === null) return
      setTreeRefresh(function (value) { return value + 1 })
      var refreshRequest = loadRepo(repo, { force: true })
      if (tab === 'graph') {
        setGraphConfig(function (value) { return Object.assign({}, value, { refresh: value.refresh + 1 }) })
      }
      if (tab === 'history') {
        historyRetryState[1](function (value) { return value + 1 })
      }
      return refreshRequest
    },
    [repo, loadRepo, run, tab, historyRef, historyLimit],
  )


  /** Perform a write, asking for confirmation when the Host requires it. */
  var performWrite = React.useCallback(
    function (method, payload, options) {
      var opts = options || {}
      var backgroundWrite = ['fetch', 'push', 'pull', 'lfsTransfer'].includes(method)
      if (isCommitMessageBusy(repo?.root)) return Promise.resolve(null)
      var body = Object.assign({}, payload)
      if (repo !== null) body.root = repo.root
      if (pendingWriteRef.current) return Promise.resolve(null)
      if (method === 'push' && !body.remote && !body.tags && body.forceWithLease !== true && !status?.branch?.upstream) body.setUpstream = true
      if (method === 'push' && body.setUpstream === true && !body.remote) {
        if (remoteList.length === 0) { remoteRequest[1]({ id: Date.now(), push: true, branch: body.sourceBranch || body.branch || status?.branch?.head }); return Promise.resolve(null) }
        if (remoteList.length > 1) {
          setPromptRequest({ title: t('publish.remote'),
            fields: [{ key: 'remote', label: t('label.remote'), options: remoteList.map(function (remote) { return { value: remote.name, label: remote.name } }) }],
            submit: function (values) { performWrite(method, Object.assign({}, body, { remote: values.remote, branch: status?.branch?.head }), opts) },
          })
          return Promise.resolve(null)
        }
        body.remote = remoteList[0].name
        body.branch = status?.branch?.head
      }
      var send = function (confirmed) {
        if (pendingWriteRef.current || isCommitMessageBusy(repo?.root)) return Promise.resolve(null)
        pendingWriteRef.current = true
        setWriteMethod(method)
        var finalBody = Object.assign({}, body)
        if (confirmed === true) finalBody.confirm = true
        return runWithProgress('write.' + method, finalBody)
          .then(function (value) {
            pendingWriteRef.current = false
            setWriteMethod(null)
            setToast({ seq: Date.now(), text: opts.successText || (method === 'stashPush' ? t('stash.created') : value.message || t('action.apply')),
              action: method === 'stashPush' ? { label: t('stash.view'), run: function () { setTab('stashes') } } : undefined })
            // A caller's completion callback owns its refresh (and may chain
            // another operation). Otherwise refresh the background write here.
            if (opts.after !== undefined) opts.after()
            else if (backgroundWrite) afterWrite()
            return value
          })
          .catch(function (failure) {
            pendingWriteRef.current = false
            setWriteMethod(null)
            if (failure.code === 'git/needs-confirmation') {
              setConfirmRequest({
                message: failure.message,
                onConfirm: function () { send(true).catch(function () {}) },
              })
              return null
            }
            if ((method === 'commit' || method === 'commitPaths') && repo !== null) {
              setTreeRefresh(function (value) { return value + 1 })
              loadRepo(repo, { force: true, background: true })
            }
            // Pull/LFS hooks may change local state before reporting failure.
            if (backgroundWrite) afterWrite()
            if (!opts.propagate) setError(t('error.action', { message: failure.message }))
            if (opts.onError) opts.onError(failure)
            if (opts.propagate) throw failure
            return null
          })
      }
      return send(opts.confirm === true)
    },
    [repo, run, t, remoteList, status, loadRepo, afterWrite],
  )

  var runWithProgress = function (method, payload) {
    if (!['clone', 'write.fetch', 'write.push', 'write.pull', 'write.lfsTransfer', 'write.commit', 'write.commitPaths'].includes(method)) return run(method, payload, { silentError: true })
    setBusy(function (count) { return count + 1 })
    if (['write.commit', 'write.commitPaths'].includes(method)) setError(null)
    var owner = method === 'clone' ? payload.directory : repo.root
    var call = function (name, body) { return run(name, body, { silent: true, silentError: true }) }
    return call('operationStart', { root: owner, method: method, parameters: payload }).then(function (job) {
      return watchOperation(call, job, { alive: function () { return alive.current }, onUpdate: backgroundJob[1], message: function (state) { return t('lfs.' + state) } })
    }).finally(function () { setBusy(function (count) { return Math.max(0, count - 1) }) })
  }

  var createStash = function () {
    if (busy > 0 || status === null || (status.files || []).length === 0) return
    setPromptRequest({ title: t('stash.create'), fields: [
      { key: 'message', label: t('label.message'), placeholder: '' },
      { key: 'includeUntracked', type: 'checkbox', label: t('stash.includeUntracked'), initial: (status.files || []).every(function (file) { return file.kind === 'untracked' }) },
    ], submit: function (values) {
      if (!values.includeUntracked && (status.files || []).every(function (file) { return file.kind === 'untracked' })) {
        setError(t('stash.noEligible')); return
      }
      performWrite('stashPush', { message: values.message, includeUntracked: values.includeUntracked === true }, { after: afterWrite })
    } })
  }
  var executeApplyStash = function (stash, pop, restoreIndex) {
    if (pendingWriteRef.current) return
    setStashAction({ id: stash.sha || stash.ref, action: pop ? 'pop' : 'apply' })
    performWrite('stashApply', { ref: stash.ref, expectedSha: stash.sha, pop: pop, restoreIndex: restoreIndex }, {
      successText: changelistModel.data?.stashLists?.[stash.sha]?.kind === 'changelist' && restoreIndex !== false ? undefined : t(pop ? 'stash.popped' : 'stash.applied'), after: afterWrite,
      onError: function () {
        afterWrite()
        run('status', { root: repo.root, force: true }, { silent: true, silentError: true }).then(function (value) {
          if ((value.files || []).some(function (file) { return file.kind === 'unmerged' })) {
            setStatus(value); setSelection(null); setTab('changes')
          }
        }).catch(function () {})
      },
    }).finally(function () { setStashAction(null) })
  }
  var applyStash = function (stash, pop) {
    if (pendingWriteRef.current) return
    setConfirmRequest({ title: t(pop ? 'action.stashPop' : 'action.stashApply'),
      label: t(pop ? 'action.stashPop' : 'action.stashApply'), danger: false,
      message: t(pop ? 'stash.popConfirm' : 'stash.applyConfirm', { ref: stash.ref, message: stash.message || stash.ref }),
      option: { label: t('cl.restoreIndex'), checked: changelistModel.data?.stashLists?.[stash.sha]?.kind === 'changelist' },
      onConfirm: function (restoreIndex) { executeApplyStash(stash, pop, restoreIndex) },
    })
  }
  var dropStash = function (stash) {
    setConfirmRequest({ title: t('action.stashDrop'), label: t('action.stashDrop'), danger: true,
      message: t('stash.dropConfirm', { ref: stash.ref, message: stash.message || stash.ref }),
      onConfirm: function () {
        if (pendingWriteRef.current) return
        setStashAction({ id: stash.sha || stash.ref, action: 'drop' })
        performWrite('stashDrop', { ref: stash.ref, expectedSha: stash.sha },
          { confirm: true, successText: t('stash.deleted'), after: afterWrite, onError: afterWrite }).finally(function () { setStashAction(null) })
      },
    })
  }

  /* -------------------------- rendering -------------------------- */
  var openWorktree = async function (directory) {
    var context = workbenchContextRef.current
    await run('worktreeDetails', { root: repo.root, directory: directory }, { silentError: true })
    if (!alive.current || context !== workbenchContextRef.current) return
    // Discovery supplies the target's actual Git directories and capabilities.
    var result = await run('repos', { path: directory }, { silentError: true })
    if (!alive.current || context !== workbenchContextRef.current) return
    var target = result.repos?.[0]
    if (!target) throw new Error(t('wt.unavailable'))
    navigate(function () {
      try { touchWorktree(target.commonDir || target.root, target.root) } catch (error) { /* Recent usage is optional. */ }
      setKnownRepos(function (value) { return value.some(function (entry) { return entry.root === target.root }) ? value : value.concat(target) })
      setRepo(target); setStatus(null); setSelection(null); setTab('changes')
      setWindowState({ workspace: target.root })
      loadRepo(target, { force: true })
    })
  }
  var openWorktreeWorkspace = async function (directory) {
    var context = workbenchContextRef.current
    await run('worktreeDetails', { root: repo.root, directory: directory }, { silentError: true })
    if (!alive.current || context !== workbenchContextRef.current) return
    var workspace = worktreeWorkspace()
    if (!workspace) throw new Error(t('wt.workspaceContextUnavailable'))
    await workspace.open(directory, repo.commonDir || repo.root)
  }
  var openWorkbench = function (action, subject, extras) {
    if (action === 'checkout' && /^refs\/tags\//.test(subject?.ref || '')) action = 'createBranch'
    if (pendingWriteRef.current) return
    if (action === 'addWorktree') { createWorktreeState[1]({ subject: subject, id: Date.now() }); return }
    if (action === 'push' && remoteList.length === 0) { remoteRequest[1]({ id: Date.now(), push: true, branch: subject?.name || status?.branch?.head }); return }
    var localBranch = /^refs\/heads\//.test(subject?.ref || ''), remoteBranch = /^refs\/remotes\//.test(subject?.ref || '')
    if (action === 'push' || action === 'pushForce') {
      var force = action === 'pushForce'
      if (remoteList.length === 0) {
        // No remote at all: an ordinary push can be retried after the remote
        // dialog, but a FORCE push has nothing to force, so the dialog is
        // opened without its publish step.
        remoteRequest[1]({ id: Date.now(), push: !force, branch: subject?.name || status?.branch?.head })
        return
      }
      var pushTarget = branchPushTarget(subject, remoteList, force)
      if (pushTarget) {
        if (force) {
          // The host would refuse a forced update without a confirmation token,
          // and it must: the token is the record that a human saw this. Asking
          // here (rather than letting the write fail) keeps the warning in one
          // place and never leaves the caller to interpret an error.
          setConfirmRequest({
            title: t('action.pushForceLease'), message: t('confirm.pushForceLease'),
            label: t('action.pushForceLease'), danger: true,
            onConfirm: function () { performWrite('push', pushTarget, { confirm: true, after: afterWrite }) },
          })
          return
        }
        performWrite('push', pushTarget)
        return
      }
      if (force) { setError(t('wb.pushForceNeedsUpstream')); return }
    }
    if (action === 'checkout' && localBranch) {
      if (subject.head || subject.ref === 'refs/heads/' + status?.branch?.head) return
      if (subject.occupied) { setError(t('wb.occupied')); return }
      var checkoutContext = workbenchContextRef.current
      var refreshCheckout = function () {
        if (workbenchContextRef.current !== checkoutContext) return
        afterWrite()
        var token = getWindowState().refreshToken + 1
        lastRefreshToken.current = token
        setWindowState({ refreshToken: token })
      }
      setConfirmRequest({ title: t('action.switchBranch'), message: t('confirm.switchBranch', { name: subject.name }),
        label: t('action.switchBranch'), danger: false,
        onConfirm: function () {
          if (workbenchContextRef.current !== checkoutContext || pendingWriteRef.current) return
          branchSyncState[1](subject.ref)
          performWrite('checkout', { ref: subject.ref, localBranch: true }, {
            confirm: true, successText: t('wb.checkout') + ' · ' + t('action.ok'), after: refreshCheckout,
            onError: function (failure) {
              if (workbenchContextRef.current !== checkoutContext) return
              if (/would be overwritten|commit your changes or stash/i.test(failure.message || '')) setError(t('wb.checkoutBlocked'))
              refreshCheckout()
            },
          }).finally(function () { if (workbenchContextRef.current === checkoutContext) branchSyncState[1](null) })
        },
      })
      return
    }
    if ((action === 'pull' && localBranch) || (action === 'fetch' && (localBranch || remoteBranch || extras?.remote))) {
      var parameters, successLabel
      if (localBranch) {
        var upstream = workbenchUpstream(subject)
        if (!/^refs\/remotes\//.test(upstream)) { setError(t('wb.pullNeedsUpstream')); return }
        parameters = { name: subject.ref.slice(11), upstream: upstream, ffOnly: action === 'pull' }
        successLabel = t(action === 'fetch' ? 'wb.fetchLocal' : 'wb.pull')
      } else {
        var configuredRemote = remoteList.filter(function (remote) { return subject?.ref?.startsWith('refs/remotes/' + remote.name + '/') }).sort(function (a, b) { return b.name.length - a.name.length })[0]
        var remoteName = subject?.remoteName || configuredRemote?.name || extras?.remote || (remoteBranch ? subject.ref.slice(13).split('/')[0] : '')
        parameters = { remote: remoteName, prune: extras?.prune === true }
        if (remoteBranch && !parameters.prune) parameters.branch = subject.ref.slice(14 + remoteName.length)
        successLabel = t(parameters.prune ? 'wb.fetchPrune' : remoteBranch ? 'wb.fetchBranch' : 'wb.fetch')
      }
      var context = workbenchContextRef.current
      var refreshBranchSync = function () {
        if (workbenchContextRef.current !== context) return
        afterWrite(); setWindowState({ refreshToken: getWindowState().refreshToken + 1 })
      }
      branchSyncState[1](subject?.ref || (extras?.remote ? 'remote:' + extras.remote : null))
      performWrite(action, parameters, {
        successText: successLabel + ' · ' + t('action.ok'),
        after: function () {
          if (workbenchContextRef.current !== context) return
          writeWorkbenchStorage('fetch:' + repo.root, Date.now()); refreshBranchSync()
        },
        onError: refreshBranchSync,
      }).finally(function () { if (workbenchContextRef.current === context) branchSyncState[1](null) })
      return
    }
    workbenchRequestState[1]({ action: action, subject: subject || null, extras: extras || {}, id: Date.now() })
  }
  var executeWorkbench = function (payload) {
    if (pendingWriteRef.current) return Promise.reject(new Error(t('state.loading')))
    var context = workbenchContextRef.current
    var active = function () { return workbenchContextRef.current === context }
    pendingWriteRef.current = true; setWriteMethod(payload.action)
    return run('write.workbenchAction', Object.assign({}, payload, { root: repo.root, confirm: true }), { silentError: true })
      .then(function (value) {
        if (!active()) return value
        if (value.recovery && (value.recovery.backup || value.recovery.stash || ['resetTo', 'undoCommit'].includes(value.recovery.kind))) {
          recoveryState[1](function (current) { var next = [Object.assign({ at: Date.now() }, value.recovery)].concat(current).slice(0, 20)
            writeWorkbenchStorage('recovery:' + repo.root, next); return next })
        }
        if (payload.action === 'undoCommit') {
          if (!commitMessage.trim()) setCommitMessage(payload.parameters?.originalMessage || '')
          setTab('changes')
        }
        if (payload.action === 'revert' && payload.parameters?.noCommit) setTab('changes')
        if (payload.action === 'cherryPick' && payload.parameters?.noCommit) setTab('changes')
        if (payload.action === 'restoreRevision') setTab('changes')
        if (payload.action === 'fetch') writeWorkbenchStorage('fetch:' + repo.root, Date.now())
        if (payload.action === 'renameBranch') {
          setGraphConfig(function (current) { return Object.assign({}, current, {
            selected: current.selected === 'refs/heads/' + payload.parameters.from ? 'refs/heads/' + payload.parameters.to : current.selected }) })
          writeWorkbenchStorage('favorites:' + repo.root, readWorkbenchStorage('favorites:' + repo.root, []).map(function (ref) {
            return ref === 'refs/heads/' + payload.parameters.from ? 'refs/heads/' + payload.parameters.to : ref
          }))
        }
        if (payload.action === 'deleteBranch') {
          var removedRef = payload.parameters.remote ? 'refs/remotes/' + payload.parameters.remoteName + '/' + payload.parameters.name : 'refs/heads/' + payload.parameters.name
          setGraphConfig(function (current) { return current.selected === removedRef ? Object.assign({}, current, { selected: '', scope: 'all' }) : current })
          writeWorkbenchStorage('favorites:' + repo.root, readWorkbenchStorage('favorites:' + repo.root, []).filter(function (ref) { return ref !== removedRef }))
        }
        setToast({ seq: Date.now(), text: t('wb.' + payload.action) + ' · ' + t('action.ok'),
          action: payload.action === 'undoCommit' && commitMessage.trim() ? { label: t('wb.originalMessage'), run: function () { setCommitMessage(payload.parameters?.originalMessage || '') } } : null })
        return value
      }).catch(function (failure) {
        if (!active()) throw failure
        if (failure.details?.recovery) recoveryState[1](function (current) { var next = [Object.assign({ at: Date.now() }, failure.details.recovery)].concat(current).slice(0, 20)
          writeWorkbenchStorage('recovery:' + repo.root, next); return next })
        return run('status', { root: repo.root, force: true }, { silent: true, silentError: true }).then(function (value) {
          if (!active()) throw failure
          setStatus(value)
          if (value.operation || (value.files || []).some(function (file) { return file.kind === 'unmerged' })) {
            workbenchRequestState[1](null); setTab('changes'); setSelection(null); setError(t('wb.conflict'))
          }
          throw failure
        })
      }).finally(function () {
        if (!active()) return
        pendingWriteRef.current = false; setWriteMethod(null); afterWrite()
        setWindowState({ refreshToken: getWindowState().refreshToken + 1 })
      })
  }
  var branchApi = {
    t: t, busy: busy > 0 || !!status?.operation, current: status?.branch?.head,
    workflow: openWorkbench,
    openWorktree: function (path) { openWorktree(path).catch(function (error) { setError(error.message) }) },
    history: function (branch, direction) {
      showRefHistory(direction === 'outgoing' ? branch.ref + '..HEAD' : direction ? 'HEAD..' + branch.ref : branch.ref); setQuery('')
    },
    compare: function (branch) { openComparison(branch.ref) },
    copy: function (text) { navigator.clipboard.writeText(text).then(function () { setToast({ seq: Date.now(), text: t('diff.copied') }) }).catch(function () { setError(t('diff.copyFailed')) }) },
  }
  var openBranchMenu = function (event, branch) {
    event.preventDefault(); event.stopPropagation?.()
    var rect = event.currentTarget?.getBoundingClientRect?.()
    setContextMenu({ x: rect?.left || event.clientX || 0, y: rect?.bottom || event.clientY || 0,
      items: branch.folder && branch.remoteName ? [{ id: 'pruneRemote', label: t('wb.pruneRemote'), command: 'fetch', hint: t('wb.pruneRemoteHint'), disabled: branchApi.busy,
        run: function () { performWrite('fetch', { remote: branch.remoteName, prune: true }, { after: afterWrite, successText: t('wb.remotePruned', { name: branch.remoteName }) }) } }]
        : branch.folder ? [{ id: 'new', label: t('wb.createBranch'), command: 'branch / checkout', disabled: branchApi.busy,
        run: function () { openWorkbench('createBranch', null, { prefix: branch.prefix }) } }]
        : workbenchBranchItems(branch, Object.assign({}, branchApi, { favorite: function () {
          var key = 'favorites:' + repo.root, value = readWorkbenchStorage(key, [])
          value = value.includes(branch.ref) ? value.filter(function (ref) { return ref !== branch.ref }) : value.concat(branch.ref)
          writeWorkbenchStorage(key, value); setGraphConfig(function (config) { return Object.assign({}, config) })
        } })) })
  }
  /**
   * Write one tag operation and refresh what it can have changed.
   *
   * `performWrite` owns the lock, the progress banner and the toast, so this
   * only goes through it and then refreshes the graph's refs plus the header.
   * `afterWrite` is the ONE completion path for a ref change: it reloads status
   * and bumps the refresh token, which is what makes the sidebar show the new
   * tag without a manual reload.
   */
  var tagWrite = function (method, parameters, label) {
    return performWrite(method, parameters, {
      confirm: method === 'deleteTag' && parameters.remote === true ? true : undefined,
      successText: label,
      after: afterWrite,
    })
  }

  /** Run a tag action from the row's hover buttons. */
  var runTagAction = function (action, tag) {
    var ref = tag.ref, name = tag.name, commit = tag.commitSha || tag.sha
    if (action === 'copy') { branchApi.copy(commit); return }
    if (action === 'checkout') {
      // A tag is a commit, not a branch: this detaches HEAD, which the dialog
      // spells out. `createBranch` is the safe neighbour in the same menu.
      setConfirmRequest({ title: t('wb.checkoutDetached'), message: t('confirm.detachedTag', { name: name }),
        label: t('wb.checkoutDetached'), danger: false,
        onConfirm: function () { tagWrite('checkout', { ref, detached: true }, t('wb.checkoutDetached') + ' · ' + t('action.ok')) },
      })
      return
    }
    if (action === 'createBranch') { openWorkbench('createBranch', tag); return }
    if (action === 'delete') {
      // Local deletion only removes this checkout's ref, but it is still the
      // destructive half of the pair, so it is always confirmed.
      setConfirmRequest({ title: t('action.deleteTag'), message: t('confirm.deleteTag', { name: name }),
        label: t('action.deleteTag'), danger: true,
        onConfirm: function () {
          setGraphConfig(function (value) { return value.selected === ref ? Object.assign({}, value, { selected: '', scope: 'all' }) : value })
          tagWrite('deleteTag', { name }, t('action.deleteTag') + ' · ' + t('action.ok'))
        },
      })
    }
  }

  /** Rename / push / move need a value, so they ask for it in a prompt. */
  var runTagPrompt = function (action, tag) {
    var name = tag.name, commit = tag.commitSha || tag.sha
    if (action === 'rename') {
      setPromptRequest({ title: t('wb.tagRename'), awaitSubmit: false,
        fields: [{ key: 'name', label: t('wb.tagName'), value: name }],
        submit: function (values) {
          var next = String(values.name || '').trim()
          if (next === '' || next === name) return
          // Replacing an existing name is a deliberate act: `force` is only
          // sent after the user was told the name is taken.
          var clash = (refs?.tags || []).some(function (entry) { return entry.name === next })
          var send = function (force) { tagWrite('renameTag', { from: name, to: next, force: force }, t('wb.tagRename') + ' · ' + t('action.ok')) }
          if (!clash) { send(false); return }
          setConfirmRequest({ title: t('wb.tagNameConflict'), message: t('wb.tagNameConflict'), label: t('wb.tagRename'), danger: true,
            onConfirm: function () { send(true) } })
        },
      })
      return
    }
    if (action === 'push') {
      var remotes = remoteList || []
      var send = function (remote) { tagWrite('pushTag', { name: name, remote: remote }, t('wb.tagPush') + ' · ' + t('action.ok')) }
      if (remotes.length === 1) { send(remotes[0].name); return }
      if (remotes.length === 0) { setError(t('publish.noRemote')); return }
      setPromptRequest({ title: t('wb.tagPush'), awaitSubmit: false,
        fields: [{ key: 'remote', label: t('label.remote'), options: remotes.map(function (remote) { return { value: remote.name, label: remote.name } }) }],
        submit: function (values) { if (values.remote) send(values.remote) },
      })
      return
    }
    if (action === 'move') {
      // Only commits already on screen are offered: the tag moves to something
      // the user is looking at, not to a sha they typed in.
      var candidates = (commits || []).slice(0, 60).concat((graph?.rows || []).slice(0, 60))
      var seen = [], unique = candidates.filter(function (entry) {
        if (!entry.sha || seen.indexOf(entry.sha) !== -1) return false
        seen.push(entry.sha); return true
      })
      if (unique.length === 0) { setError(t('wb.tagMoveHint')); return }
      setPromptRequest({ title: t('wb.tagMoveTo', { sha: name }), awaitSubmit: false,
        fields: [{ key: 'sha', label: t('wb.tagTarget'), options: unique.map(function (entry) {
          return { value: entry.sha, label: entry.shortSha || entry.sha.slice(0, 7) + ' · ' + (entry.subject || '') }
        }) }],
        submit: function (values) { if (values.sha) tagWrite('moveTag', { name: name, ref: values.sha, message: '' }, t('wb.tagMoveTo', { sha: name }) + ' · ' + t('action.ok')) },
      })
    }
  }

  var openTagMenu = function (event, tag) {
    event.preventDefault(); event.stopPropagation?.()
    var rect = event.currentTarget?.getBoundingClientRect?.()
    var ref = tag.ref, name = tag.name, commit = tag.commitSha || tag.sha
    var item = function (id, label, run, extra) {
      return Object.assign({ id: id, label: label, disabled: branchApi.busy === true, run: run }, extra || {})
    }
    setContextMenu({ x: rect?.left || event.clientX || 0, y: rect?.bottom || event.clientY || 0, items: [
      item('history', t('wb.history'), function () { showRefHistory(ref); setQuery('') }),
      item('compare', t('wb.compare'), function () { openComparison(commit) }),
      { separator: true },
      item('checkout', t('wb.checkoutDetached'), function () { runTagAction('checkout', tag) }),
      item('createBranch', t('wb.createBranch'), function () { runTagAction('createBranch', tag) }),
      { separator: true },
      item('rename', t('wb.tagRename'), function () { runTagPrompt('rename', tag) }),
      item('push', t('wb.tagPush'), function () { runTagPrompt('push', tag) }),
      item('move', t('wb.tagMoveTo', { sha: name }), function () { runTagPrompt('move', tag) }, { hint: t('wb.tagMoveHint') }),
      { separator: true },
      item('copy', t('action.copySha'), function () { branchApi.copy(commit) }),
      item('copyRef', t('wb.copy'), function () { branchApi.copy(ref) }),
      { separator: true },
      item('delete', t('action.deleteTag'), function () { runTagAction('delete', tag) }, { danger: true }),
      item('deleteRemote', t('wb.deleteRemoteTag'), function () {
        var remote = (remoteList || []).length === 1 ? remoteList[0].name : undefined
        if (remote === undefined) { setError(t('publish.noRemote')); return }
        setConfirmRequest({ title: t('wb.deleteRemoteTag'), message: t('confirm.deleteRemoteTag', { name: name, remote: remote }),
          label: t('wb.deleteRemoteTag'), danger: true,
          onConfirm: function () { tagWrite('deleteTag', { name: name, remote: true, remoteName: remote }, t('wb.deleteRemoteTag') + ' · ' + t('action.ok')) } })
      }, { danger: true }),
    ] })
  }

  var openCommitMenu = function (event, sha) {
    var rect = event.currentTarget?.getBoundingClientRect?.()
    // Which commits are unpushed decides whether rewriting is even offered.
    // Both sources are consulted because this menu is reached from the history
    // list AND the graph, and neither view is guaranteed to have loaded the
    // other's data.
    var publishedUniverse = (commits || []).concat((graph && graph.rows) || [])
    var unpublishedShas = []
    for (var i = 0; i < publishedUniverse.length; i++) {
      var entry = publishedUniverse[i]
      if (entry.unpublished === true && unpublishedShas.indexOf(entry.sha) === -1) unpublishedShas.push(entry.sha)
    }
    var rewrite = {
      canReword: unpublishedShas.indexOf(sha) !== -1,
      // Only the reword payload is built here. Combining is driven by the tick
      // column, which knows the whole selection; a per-commit menu cannot.
      run: function (mode, payload) { setContextMenu(null); rewriteRequestState[1](Object.assign({ mode: mode }, payload)) },
    }
    var api = { t: t, workflow: openWorkbench, copy: branchApi.copy, busy: branchApi.busy, detached: !!status?.branch?.detached,
      head: status?.branch?.oid, compare: function () { openComparison(sha) }, rewrite: rewrite, unpublished: unpublishedShas,
      // Reordering and dropping are a RANGE operation, so the entry point is
      // "everything since here" rather than another per-commit verb. The base is the
      // commit itself, which is then replayed unchanged — including it would offer to
      // rewrite the commit the user clicked, which is almost never the intent of
      // "start from here".
      rebase: function () { openRangeEditor(sha) } }
    var context = workbenchContextRef.current
    setContextMenu({ sha: sha, x: rect?.left || event.clientX || 0, y: rect?.bottom || event.clientY || 0,
      items: workbenchCommitItems(sha, api) })
    run('commit', { root: repo.root, sha: sha }, { silent: true, silentError: true }).then(function (commit) {
      if (context !== workbenchContextRef.current) return
      api.commit = commit
      setContextMenu(function (current) { return current?.sha === sha ? Object.assign({}, current, { items: workbenchCommitItems(sha, api) }) : current })
    }).catch(function () {})
  }

  /**
   * Open the range editor, with the commit the user right-clicked as the BASE.
   *
   * The commits in `props.commits` are the same list the sidebar shows, so the editor
   * opens with subjects instead of paying a second round trip; the Host re-reads the
   * range anyway and refuses a plan that does not match it.
   *
   * "Published" is counted from that list too. It is a hint for the warning, never a
   * permission decision: the Host re-checks publication against the remote refs before
   * moving anything.
   */
  var openRangeEditor = React.useCallback(function (sha) {
    if (repo === null || typeof sha !== 'string') return
    setContextMenu(null)
    var index = (commits || []).findIndex(function (commit) { return commit.sha === sha })
    if (index < 0) { setError(t('rebase.emptyPlan')); return }
    // The clicked commit is the BASE, so it is NOT part of the range: it stays exactly
    // as it is and everything above it is replayed onto it. Including it would offer to
    // rewrite the commit the user pointed at, which is almost never what "start from
    // here" means — and the Host refuses a plan whose base is inside the range anyway.
    //
    // `commits` is newest-first, so `slice(0, index)` is everything strictly newer.
    // Reversing gives the editor's oldest-first order.
    var range = commits.slice(0, index).reverse()
    if (range.length === 0) { setError(t('rebase.emptyPlan')); return }
    var published = range.filter(function (commit) { return commit.unpublished !== true }).length
    rebaseRequestState[1]({
      base: sha,
      published: published,
      commits: range.map(function (commit) {
        return {
          sha: commit.sha,
          shortSha: commit.shortSha || String(commit.sha).slice(0, 8),
          subject: commit.subject,
        }
      }),
    })
  }, [repo, commits, t])

  var showFileHistory = function (path, ref) {
    return navigate(function () {
      fileRequestRef.current++
      setHistoryPath(path); setHistoryRef(ref || 'HEAD'); setHistoryLimit(60); setQuery('')
      // File history starts unfiltered for the same reason a ref does: the
      // filters describe the previous query, not this file.
      setHistoryFilters({ author: '', range: '', merges: 'all' })
      setSelection(null); setCommitDetail(null); setDiff(null); setFileView(null)
      historyRetryState[1](function (value) { return value + 1 }); setTab('history')
    })
  }
  var showHistoryFileMenu = function (event, file, ref) {
    event.preventDefault(); event.stopPropagation?.()
    setContextMenu({ x: event.clientX || 0, y: event.clientY || 0, items: [
      { id: 'history', label: t('action.fileHistory'), command: 'log', disabled: file.kind === 'untracked',
        run: function () { showFileHistory(file.path, ref) } },
      { id: 'copy-path', label: t('action.copyPath'), run: function () { branchApi.copy(file.path) } },
    ] })
  }
  var showFileMenu = function (event, file, section) {
    var extras = Array.isArray(section) ? section : []
    if (extras.length) section = 'working'
    event.preventDefault()
    event.stopPropagation?.()
    var staged = extras.length ? isStaged(file) && !isUnstaged(file) : section ? section === 'staged' : !isUnstaged(file)
    section = section || (staged ? 'staged' : 'unstaged')
    var items = [
      ...(file.nestedRepository ? [{ id: 'open-nested-repository', label: t('nested.open'), disabled: busy > 0,
        run: function () { openNestedRepository(file, props.sessionId) } }] : []),
      { id: 'changes', label: t('action.openChanges'), run: function () { navigate(function () { openChangedFile(file, 'diff', section); setTab('changes') }) } },
      { id: 'file', label: t('action.openFile'), run: function () { navigate(function () { openChangedFile(file, 'content', section); setTab('changes') }) } },
      { id: 'lfs-track', label: t(file.lfs ? 'lfs.manageRules' : 'lfs.track'), command: file.lfs ? null : 'lfs track --filename', disabled: busy > 0,
        run: function () { if (file.lfs) { setTab('settings'); setSettingsSection('lfs') } else performWrite('lfsTrack', { pattern: file.path, literal: true }, { after: afterWrite }) } },
      { id: 'lfs-pull', label: t('lfs.pull'), command: 'lfs pull', disabled: busy > 0 || !file.lfs || !remoteList.length,
        run: function () {
          if (remoteList.length === 1) performWrite('lfsTransfer', { action: 'pull', remote: remoteList[0].name, path: file.path }, { after: afterWrite })
          else { setTab('settings'); setSettingsSection('lfs') }
        } },
      { id: 'head', label: t('action.openHead'), disabled: file.kind === 'untracked',
        run: function () { navigate(function () { openChangedFile(file, 'head', section); setTab('changes') }) } },
      { separator: true },
      { id: 'history', label: t('action.fileHistory'), disabled: file.kind === 'untracked',
        run: function () { showFileHistory(file.path) } },
      { separator: true },
      { id: 'stage', disabled: busy > 0, label: staged ? t('action.unstage') : t('action.stage'),
        run: function () { performWrite(staged ? 'unstage' : 'stage', { paths: [file.path] }, { after: afterWrite }) } },
      { id: 'discard', label: t('action.discard'), danger: true, disabled: busy > 0 || staged,
        run: function () { setDiscardTarget(file, {
          t: t, requestConfirm: function (message, onConfirm) { setConfirmRequest({ message: message, onConfirm: onConfirm }) },
          onWrite: performWrite, afterWrite: afterWrite,
        }) } },
      { id: 'stash', label: t('action.stashFile'), disabled: busy > 0,
        run: function () { performWrite('stashPush', {
          paths: [file.path], includeUntracked: file.kind === 'untracked',
        }, { after: afterWrite }) } },
      externalEditorItem(repo.root, file, t, event, run, setError),
      { id: 'ignore-local', label: t('action.ignoreLocal'), disabled: busy > 0 || file.kind !== 'untracked', run: function () { performWrite('ignoreLocalPath', { path: file.path }, { after: afterWrite }) } },
      { id: 'ignore', label: t('action.ignoreFile'), disabled: busy > 0 || file.kind !== 'untracked',
        run: function () { performWrite('ignorePath', { path: file.path }, { after: afterWrite }) } },
      { separator: true },
      { id: 'copy-patch', label: t('action.copyPatch'), disabled: file.kind === 'untracked',
        run: function () {
          // "Copy patch" deliberately does NOT apply the review switches: a patch meant
          // for `git apply` has to be the real one, not one filtered for reading.
          run('diff', { root: repo.root, staged: staged, path: file.path }, { silentError: true })
            .then(function (value) { return navigator.clipboard.writeText(value.text || '') })
            .catch(function (failure) { setError(t('error.action', { message: failure.message })) })
        } },
      { id: 'copy-path', label: t('action.copyPath'),
        run: function () { navigator.clipboard.writeText(file.path).catch(function () {}) } },
    ]
    var commands = {
      changes: file.kind === 'untracked' ? null : 'diff',
      file: staged ? 'show' : null, head: 'show', history: 'log',
      stage: staged ? 'reset' : 'add',
      discard: file.kind === 'untracked' ? 'clean' : 'restore',
      stash: 'stash push', 'copy-patch': 'diff',
      'lfs-track': file.lfs ? null : 'lfs track --filename', 'lfs-pull': 'lfs pull',
    }
    items.forEach(function (item) { if (!item.separator) item.command = commands[item.id] })
    if (extras.length) items = extras.concat([{ separator: true }], items)
    setContextMenu({ x: event.clientX || 0, y: event.clientY || 0, items: items })
  }

  // Resolved once per render rather than inside the click handler. Both forms
  // capture the same `status` — a closure over a render value does not go stale
  // — so this is about one evaluation instead of a per-click closure, not about
  // correctness. The button's disabled state and the payload therefore always
  // describe the same branch.
  var forcePushTarget = currentForcePushTarget(status?.branch, remoteList)
  var header = h('div', { className: 'dshgit-titlebar', key: 'bar',
    'data-draggable': !!props.onDragStart && !props.maximized,
    onPointerDown: props.onDragStart,
  }, [
    h('span', { key: 'brand', className: 'dshgit-brand' }, [
      h(IconGit, { key: 'i', size: 16 }),
      h('span', { key: 't' }, t('panel.title')),
    ]),
    // Repository identity as a breadcrumb. The switcher replaces the plain
    // path when there is more than one repository, because choosing between
    // them is then a real task rather than a label.
    knownRepos.length > 1 && repo !== null
      ? h(ComboBox, {
          key: 'repo',
          t: t,
          // The repository list is a list of PATHS: filtering by a path
          // fragment is how you find the right one once a profile has a
          // dozen checkouts, and a native select cannot be typed into.
          className: 'dshgit-repo-combo',
          style: { width: 'auto', maxWidth: '280px' },
          value: repo.root,
          placeholder: baseName(repo.root),
          // Show the basename (that is what identifies a checkout) but filter
          // on the full path as well, so either form finds it.
          options: knownRepos.map(function (entry) {
            return { value: entry.root, label: baseName(entry.root), group: dirName(entry.root) }
          }),
          onChange: function (value) {
            var chosen = null
            for (var i = 0; i < knownRepos.length; i++) {
              if (knownRepos[i].root === value) chosen = knownRepos[i]
            }
            if (chosen !== null) {
              navigate(function () { setRepo(chosen); setStatus(null); loadRepo(chosen, { force: true }) })
            }
          },
        })
      : repo !== null
        ? h('span', { key: 'root', className: 'dshgit-crumbs', title: repo.root }, [
            // The whole path stays in the text (so it is still selectable and
            // searchable), but CSS lets it shrink with an ellipsis before it
            // can push the sync controls off the row.
            h('span', { key: 'n', className: 'dshgit-crumb-name' }, repo.root),
          ])
        : null,
    // Branch stays in the title bar: it is the identity of what this
    // workbench is showing, like the repository it sits beside. Divergence
    // does NOT — that is sync state, and it belongs with the other sync facts
    // in the status bar. Showing it in both places was duplication that made
    // the title bar noisier for no extra information.
    status !== null && status.branch !== null
      ? h('span', { key: 'branch', className: 'dshgit-crumb-strong' }, status.branch.head || '?')
      : null,
    h('span', { key: 'spacer', className: 'dshgit-spacer' }),
    // Remote actions. Grouped and always visible so the common loop
    // (fetch → review → commit → push) needs no menu hunting.
    repo !== null
      ? h('div', { key: 'tools', className: 'dshgit-title-tools', role: 'group', 'aria-label': 'Git' }, [
          h('button', {
            key: 'fetch', type: 'button', className: 'dshgit-winbtn', title: autoFetchStatus?.error ? t('sync.autoFetchFailed', { message: autoFetchStatus.error }) : t('action.fetch'),
            style: autoFetchStatus?.error ? { color: 'var(--dshgit-warning-text)' } : undefined,
            disabled: busy > 0, 'aria-busy': writeMethod === 'fetch',
            'aria-label': t('action.fetch'),
            onClick: function () {
              performWrite('fetch', { prune: true }, { after: afterWrite })
            },
          }, writeMethod === 'fetch' ? h(Spinner, { className: 'dshgit-spinner', 'aria-hidden': true }) : h(IconBranchSync, { kind: 'fetch', size: 16 })),
          h('button', {
            key: 'pull', type: 'button', className: 'dshgit-winbtn', title: t('action.pull'), 'aria-label': t('action.pull'),
            disabled: busy > 0, 'aria-busy': writeMethod === 'pull',
            onClick: function () { performWrite('pull', {}, { after: afterWrite }) },
          }, writeMethod === 'pull' ? h(Spinner, { className: 'dshgit-spinner', 'aria-hidden': true }) : h(IconBranchSync, { kind: 'pull', size: 16 })),
          h('button', {
            key: 'push', type: 'button', className: 'dshgit-winbtn', title: t('action.push') + ((tracking?.ahead || status?.branch?.ahead || 0) > 0 ? '\n' + t('state.readyPush', { count: tracking?.ahead || status?.branch?.ahead }) : ''), 'aria-label': t('action.push'), 'data-push-pending': (tracking?.ahead || status?.branch?.ahead || 0) > 0,
            disabled: busy > 0, 'aria-busy': writeMethod === 'push',
            onClick: function () { performWrite('push', {}, { after: afterWrite }) },
          }, writeMethod === 'push' ? h(Spinner, { className: 'dshgit-spinner', 'aria-hidden': true }) : h(IconBranchSync, { kind: 'push', size: 16 })),
          // Force push sits beside the ordinary one and shares its enable
          // condition: a branch with no upstream has nothing to overwrite, and
          // the tooltip says so rather than leaving a mystery grey button.
          // It is ONLY ever `--force-with-lease`; there is no bare `--force`
          // anywhere in this plugin (see lib/git/write.js).
          h('button', {
            key: 'push-force', type: 'button', className: 'dshgit-winbtn dshgit-winbtn-danger',
            title: forcePushTarget === null ? t('wb.pushForceNeedsUpstream') : t('action.pushForceLease') + '\n' + t('wb.pushForceHint'),
            'aria-label': t('action.pushForceLease'), 'data-force-push': forcePushTarget === null ? 'unavailable' : 'available',
            disabled: busy > 0 || forcePushTarget === null,
            onClick: function () {
              if (forcePushTarget === null || busy > 0) return
              setConfirmRequest({ title: t('action.pushForceLease'), message: t('confirm.pushForceLease'),
                label: t('action.pushForceLease'), danger: true,
                onConfirm: function () { performWrite('push', forcePushTarget, { confirm: true, after: afterWrite }) } })
            },
          }, h(IconBranchSync, { kind: 'force', size: 16 })),
          h('button', { key: 'refresh', type: 'button', className: 'dshgit-winbtn', disabled: busy > 0,
            onClick: function () { refresh({ force: true }) }, title: t('action.refresh'), 'aria-label': t('action.refresh'),
          }, h(IconRefresh, { size: 16 })),
        ])
      : null,
    // Window controls. They live on this row (not in a separate window
    // header) because the title bar is already the window's identity strip —
    // a second header above it would be a strip of pure chrome.
    props.onMinimize || props.onMaximize || props.onClose ? h('div', { key: 'window', className: 'dshgit-window-controls', role: 'group', 'aria-label': t('panel.title') }, [
    props.onMinimize === undefined ? null : h('button', {
      key: 'min', type: 'button', className: 'dshgit-winbtn',
      title: t('window.minimize'), 'aria-label': t('window.minimize'),
      onClick: props.onMinimize,
    }, svg({ size: 16 }, h('path', { d: 'M3 8h10', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))),
    props.onMaximize === undefined ? null : h('button', {
      key: 'max', type: 'button', className: 'dshgit-winbtn',
      title: t(props.maximized ? 'window.restore' : 'window.maximize'),
      'aria-label': t(props.maximized ? 'window.restore' : 'window.maximize'),
      'aria-pressed': props.maximized === true,
      onClick: props.onMaximize,
    }, svg({ size: 16 }, props.maximized
      ? h('path', { d: 'M5 5V3h8v8h-2M3 5h8v8H3z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' })
      : h('rect', { x: 3, y: 3, width: 10, height: 10, rx: 1, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3 }))),
    props.onClose === undefined ? null : h('button', {
      key: 'close', type: 'button', className: 'dshgit-winbtn dshgit-window-close',
      title: t('window.close'), 'aria-label': t('window.close'),
      onClick: props.onClose,
    }, h(IconClose, { size: 16 })),
    ]) : null,
  ])

  // Repository facts that are always true and never actionable, parked at the
  // bottom where they cannot push the actions off the title bar.
  var statusbar = h(StatusBar, {
    key: 'status',
    t: t,
    status: status,
    repoMeta: repoMeta,
    busy: busy > 0,
    // The resolved git executable is the one fact that explains a broken
    // repository read, so it belongs somewhere always visible.
    gitVersion: gitPath,
  })

  // Settings remain accessible before a repository or Git is available.
  if (repo === null && tab !== 'settings') {
    return h('div', { className: 'dshgit' }, [
      header,
      h('div', { key: 'body', className: 'dshgit-setup' },
        h('div', { className: 'dshgit-setup-card' }, [
          h('div', { key: 'icon', className: 'dshgit-setup-icon', 'aria-hidden': true }, h(IconGit, { size: 28 })),
          h('div', { key: 'title', className: 'dshgit-setup-title' }, t('state.repoSetup')),
          h('div', { key: 'hint', className: 'dshgit-setup-hint', role: discovering ? 'status' : undefined },
            discovering ? t('state.loading') : gitMissing ? (error || t('state.noGit')) : t('state.noRepo')),
          directory !== null ? h('div', { key: 'path', className: 'dshgit-setup-path', title: directory }, directory) : null,
          error !== null && !gitMissing ? h('div', { key: 'error', className: 'dshgit-setup-error', role: 'alert' }, error) : null,
          h('div', { key: 'actions', className: 'dshgit-setup-actions' }, [
            !discovering ? h('button', { key: 'retry', type: 'button', className: 'dshgit-btn', disabled: busy > 0, onClick: function () { setError(null); refresh({ force: true }) } }, t('action.retryRead')) : null,
            !discovering && !gitMissing && canInitialize ? h('button', {
              key: 'init', type: 'button', className: 'dshgit-btn dshgit-btn-primary',
              disabled: busy > 0, title: 'git init', 'data-repo-action': 'init',
              onClick: function () {
                if (busy > 0) return
                setError(null)
                run('initRepository', {}).then(function () { refresh({ force: true }) }).catch(function () {})
              },
            }, [busy > 0 ? h(Spinner, { key: 'busy', className: 'dshgit-spinner', 'aria-hidden': true }) : null,
              h('span', { key: 'label' }, t('action.initRepository'))]) : null,
            h('button', { key: 'settings', type: 'button', className: 'dshgit-btn',
              'data-repo-action': 'settings', onClick: function () { setTab('settings') },
            }, t('tab.settings')),
          ]),
        ])),
      statusbar,
    ])
  }

  /* -------------------------- layout -------------------------- */

  // Every module renders through ONE skeleton — activity bar, sidebar,
  // editor — so the spatial model never changes when the user switches.
  // Previously only "changes" had a sidebar and the other five modules were
  // full-width single-column panels, which meant re-learning where things
  // were on every switch.
  var sidebar = null
  var editor = null
  var editorHead = null

  if (tab === 'settings') {
    sidebar = h(SettingsNav, {
      key: 'nav',
      section: settingsSection,
      onSelect: setSettingsSection,
      t: t,
    })
    editor = h(SettingsTab, {
      key: 'settings',
      run: run,
      gitPath: gitPath,
      repo: repo,
      section: settingsSection,
      onBusy: function (active) { setBusy(function (count) { return Math.max(0, count + (active ? 1 : -1)) }) },
      onChanged: function () { refresh({ force: true }) },
      onToast: function (text, tone) { setToast({ seq: Date.now(), text: text, tone: tone }) },
      t: t,
    })
  } else if (tab === 'worktrees') {
    var manageWorktree = function (action, tree) { navigate(function () { manageWorktreeState[1]({ action: action, tree: tree, id: Date.now() }) }) }
    sidebar = h(WorktreesSidebar, { root: repo.root, model: worktreeModel, busy: busy > 0, t: t,
      onOpenGit: openWorktree, onOpenWorkspace: worktreeWorkspace() ? openWorktreeWorkspace : null,
      onManage: manageWorktree,
      onSelect: function () { worktreeCompareState[1](null) },
      onCreate: function () { navigate(function () { createWorktreeState[1]({ id: Date.now() }) }) } })
    editor = worktreeCompareState[0]?.root === repo.root ? h(WorktreeComparison, {
      key: repo.root + ':compare:' + worktreeCompareState[0].to, repo: repo, trees: worktreeModel.trees, run: run, t: t,
      from: repo.root, to: worktreeCompareState[0].to, onBack: function () { worktreeCompareState[1](null) },
    }) : h(WorktreeDetails, { key: repo.root + ':' + worktreeModel.selected, root: repo.root,
      model: worktreeModel, busy: busy > 0, t: t, run: run, onOpen: openWorktree,
      onCompare: function (path) { worktreeCompareState[1]({ root: repo.root, to: path }) },
      onManage: manageWorktree,
      onHistory: function (head) { showRefHistory(head) },
      onRemove: function (tree) { return performWrite('removeWorktree', { directory: tree.path,
        expectedHead: tree.head, expectedBranch: tree.branch, confirm: true }, { propagate: true, after: afterWrite }) },
    })
  } else if (tab === 'stashes') {
    var selectedStash = (stashes || []).find(function (stash) { return (stash.sha || stash.ref) === selectedStashId }) || null
    sidebar = h(StashesSidebar, { stashes: stashes, error: stashError, selected: selectedStashId,
      canCreate: status !== null && (status.files || []).length > 0, busy: busy > 0,
      onCreate: createStash, onSelect: openStash, onRetry: afterWrite,
      onApply: applyStash, onDrop: dropStash, busyAction: stashAction, t: t })
    editor = h(StashDetails, { key: repo.root + ':' + (selectedStash === null ? 'empty' : selectedStash.sha || selectedStash.ref),
      stash: selectedStash, repo: repo, run: run, busy: busy > 0, onFileMenu: showHistoryFileMenu, t: t,
    })
  } else if (tab === 'compare') {
    var comparison = compareData[0]?.requestKey === JSON.stringify([repo.root, compareWith, compareTo, compareRetry[0]]) ? compareData[0] : null
    sidebar = h(CompareSidebar, {
      key: compareWith + ':' + compareTo,
      root: repo.root,
      files: comparison?.files || [], loading: !comparison && !compareError[0], error: compareError[0],
      selected: comparePath[0], onSelect: comparePath[1], t: t,
      onFileMenu: function (event, file) { showHistoryFileMenu(event, file, comparison?.to || compareTo) },
    })
    editor = h(CompareTab, {
      key: repo.root + ':' + compareWith + ':' + compareTo + ':' + compareRetry[0],
      repo: repo, run: run, from: compareWith, to: compareTo,
      data: comparison, error: compareError[0], history: compareHistory[0], selected: comparePath[0],
      onCompare: function (from, to) { setCompareWith(from); compareToState[1](to); compareRetry[1](function (value) { return value + 1 }) },
      onBack: function () { setTab(compareReturn.current) },
      onFileMenu: showHistoryFileMenu,
      refs: [].concat(refs?.branches || [], refs?.remotes || [], refs?.tags || []),
      t: t,
    })
  } else if (tab === 'output') {
    sidebar = h(OutputSidebar, {
      key: 'nav',
      entries: outputEntries,
      filter: outputFilter,
      onFilter: setOutputFilter,
      onRefresh: loadOutput,
      onClear: clearOutput,
      t: t,
    })
    editor = h(OutputList, {
      key: 'output',
      entries: outputEntries,
      filter: outputFilter,
      t: t,
    })
  } else if (tab === 'graph') {
    sidebar = h(WorkbenchBranchSidebar, { key: repo.root, root: repo.root, refs: refs, remotes: remoteList,
      status: status, worktrees: worktrees, selected: graphConfig.selected, busy: branchApi.busy,
      busyRef: branchSyncState[0] || workbenchRequest?.subject?.ref, busyAction: writeMethod, t: t,
      onSelect: function (branch) { navigate(function () { setSelection(null); setGraphConfig(function (value) { return Object.assign({}, value, { selected: branch.ref, scope: 'selected', limit: 200 }) }) }) },
      onWorkflow: openWorkbench, onMenu: openBranchMenu,
      onTagMenu: openTagMenu, onTagAction: runTagAction,
      refreshing: graphLoadingState[0], onRefresh: function () {
        var context = workbenchContextRef.current
        return loadRepo(repo, { force: true }).then(function () {
          if (workbenchContextRef.current !== context) return
          setGraphConfig(function (value) { return Object.assign({}, value, { refresh: value.refresh + 1 }) })
        })
      },
      onFetch: function (remote, prune) { openWorkbench('fetch', null, { remote: remote, prune: prune === true }) },
    })
    editor = h(WorkbenchGraph, { key: 'graph', graph: graph, refs: refs, config: graphConfig, loading: graphLoadingState[0], error: graphErrorState[0],
      onConfig: function (patch) { navigate(function () { if (patch.scope !== undefined || patch.selected !== undefined || patch.ordering !== undefined) setSelection(null); setGraphConfig(function (value) { return Object.assign({}, value, patch) }) }) },
      selection: selection, onOpenCommit: openCommit, onMenu: openCommitMenu,
      onCloseDetail: function () { setSelection(null) }, repo: repo, run: run,
      onFileMenu: showHistoryFileMenu,
      onFileRestore: function (sha, path) { openWorkbench('restoreRevision', { sha: sha, path: path }) },
      recovery: recoveryState[0][0], onRecovery: function () { undoOpenState[1](true) }, t: t })
  } else if (tab === 'history') {
    sidebar = h(HistorySidebar, {
      key: 'nav',
      commits: commits,
      selection: selection,
      query: query,
      setQuery: function (value) { setHistoryLimit(60); setQuery(value) },
      historyFilters: historyFilters,
      setHistoryFilters: function (next) { setHistoryLimit(60); setHistoryFilters(next) },
      historyPath: historyPath,
      historyRef: historyRef,
      onResetHistory: function () { showRefHistory('HEAD') },
      hasMore: commits.length >= historyLimit,
      loading: historyLoadingState[0], error: historyErrorState[0],
      onRetry: function () { historyRetryState[1](historyRetryState[0] + 1) },
      onLoadMore: function () { setHistoryLimit(historyLimit + 60) },
      clearHistoryPath: function () { setHistoryLimit(60); setHistoryPath('') },
      onOpenCommit: openCommit,
      onMenu: openCommitMenu,
      // Ticks for rewriting unpushed commits. An empty array is the resting
      // state — there is no mode to enter, so "no ticks" needs no null.
      selection2: rewriteSelectionState[0] || [],
      onTick: function (sha) {
        // The rule lives HERE, not only in the control's rendering. A tick
        // control that merely omits itself for pushed commits is a UI
        // convention any direct caller can bypass, and letting a pushed commit
        // into the selection would surface only as a refusal at the last step.
        var entry = (commits || []).filter(function (commit) { return commit.sha === sha })[0]
        if (!entry || entry.unpublished !== true) return
        rewriteSelectionState[1](function (current) {
          var list = current || []
          return list.indexOf(sha) === -1 ? list.concat(sha) : list.filter(function (item) { return item !== sha })
        })
      },
      // Used by "fill the gap": several SHAs at once, each still subject to
      // the same unpublished rule.
      onTickMany: function (shas) {
        rewriteSelectionState[1](function (current) {
          var list = (current || []).slice()
          ;(shas || []).forEach(function (sha) {
            var entry = (commits || []).filter(function (commit) { return commit.sha === sha })[0]
            if (entry && entry.unpublished === true && list.indexOf(sha) === -1) list.push(sha)
          })
          return list
        })
      },
      onClearSelection: function () { rewriteSelectionState[1]([]) },
      onClearFilter: function () { setHistoryLimit(60); setQuery(''); setHistoryPath(''); setHistoryFilters({ author: '', range: '', merges: 'all' }) },
      onRunRewrite: function (verdict) { rewriteRequestState[1]({ mode: verdict.action, shas: verdict.shas }) },
      // Picking is offered from the SAME tick column as rewriting, because the ticks are
      // one selection and the two actions are two answers to it.
      onPick: function (verdict) { pickRequestState[1]({ shas: verdict.shas }) },
      onUndoPoints: function () { undoOpenState[1](true) },
      t: t,
    })
    // Selecting a commit replaces the editor's content, so the diff for what
    // was just clicked appears where the click happened.
    editor = selection !== null && (selection.kind === 'commit' || selection.kind === 'revisionFile')
      ? h(HistoryCommitDetails, { key: repo.root + ':' + selection.sha, sha: selection.sha,
          initialPath: selection.kind === 'revisionFile' ? selection.path : historyPath,
          repo: repo, run: run, onMenu: openCommitMenu, onFileMenu: showHistoryFileMenu,
          onOpenBlameCommit: openCommit,
          onFileRestore: function (sha, path) { openWorkbench('restoreRevision', { sha: sha, path: path }) }, t: t })
      : h('div', { key: 'empty', className: 'dshgit-empty' }, t('state.noCommitSelected'))
  } else {
    // changes: the file list is the sidebar, the diff is the editor.
    sidebar = h(changelistModel.mode === 'lists' ? ChangelistPane : LeftPane, {
      key: 'nav',
      sessionId: props.sessionId,
      changelists: changelistModel,
      hideToolbar: true,
      prompt: function (spec) { setPromptRequest({ title: spec.title, fields: spec.fields, compact: spec.compact, submit: spec.onSubmit, awaitSubmit: true }) },
      fileMenu: showFileMenu,
      status: status,
      busy: busy > 0,
      selection: selection,
      onOpenFile: openChangedFile,
      onFileContextMenu: showFileMenu,
      showMenu: function (event, items, options) {
        event.preventDefault(); event.stopPropagation?.()
        var rect = event.type === 'contextmenu' ? null : event.currentTarget?.getBoundingClientRect?.()
        setContextMenu({ x: rect ? rect.left : event.clientX || 0, y: rect ? rect.bottom : event.clientY || 0, items: items, compact: options?.compact === true })
      },
      onWrite: performWrite,
      afterWrite: afterWrite,
      requestConfirm: function (message, onConfirm) {
        setConfirmRequest({ message: message, onConfirm: onConfirm })
      },
      t: t,
    })
    editor = h(CenterPane, {
      key: 'center',
      previewStale: stalePreview[0]?.root === repo?.root && stalePreview[0]?.path === selection?.path,
      onPreviewRefresh: function () {
        if (selection?.kind !== 'file') return
        var file = (status?.files || []).find(function (file) { return file.path === selection.path }) || selection.file
        openChangedFile(file, selection.rev === 'HEAD' ? 'head' : fileDisplay, selection.section === 'working' ? 'working' : undefined, true)
      },
      changelists: changelistModel,
      tab: tab,
      repo: repo,
      status: status,
      tracking: tracking,
      diff: diff,
      imageDiff: imageDiff,
      fileView: fileView,
      fileDisplay: fileDisplay,
      setFileDisplay: setFileDisplay,
      revisionSide: revisionSide,
      viewRevisionSide: viewRevisionSide,
      onOpenRevisionFile: openRevisionFile,
      onFileMenu: function (event, file) {
        if (selection?.kind === 'file') showFileMenu(event, selection.file, selection.section)
        else showHistoryFileMenu(event, file, selection?.sha)
      },
      commitDetail: commitDetail,
      selection: selection,
      commits: commits,
      graph: graph,
      query: query,
      setQuery: setQuery,
      historyPath: historyPath,
      historyRef: historyRef,
      onResetHistory: function () { showRefHistory('HEAD') },
      historyLimit: historyLimit,
      loadMoreHistory: function () { setHistoryLimit(historyLimit + 60) },
      clearHistoryPath: function () { setHistoryPath('') },
      onOpenCommit: openCommit,
      onOpenFile: openChangedFile,
      clearSelection: function () { setSelection(null) },
      commitMessage: commitMessage,
      setCommitMessage: setCommitMessage,
      busy: busy > 0,
      busyMethod: writeMethod,
      onWrite: performWrite,
      afterWrite: afterWrite,
      aiNotice: aiNotice,
      requestConfirm: function (message, onConfirm) { setConfirmRequest({ message: message, onConfirm: onConfirm }) },
      setAiNotice: setAiNotice,
      run: run,
      t: t,
    })
  }

  // The module's own definition supplies its sidebar header. A module whose
  // sidebar has nothing to say hides the column instead of showing an empty
  // gutter, which reads as a failed load.
  var moduleDef = moduleById(tab)
  var hasSidebar = tab !== 'graph' || graph !== null

  var body = h('div', { key: 'body', className: 'dshgit-body' }, [
    h(ActivityBar, {
      key: 'activity',
      t: t,
      active: tab === 'compare' ? compareReturn.current : tab,
      changes: status === null ? 0 : (status.files || []).length,
      onSelect: setTab,
    }),
    hasSidebar
      ? h('div', { key: 'sidebar', className: 'dshgit-sidebar' }, [h(PaneResizeHandle, { key: 'resize', t: t }),
          h('div', { key: 'h', className: 'dshgit-sidebar-head' }, [
            tab === 'changes' ? h(ChangelistModeToolbar, { key: 'title', changelists: changelistModel, label: t(moduleDef.sidebarKey), t: t,
              busy: busy > 0 || changelistModel.loading,
              showMenu: function (event, items) { var rect = event.currentTarget.getBoundingClientRect(); setContextMenu({ x: rect.left, y: rect.bottom, items: items }) },
              onCreate: changelistModel.mode === 'lists' ? function () { setPromptRequest({ title: t('cl.create'), compact: true, fields: [
                { key: 'name', label: t('cl.name'), value: '' }, { key: 'makeActive', label: t('cl.active'), type: 'checkbox', value: false },
              ], awaitSubmit: true, submit: function (values) { return changelistModel.mutate({ action: 'create', name: values.name, makeActive: values.makeActive }) } }) } : undefined,
            }) : h('span', { key: 'title', style: { flex: 1 } }, t(moduleDef.sidebarKey)),
            tab === 'changes' ? h('button', { key: 'more', type: 'button', className: 'dshgit-iconbtn',
              title: t('menu.actions'), 'aria-label': t('menu.actions'), 'aria-haspopup': 'menu',
              onClick: function (event) {
                var rect = event.currentTarget.getBoundingClientRect()
                setContextMenu({ x: rect.left, y: rect.bottom, items: [
                  { id: 'undo', label: t('action.undoCommit'), disabled: busy > 0,
                    run: function () { openWorkbench('undoCommit', { sha: status?.branch?.oid }) } },
                ] })
              },
            }, h(IconMore, { size: 16 })) : null,
          ]),
          h('div', { key: 'b', className: 'dshgit-sidebar-body', 'data-file-scroll': true }, sidebar),
          tab === 'changes' && repo !== null ? h(CommitFormContainer, { key: 'composer', className: 'dshgit-sidebar-composer', t: t },
            h(CommitComposer, { message: commitMessage, setMessage: setCommitMessage,
              changelists: changelistModel,
              busy: busy > 0, busyMethod: writeMethod, status: status, tracking: tracking,
              onWrite: performWrite, afterWrite: afterWrite, run: run, repo: repo,
              aiNotice: aiNotice, setAiNotice: setAiNotice, sidebar: true, t: t })) : null,
        ])
      : null,
    h('div', { key: 'editor', className: 'dshgit-editor' }, [
      editorHead,
      h('div', { key: 'body', className: 'dshgit-editor-body', 'data-preview-revision': selection?.kind === 'revisionFile' ? selection.sha + ':' + revisionSide : selection?.rev || selection?.section || 'worktree' }, editor),
    ]),
  ])

  var overlay = []
  if (aiNotice) overlay.push(h(Toast, { key: 'ai-notice', seq: aiNotice, text: aiNotice, tone: 'warning', onDone: function () { setAiNotice(null) } }))
  if (backgroundJob[0]?.state === 'running' && error === null) overlay.push(h(OperationProgress, { key: 'progress', job: backgroundJob[0], t: t, onCancel: function () { run('operationCancel', { root: backgroundJob[0].root, id: backgroundJob[0].id }, { silent: true, silentError: true }).catch(function (failure) { setError(failure.message) }) } }))
  // The failure banner carries the FIX when the classifier knows one, which is
  // what turns a refused force push (`stale info`) from a dead end into
  // "Fetch, then look".
  //
  // Only actions THIS surface implements are offered. The classifier also names
  // `pull` / `publish` / `reconcile`, and those have their own flows with
  // divergence questions and publish dialogs; wiring the button to something
  // approximate would be worse than no button, so anything unknown is dropped
  // rather than routed to a handler that happens to exist.
  var errorOutcome = null
  if (error !== null) {
    var explainedError = explainFailure(error, null, t)
    var errorAction = explainedError.action !== null && ['fetch', 'auth'].includes(explainedError.action.id)
      ? explainedError.action
      : /authentication|permission denied|could not read username|publickey|user.name|user.email|author identity/i.test(error)
        ? { id: 'auth', label: t('auth.help') }
        : null
    // Same rule as the header's `fail`: when the plugin recognises the failure,
    // its plain-language line IS the summary and git's words move to the
    // disclosure. Showing both would state the same thing twice.
    errorOutcome = { id: 'operation-error', tone: 'error',
      summary: explainedError.hint === null ? error : explainedError.hint,
      hint: explainedError.hint, detail: explainedError.text, action: errorAction }
  }
  if (error !== null) overlay.push(h(ChipNotice, {
    key: 'err', t: t, outcome: errorOutcome,
    onDismiss: function () { setError(null) },
    onAction: function (action) {
      setError(null)
      if (action.id === 'fetch') { performWrite('fetch', { prune: true }, { after: afterWrite }); return }
      setTab('settings'); setSettingsSection(repo ? 'repository' : 'general')
    },
  }))
  if (toast !== null && error === null && backgroundJob[0]?.state !== 'running') {
    overlay.push(h(Toast, { key: 'toast', seq: toast.seq, text: toast.text, tone: toast.tone, placement: toast.placement, action: toast.action, busy: busy > 0, onDone: function () { setToast(null) } }))
  }
  if (confirmRequest !== null) {
    overlay.push(h(ConfirmBar, {
      key: 'confirm', centered: true, t: t,
      request: Object.assign({}, confirmRequest, { onConfirm: function (option) {
        var action = confirmRequest.onConfirm
        setConfirmRequest(null)
        action(option)
      } }),
      onCancel: function () { setConfirmRequest(null) },
    }))
  }

  if (promptRequest !== null) {
    overlay.push(h(PromptDialog, {
      key: 'prompt',
      spec: promptRequest,
      t: t,
      onClose: function () { setPromptRequest(null) },
    }))
  }

  if (remoteRequest[0] && repo) overlay.push(h(RemoteConfigDialog, {
    key: repo.root + ':' + remoteRequest[0].id, repo: repo, run: run, t: t, remotes: remoteList,
    initialPush: remoteRequest[0].push, branch: remoteRequest[0].branch || status?.branch?.head,
    onWrite: function (method, payload) { return performWrite(method, payload, { propagate: true }) },
    onSaved: function () { afterWrite(); setWindowState({ refreshToken: getWindowState().refreshToken + 1 }) },
    onClose: function () { remoteRequest[1](null) },
  }))

  if (manageWorktreeState[0] && repo) overlay.push(h(WorktreeManagementDialog, {
    key: repo.root + ':manage-worktree:' + manageWorktreeState[0].id, repo: repo, request: manageWorktreeState[0], t: t, run: run,
    onClose: function () { manageWorktreeState[1](null) },
    onWrite: async function (parameters) {
      var value = await performWrite('manageWorktree', parameters, { propagate: true, after: afterWrite })
      if (!value) throw new Error(t('state.loading'))
      var change = value.worktreeChange || { from: parameters.directory, to: parameters.destination }
      if (change.from && change.to) {
        moveWorktreeDraft(repo.commonDir || repo.root, change.from, change.to)
        try { moveWorktreePreferences(repo.commonDir || repo.root, change.from, change.to) }
        catch (failure) { setToast({ seq: Date.now(), text: t('wt.noteMigrationFailed') + ' ' + failure.message, tone: 'error' }) }
      }
      if (['move', 'repair', 'prune'].includes(parameters.action)) setKnownRepos(function (items) {
        return items.filter(function (item) { return item.root === repo.root })
      })
      if (change.to) worktreeModel.select(change.to)
      worktreeModel.refresh()
      setWindowState({ refreshToken: getWindowState().refreshToken + 1 })
      return value
    },
  }))
  if (createWorktreeState[0] && repo) overlay.push(h(CreateWorktreeDialog, {
    key: repo.root + ':worktree:' + createWorktreeState[0].id, repo: repo, refs: refs, worktrees: worktrees,
    subject: createWorktreeState[0].subject, t: t, run: run, onOpen: openWorktree,
    onClose: function () { createWorktreeState[1](null) },
    onCreate: function (parameters) { return performWrite('addWorktree', parameters, { propagate: true, after: afterWrite }).then(function (value) {
      if (!value) throw new Error(t('state.loading'))
      setWindowState({ refreshToken: getWindowState().refreshToken + 1 })
      return value
    }) },
  }))
  if (workbenchRequest !== null && repo !== null) overlay.push(h(WorkbenchDialog, {
    key: workbenchRequest.id, request: workbenchRequest, repo: repo, status: status, refs: refs, worktrees: worktrees,
    run: run, execute: executeWorkbench, t: t,
    onWorktreeOpen: openWorktree,
    onClose: function () { if (!pendingWriteRef.current) workbenchRequestState[1](null) },
  }))
  if (rewriteRequestState[0] !== null && repo !== null) overlay.push(h(RewriteDialog, {
    key: 'rewrite', repo: repo, request: rewriteRequestState[0], run: run, t: t,
    onClose: function () { rewriteRequestState[1](null) },
    onDone: function (value) {
      rewriteRequestState[1](null)
      // The ticks refer to SHAs that no longer exist, so the selection is
      // dropped rather than left pointing at rewritten commits. Exiting the
      // mode entirely is the honest outcome: there is nothing left to combine.
      rewriteSelectionState[1](null)
      setToast({ seq: Date.now(), text: value?.message || t('rewrite.done') })
      // The old SHAs no longer resolve, so every view derived from them has to
      // be refetched rather than patched in place.
      setSelection(null); setDiff(null); setCommitDetail(null)
      afterWrite()
      setWindowState({ refreshToken: getWindowState().refreshToken + 1 })
    },
  }))

  if (rebaseRequestState[0] !== null && repo !== null) overlay.push(h(RebaseDialog, {
    key: 'rebase', repo: repo, run: run, t: t,
    base: rebaseRequestState[0].base,
    commits: rebaseRequestState[0].commits,
    published: rebaseRequestState[0].published || 0,
    onClose: function () { rebaseRequestState[1](null) },
    onDone: function (value) {
      rebaseRequestState[1](null)
      // A stopped rebase is a RESULT, not a failure: the operation panel owns the way out
      // from here, and closing this dialog is what makes it reachable. Reporting "done"
      // would be a lie, so the tone says "you have a decision to make" and the reply's own
      // message says what happened.
      setToast({
        seq: Date.now(),
        text: value?.message || t('rebase.done'),
        tone: value?.stopped === true ? 'warning' : 'success',
      })
      // Commits the user asked for can vanish when git finds their change already
      // upstream; saying so is the difference between "expected" and "my commits
      // disappeared". Only entries the user did not drop are worth naming.
      var dropped = unexpectedDrops(value?.dropped, rebaseRequestState[0]?.commits)
      if (dropped.length > 0) setToast({ seq: Date.now() + 1, text: t('rebase.droppedNotice', { count: dropped.length }), tone: 'warning' })
      // The old SHAs no longer resolve, so every view derived from them has to be
      // refetched rather than patched in place.
      rewriteSelectionState[1](null)
      setSelection(null); setDiff(null); setCommitDetail(null)
      afterWrite()
      setWindowState({ refreshToken: getWindowState().refreshToken + 1 })
    },
  }))

  if (undoOpenState[0] && repo !== null) overlay.push(h(UndoDialog, {
    key: 'undo', repo: repo, run: run, t: t,
    onClose: function () { undoOpenState[1](false) },
    // A reset moved the branch, so everything derived from it is stale — including
    // the commit list this dialog was opened from.
    onRestored: function () { setSelection(null); setDiff(null); setCommitDetail(null); afterWrite() },
  }))

  if (pickRequestState[0] !== null && repo !== null) overlay.push(h(PickQueueDialog, {
    key: 'pick', repo: repo, run: run, t: t,
    shas: pickRequestState[0].shas,
    commits: commits,
    onClose: function () { pickRequestState[1](null) },
    onDone: function (value) {
      pickRequestState[1](null)
      // The ticks referred to commits that may now exist twice; keeping them selected
      // would invite picking the same change again.
      rewriteSelectionState[1](null)
      setToast({ seq: Date.now(), text: value?.message || t('pick.done') })
      setSelection(null); setDiff(null); setCommitDetail(null)
      afterWrite()
      setWindowState({ refreshToken: getWindowState().refreshToken + 1 })
    },
  }))

  overlay.push(h(FileContextMenu, { key: 'context', menu: contextMenu, onClose: function () { setContextMenu(null) } }))

  return h(Fragment, null, [h('div', { key: 'root', className: 'dshgit', 'data-preview-root': repo?.root || '' }, [header, body, statusbar])].concat(props.active === false ? [] : overlay))
}

export { GitApp }
