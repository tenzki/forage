import { recoverLocalAgentRuns } from './agent/localRunRecovery'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Editor } from '@tiptap/react'
import { DocumentCoordinator } from './editor/DocumentCoordinator'
import { documentEditor } from './editor/documentAccess'
import { WorkspaceStrip } from './workspace/WorkspaceStrip'
import { backgroundErrorHandler } from './lib/errors'
import { sidebarProjection } from './application/sidebarProjection'
import { invoke } from './native/invoke'
import { listen } from './native/events'
import { PaneActions } from './components/Workspace/PaneActions'
import { commandForKey, paneInputOwned, dispatchPaneCommand, paneCommands, type PaneCommand } from './workspace/commands'
import { OutlinePane } from './components/Workspace/OutlinePane'
import { WorkspaceController } from './workspace/WorkspaceController'
import { initialWorkspace, outlineTarget } from './workspace/workspaceState'
import { outlineEvents } from './editor/outlineEvents'
import { SlashMenu } from './components/Agent/SlashMenu'
import { SettingsPanel } from './components/Settings/SettingsPanel'
import { OutlinerSidebar, type SidebarStorageStatus } from './components/Outliner/OutlinerSidebar'
import { FormattingBubbleMenu } from './components/Outliner/FormattingBubbleMenu'
import { InternalLinkMenu } from './components/Outliner/InternalLinkMenu'
import { TrashPanel } from './components/Outliner/TrashPanel'
import { TasksPanel } from './components/Outliner/TasksPanel'
import { TagMenu } from './components/Outliner/TagMenu'
import { ActivitySidebar } from './components/Agent/ActivitySidebar'
import type { ActivityCall, ActivityNodeInfo } from './agent/activity'
import type { SkillCallGroup } from './agent/skillCalls'
import { conversationReply, recordReplacedOutput, steeredPrompt } from './agent/skillRuns'
import { SkillRunController } from './agent/SkillRunController'
import { skillExecution } from './agent/skillExecution'
import { takeAiOutput } from './agent/insertIntoEditor'
import { isExtensionSkill } from './agent/definitions'
import { LinkPeekPane } from './components/Outliner/LinkPeekPane'
import { pageResourceOwnedBy } from './components/Outliner/pagePeek'
import type { ActivityEvent } from './agent/activity'
import { applyActivityEvent, callsFromHistory } from './agent/activityCalls'
import { serverRunManager } from './agent/serverRunManager'
import { agentRunSignals } from './agent/agentRunSignals'
import type { captureDocumentEvent } from './editor/eventCapture'
import { HistoryRecorder } from './editor/HistoryRecorder'
import { createDomainEvents } from './persistence/domainEvents'
import { useSettingsStore } from './store/settingsStore'
import { useAppearance } from './appearance'
import type { JsonValue, OutlineShortcut, TrashEntry } from './types/tree'
import { newNodeId } from './types/tree'
import { findSystemNode } from '@forage/document'
import { currentBulletId, findBullet, focusFirstChildOrCreate, selectBullet } from './editor/outlineModel'
import { setZoom } from './editor/outlinerUi'
import { openOrCreateDailyNote } from './editor/dailyNotes'
import { OutlineSession } from './application/OutlineSession'
import { applyRemoteProjection } from './application/applyRemoteProjection'
import { applicationCommandForKey } from './application/commands'
import { HISTORY_COMMAND_EVENT, historyCommandFrom, routeHistoryCommand } from './application/historyCommand'
import { connectServerStream } from './sync/serverStream'
import { streamLiveness } from './sync/streamLiveness'
import type { SyncState } from './sync/syncEngine'
import { Button } from './components/ui/Button'
import { SystemAlertBanner } from './components/ui/SystemAlertBanner'
import { KeyboardShortcutsPanel } from './components/KeyboardShortcutsPanel'
import { useMotionPresence } from './components/ui/useMotionPresence'
import { useExtensionStore } from './store/extensionStore'
import { placeRetainedExtensionSkillResult } from './agent/extensionResultPlacement'
import { useOnboardingStore, eligibleForAutomaticSetup } from './onboarding/progress'
import { useOnboarding } from './onboarding/useOnboarding'
import { OnboardingShell } from './onboarding/OnboardingShell'

/** Delay before the link peek's page webview is created in the background. */

type View = 'outliner' | 'settings' | 'trash' | 'tasks'
const emptyWorkspace = initialWorkspace()
const emptyWorkspaceSnapshot = () => emptyWorkspace
const emptyWorkspaceSubscription = () => () => {}

function sidebarStorageStatus(
  kind: 'local' | 'server',
  backendLabel: string,
  syncState: SyncState,
  saveFailed: boolean,
): SidebarStorageStatus {
  const [state, tone]: [string, SidebarStorageStatus['tone']] = saveFailed
    ? ['not saved', 'error']
    : syncState.kind === 'syncing' || syncState.kind === 'connecting'
      ? ['syncing', 'busy']
      : syncState.kind === 'up-to-date'
        ? ['synced', 'ok']
        : syncState.kind === 'local-only' || kind === 'local'
          ? ['saved', 'ok']
          : syncState.kind === 'offline'
            ? ['offline', 'busy']
            : ['sync issue', 'error']
  return { location: kind, state, tone, description: `Storage backend: ${backendLabel}` }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default function App() {
  const settingsExit = useRef<((action?: () => void) => void) | null>(null)
  const leaveSettings = (action: () => void) => settingsExit.current ? settingsExit.current(action) : action()
  useAppearance()
  const [loaded, setLoaded] = useState(false)
  const [createdOutline, setCreatedOutline] = useState<boolean | null>(null)
  const [initialContent, setInitialContent] = useState<JsonValue | null>(null)
  const liveDoc = useRef<JsonValue | null>(null)
  const [trash, setTrash] = useState<TrashEntry[]>([])
  const [shortcuts, setShortcuts] = useState<OutlineShortcut[]>([])
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [view, setView] = useState<View>('outliner')
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const shortcutsPresence = useMotionPresence(shortcutsOpen, 150)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [outlineDocument, setOutlineDocument] = useState<DocumentCoordinator | null>(null)
  const canonicalEditor = outlineDocument?.editor ?? null
  const [workspace, setWorkspace] = useState<WorkspaceController | null>(null)
  const workspaceState = useSyncExternalStore(workspace?.subscribe ?? emptyWorkspaceSubscription, workspace?.getSnapshot ?? emptyWorkspaceSnapshot)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [viewError, setViewError] = useState<string | null>(null)
  const [agentError, setAgentError] = useState<string | null>(null)
  const visibleAgentError = useRef<string | null>(null)
  if (agentError) visibleAgentError.current = agentError
  const agentErrorPresence = useMotionPresence(Boolean(agentError), 250)
  const [activityCalls, setActivityCalls] = useState<ActivityCall[]>([])
  const [activitySidebarCollapsed, setActivitySidebarCollapsed] = useState(false)
  const loadSettings = useSettingsStore((state) => state.load)
  const refreshExtensions = useExtensionStore((state) => state.refresh)
  const [session] = useState(() => new OutlineSession())
  const sessionStatus = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const [history] = useState(() => new HistoryRecorder())
  const streamUnsupported = sessionStatus.streamSupported === false
  const initialHashWorkspace = useRef<WorkspaceController | null>(null)
  const handlePaneReady = useCallback(() => { if (workspace) setEditor(workspace.editor()) }, [workspace])
  useEffect(() => { if (workspace) setEditor(workspace.editor()) }, [workspace, workspaceState.activePaneId, workspaceState.lastOutlinePaneId])

  const handleActivity = useCallback((event: ActivityEvent) => {
    setActivityCalls((current) => applyActivityEvent(current, event))
  }, [])
  const activeEditor = useRef<Editor | null>(null)
  activeEditor.current = editor
  const [skillRuns] = useState(() => new SkillRunController({
    execute: (request, observers) => skillExecution.execute(request, observers),
    activeEditor: () => activeEditor.current,
    onError: setAgentError,
    onActivity: handleActivity,
    onBeforeServerRun: async () => {
      const synchronized = await session.synchronize()
      if (synchronized) return
      const state = session.getSnapshot().syncState
      const detail = 'message' in state ? state.message : `Synchronization stopped in state: ${state.kind}`
      throw new Error(`Could not sync this bullet before starting the agent. ${detail}`)
    },
    onAfterServerRun: async () => { await session.notifyRemoteChange() },
  }))
  const onboarding = useOnboarding(editor, session, handleActivity)
  const settingsLoaded = useSettingsStore((state) => state.isLoaded)
  const settingsLoadError = useSettingsStore((state) => state.error)
  const hadPriorSettings = useSettingsStore((state) => state.hadPriorSettings)
  useEffect(() => {
    if (!loaded || createdOutline === null || !settingsLoaded || settingsLoadError) return
    void useOnboardingStore.getState().initialize(eligibleForAutomaticSetup({ local: sessionStatus.storageBackend.kind === 'local', createdOutline, hadPriorSettings, settingsError: settingsLoadError }), session.context()?.outlineId).catch(backgroundErrorHandler('onboarding-initialize'))
  }, [loaded, createdOutline, settingsLoaded, settingsLoadError, hadPriorSettings, sessionStatus.storageBackend.kind, session])

  const openActivityNode = useCallback((nodeId: string, contextNodeId?: string) => {
    if (!editor) return
    setViewError(null)
    setView('outliner')
    setZoom(editor, contextNodeId ?? nodeId)
    selectBullet(editor, nodeId)
  }, [editor])

  const placeRetainedResult = useCallback(async (runId: string) => {
    if (!editor) return
    const targetNodeId = currentBulletId(editor)
    if (!targetNodeId) {
      setAgentError('Select a live bullet before placing the retained result.')
      return
    }
    try {
      const run = await session.agentRun(runId)
      if (!run) throw new Error('The retained extension result is no longer available.')
      const nodeIds = await placeRetainedExtensionSkillResult(editor, run, targetNodeId, session)
      await session.acknowledgeEdits()
      setActivityCalls((calls) => calls.map((call) => call.id === runId
        ? { ...call, placementPending: false, status: 'complete' }
        : call))
      const firstNodeId = nodeIds[0]
      if (firstNodeId) {
        handleActivity({
          id: `outline-${runId}`,
          callId: runId,
          phase: 'complete',
          kind: 'output',
          label: 'Retained result placed',
          nodeId: firstNodeId,
        })
      }
      setAgentError(null)
    } catch (error) {
      setAgentError(errorMessage(error))
    }
  }, [editor, handleActivity, session])

  const describeActivityNode = useCallback((nodeId: string): ActivityNodeInfo | null => {
    if (!editor) return null
    const entry = findBullet(editor.state.doc, nodeId)
    if (!entry) return null
    let bulletCount = 0
    entry.node.descendants((node) => {
      if (node.type.name === 'listItem') bulletCount += 1
    })
    return { title: entry.text.trim() || 'Untitled', bulletCount: bulletCount + 1 }
  }, [editor])

  const skills = useSettingsStore((state) => state.skills)
  const canSteerCall = useCallback((group: SkillCallGroup) => {
    if (group.kind !== 'skill' || !group.nodeId || !group.skillLabel) return false
    const skill = skills.find((candidate) => candidate.label === group.skillLabel)
    return Boolean(skill && !isExtensionSkill(skill))
  }, [skills])

  /**
   * Reply to a skill call. A call with a conversation, local or on the server,
   * resumes it. Other calls start the next version: take the current output out
   * of the outline, then rerun the skill with the note and that output as context.
   */
  const steerCall = useCallback((group: SkillCallGroup, note: string) => {
    if (!editor || !group.nodeId || !group.skillLabel || group.status === 'running') return
    if (!findBullet(editor.state.doc, group.nodeId)) {
      setAgentError('The bullet this call ran on no longer exists.')
      return
    }
    const skillLabel = group.skillLabel
    const skill = useSettingsStore.getState().skills.find((candidate) => candidate.label === skillLabel)
    if (!skill) {
      setAgentError(`/${skillLabel} no longer exists.`)
      return
    }
    // A call with a stored conversation resumes it; the outline changes only when
    // the reply ends with a revision.
    const reply = conversationReply(group, note)
    if (reply) {
      skillRuns.start({ skillId: skill.id, invocationNodeId: reply.invocationNodeId, prompt: reply.prompt, steering: reply.steering, conversation: reply.conversation })
      return
    }
    const iteration = group.iterations.length + 1
    const previous = takeAiOutput(editor, group.nodeId)
    recordReplacedOutput(group.latest.id, previous)
    skillRuns.start({
      invocationNodeId: group.nodeId,
      skillId: skill.id,
      prompt: steeredPrompt(group.prompt || group.skillLabel, note, iteration, previous),
      steering: { note, basePrompt: group.prompt, iteration },
    })
  }, [editor, skillRuns])

  const serverMode = sessionStatus.storageBackend.kind === 'server'
  const clearActivity = useCallback(() => {
    // A retained paid result is not disposable activity history. Keep its
    // recovery affordance until the user places it successfully.
    setActivityCalls((calls) => calls.filter((call) => call.placementPending))
    // In server mode the server also deletes finished calls and their transcripts.
    void Promise.all([
      session.clearAgentRunHistory(),
      serverRunManager.clearFinishedHistory({ server: serverMode }),
    ]).catch((error) => setAgentError(errorMessage(error)))
  }, [serverMode, session])

  const closeShortcuts = useCallback(() => setShortcutsOpen(false), [])

  useEffect(() => {
    const focus = (event: Event) => {
      const detail = (event as CustomEvent<{ resourceId: string; sourcePaneId: string }>).detail
      if (view === 'outliner' && detail && pageResourceOwnedBy(detail.resourceId, detail.sourcePaneId)) workspace?.activate(detail.sourcePaneId, false)
    }
    window.addEventListener('forage-page-focus', focus)
    return () => window.removeEventListener('forage-page-focus', focus)
  }, [workspace, view])

  // Links open in the peek pane beside the outline.
  useEffect(() => {
    return outlineEvents.on('linkPeek', (request) => {
      if (request.href && workspace) {
        workspace.openRight(request.sourcePaneId ?? outlineTarget(workspace.getSnapshot()).id,
          { kind: 'web', href: request.href, sourceNodeId: request.sourceNodeId })
      }
    })
  }, [workspace])

  useEffect(() => {
    if (!workspace) return
    const stopInternalLinks = outlineEvents.on('internalLink', (request) => {
      if (!request.targetId) return
      const id = request.sourcePaneId ?? outlineTarget(workspace.getSnapshot()).id
      if (request.openRight) workspace.openRight(id, { kind: 'outline', nodeId: request.targetId })
      else if (workspace.navigate(id, { kind: 'outline', nodeId: request.targetId })) {
        workspace.activate(id)
        const editor = workspace.editor(id)
        if (editor) selectBullet(editor, request.targetId)
      }
    })
    const openHash = () => {
      const nodeId = new URLSearchParams(window.location.hash.slice(1)).get('node')
      if (!nodeId || !workspace.editor()) return
      const id = outlineTarget(workspace.getSnapshot()).id
      if (workspace.navigate(id, { kind: 'outline', nodeId })) workspace.activate(id)
    }
    if (initialHashWorkspace.current !== workspace && workspace.editor()) {
      initialHashWorkspace.current = workspace
      openHash()
    }
    window.addEventListener('hashchange', openHash)
    return () => {
      stopInternalLinks()
      window.removeEventListener('hashchange', openHash)
    }
  }, [workspace, editor])

  const readOutline = useCallback(async () => {
    setLoadError(null)
    try {
      const opened = await session.open()
      const { state } = opened
      setCreatedOutline(opened.createdLocalOutline ?? false)
      history.reset()
      void opened.history.then((loaded) => history.mergeLoaded(loaded))
      const doc = state.doc as JsonValue
      setInitialContent(doc)
      liveDoc.current = doc
      const sidebar = sidebarProjection(state)
      setTrash(sidebar.trash)
      setShortcuts(sidebar.shortcuts)
      setLoaded(true)
    } catch (error) {
      setLoadError(errorMessage(error))
    }
  }, [session, history])

  useEffect(() => {
    void readOutline()
    void loadSettings()
    // This is a manifest-only local inventory. It never imports extension code,
    // opens a modal, or performs package/network lifecycle work.
    void refreshExtensions().catch(backgroundErrorHandler('extension-inventory'))
  }, [loadSettings, readOutline, refreshExtensions])

  useEffect(() => {
    if (!loaded || !serverMode) return
    void serverRunManager.restore(handleActivity)
      .then(() => serverRunManager.adoptActive())
      .catch(backgroundErrorHandler('server-run-restore'))
  }, [handleActivity, loaded, serverMode])

  // Persisted runs rehydrate the sidebar so agent activity survives a restart.
  useEffect(() => {
    if (!loaded) return
    let disposed = false
    void session.agentRunHistory(200).then((history) => {
      if (disposed || !history.length) return
      setActivityCalls((current) => current.length ? current : callsFromHistory(history))
      if (canonicalEditor && session.getSnapshot().storageBackend.kind === 'local') return recoverLocalAgentRuns(canonicalEditor, history, {
        onActivity: handleActivity,
        registerCancellation: (id, cancel) => skillRuns.adopt(id, cancel),
        acknowledgeEdits: () => session.acknowledgeEdits(),
      })
    }).catch(backgroundErrorHandler('agent-run-recovery'))
    return () => { disposed = true }
  }, [loaded, session, canonicalEditor, handleActivity, skillRuns])

  useEffect(() => {
    const editor = canonicalEditor
    if (!editor || !session.context()) return
    const stopProjections = session.onProjection((projection) => {
      let application: HTMLElement | null = null
      try { application = document.getElementById('app') } catch { /* editor was destroyed */ }
      applyRemoteProjection(editor, projection, history, application)
      liveDoc.current = projection.state.doc as JsonValue
      const sidebar = sidebarProjection(projection.state)
      setTrash(sidebar.trash)
      setShortcuts(sidebar.shortcuts)
    })
    const stopSchedule = session.startSyncSchedule({
      setTimeout: (handler, delay) => window.setTimeout(handler, delay),
      clearTimeout: (handle) => window.clearTimeout(handle),
      addEventListener: (type, listener) => window.addEventListener(type, listener),
      removeEventListener: (type, listener) => window.removeEventListener(type, listener),
      streamLive: () => streamLiveness.get() === 'live',
    })
    return () => {
      stopSchedule()
      stopProjections()
    }
  }, [canonicalEditor, session, history])

  useEffect(() => {
    if (sessionStatus.storageBackend.kind !== 'server') return
    if (streamUnsupported) {
      streamLiveness.set('unsupported')
      return
    }
    const context = session.context()
    if (!context) return
    let disposed = false
    let disconnect: (() => void) | null = null
    void connectServerStream(context.baseRevision, {
      onBatch: (batch) => {
        if (disposed) return
        void session.notifyRemoteChange({ outlineId: context.outlineId, ...batch })
      },
      onResync: () => { if (!disposed) void session.notifyRemoteChange() },
      onAgent: (signal) => {
        agentRunSignals.notify(signal.runId)
        void serverRunManager.adopt(signal.runId).catch(backgroundErrorHandler('server-run-adopt'))
      },
      onConnected: () => {
        if (disposed) return
        streamLiveness.set('live')
        agentRunSignals.notifyAll()
        void serverRunManager.adoptActive().catch(backgroundErrorHandler('server-run-adopt'))
        void session.notifyRemoteChange()
      },
      onDisconnected: () => { if (!disposed) streamLiveness.set('down') },
      onAuthFailed: () => {
        if (disposed) return
        streamLiveness.set('unsupported')
        void session.notifyRemoteChange()
      },
    }).then((stop) => {
      if (disposed) stop()
      else disconnect = stop
    }).catch(() => streamLiveness.set('down'))
    return () => {
      disposed = true
      streamLiveness.set('down')
      disconnect?.()
    }
  }, [session, sessionStatus.storageBackend.kind, streamUnsupported])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (useOnboardingStore.getState().progress?.status === 'in-progress') return
      const command = applicationCommandForKey(event)
      if (!command) return
      event.preventDefault()
      if (command === 'toggleSettings') {
        setShortcutsOpen(false)
        if (settingsExit.current) settingsExit.current()
        else setView((current) => (current === 'settings' ? 'outliner' : 'settings'))
      } else if (command === 'toggleShortcuts') setShortcutsOpen((open) => !open)
      else if (command === 'toggleSidebar') setSidebarCollapsed((collapsed) => !collapsed)
      else setActivitySidebarCollapsed((collapsed) => !collapsed)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return
    let cancelled = false
    void Promise.resolve().then(() => {
      if (!cancelled) return invoke('workspace_shortcuts_set_active', { active: view === 'outliner' && Boolean(workspace) && !onboarding.active, paneId: workspaceState.activePaneId })
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [workspace, view, workspaceState.activePaneId, onboarding.active])

  useEffect(() => {
    if (!workspace) return
    const keyboard = (event: KeyboardEvent) => {
      if (useOnboardingStore.getState().progress?.status === 'in-progress') return
      const command = commandForKey(event)
      if (!command) return
      // Command-W is always consumed so the last outline cannot close the window.
      if (view !== 'outliner') return
      const owned = paneInputOwned(event)
      if (owned) { if (command === 'close') event.preventDefault(); return }
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) dispatchPaneCommand(workspace, workspace.getSnapshot().activePaneId, command)
    }
    const native = (event: Event) => {
      if (useOnboardingStore.getState().progress?.status === 'in-progress') return
      const detail = (event as CustomEvent<{ command: PaneCommand; nativePage?: boolean; sourcePaneId?: string; resourceId?: string }>).detail
      if (!detail || !paneCommands.some(command => command.id === detail.command)) return
      const sourceId = detail.sourcePaneId ?? workspace.getSnapshot().activePaneId
      if (detail.nativePage && (!detail.resourceId || !pageResourceOwnedBy(detail.resourceId, sourceId))) return
      if (detail.nativePage && workspace.getSnapshot().panes.find(pane => pane.id === sourceId)?.current.location.kind !== 'web') return
      if (view === 'outliner' && !paneInputOwned(undefined, Boolean(detail.nativePage))) dispatchPaneCommand(workspace, sourceId, detail.command)
    }
    const compositionStart = () => { document.documentElement.dataset.paneComposing = 'true' }
    const compositionEnd = () => { delete document.documentElement.dataset.paneComposing }
    window.addEventListener('compositionstart', compositionStart, true)
    window.addEventListener('compositionend', compositionEnd, true)
    window.addEventListener('keydown', keyboard, true)
    window.addEventListener('forage-pane-command', native)
    return () => { window.removeEventListener('compositionstart', compositionStart, true); window.removeEventListener('compositionend', compositionEnd, true); delete document.documentElement.dataset.paneComposing; window.removeEventListener('keydown', keyboard, true); window.removeEventListener('forage-pane-command', native) }
  }, [workspace, view])

  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return
    const pane = workspaceState.panes.find(pane => pane.id === workspaceState.activePaneId)
    if (view !== 'outliner' || pane?.current.location.kind === 'outline') {
      void invoke('workspace_focus', { page: false }).catch(() => undefined)
    }
  }, [workspaceState.activePaneId, view])

  // On macOS the webview never sees Command+?; native code forwards it
  // (src-tauri/src/page/shortcuts.rs).
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void listen('forage-toggle-keyboard-shortcuts', () => {
      setShortcutsOpen((open) => !open)
    })
      .then((stopListening) => {
        if (disposed) stopListening()
        else unlisten = stopListening
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  const handleDocChange = useCallback((doc: JsonValue) => { liveDoc.current = doc }, [])

  const handleEditorTransaction = useCallback((
    transaction: Parameters<typeof captureDocumentEvent>[0],
    appendedTransactions: Parameters<typeof captureDocumentEvent>[1],
  ) => {
    const context = session.context()
    if (!context) return
    const captured = history.record(transaction, appendedTransactions, context)
    if (captured) void session.persistCaptured(captured)
  }, [session, history])

  const handleUndo = useCallback((currentEditor: Editor): boolean => {
    return history.undo(documentEditor(currentEditor))
  }, [history])

  const handleRedo = useCallback((currentEditor: Editor): boolean => {
    return history.redo(documentEditor(currentEditor))
  }, [history])

  useEffect(() => {
    const run = (event: Event) => {
      const requested = historyCommandFrom(event)
      if (!requested) return
      routeHistoryCommand(requested, (command) => {
        if (view !== 'outliner' || !canonicalEditor) return
        if (command === 'undo') history.undo(canonicalEditor)
        else history.redo(canonicalEditor)
      })
    }
    window.addEventListener(HISTORY_COMMAND_EVENT, run)
    return () => window.removeEventListener(HISTORY_COMMAND_EVENT, run)
  }, [view, canonicalEditor, history])

  useEffect(() => {
    if (!loaded) return
    const document = new DocumentCoordinator(initialContent, {
      onTransaction: handleEditorTransaction,
      onDocChange: handleDocChange,
      onPaneSwitch: () => history.closeGroup(),
      onRecovery: ({ reason, pending }) => setViewError(`${reason} Retained input: ${pending.doc.textContent}`),
    })
    setOutlineDocument(document)
    setWorkspace(new WorkspaceController(document, setViewError))
    return () => { document.destroy() }
  }, [loaded, initialContent, handleEditorTransaction, handleDocChange, history])

  const domainContext = useCallback(() => {
    return session.context()
  }, [session])

  const handleShortcutsChange = useCallback((next: OutlineShortcut[]) => {
    setShortcuts((current) => {
      const context = domainContext()
      if (context) {
        for (const event of createDomainEvents({ type: 'shortcuts', before: current, after: next }, context)) {
          void session.append(event)
        }
      }
      return next
    })
  }, [domainContext, session])

  const handleTrashChange = useCallback((next: TrashEntry[]) => {
    setTrash(next)
  }, [])

  const removeTrashEntry = useCallback((operation: 'restore' | 'purge', entry: TrashEntry) => {
    const context = operation === 'purge' ? domainContext() : null
    if (context && operation === 'purge') {
      for (const event of createDomainEvents({ type: 'trash', operation, entry }, context)) {
        void session.append(event)
      }
    }
    setTrash((current) => current.filter((candidate) => candidate.id !== entry.id))
  }, [domainContext, session])

  async function startEmpty() {
    const opened = await session.startEmpty()
    const doc = opened.state.doc as JsonValue
    setInitialContent(doc)
    liveDoc.current = doc
    history.reset(await opened.history)
    const sidebar = sidebarProjection(opened.state)
    setTrash(sidebar.trash)
    setShortcuts(sidebar.shortcuts)
    setLoadError(null)
    setLoaded(true)
  }

  if (!loaded) {
    if (!loadError) return <div className="app-loading">Loading…</div>
    return (
      <main className="load-error" role="alert">
        <h1>Could not open your outline</h1>
        <p>{loadError}</p>
        <div>
          <Button variant="primary" onClick={() => void readOutline()}>Retry</Button>
          <Button onClick={() => void startEmpty()}>Start with an empty outline</Button>
        </div>
        <small>Starting empty does not delete the existing file, but saving new edits may replace it.</small>
      </main>
    )
  }

  const { saveError, maintenanceError, discardedEditError, syncState, storageBackend } = sessionStatus
  const storageBackendLabel = storageBackend.kind === 'server'
    ? `server: ${storageBackend.origin}`
    : 'local'
  const storageStatus = sidebarStorageStatus(storageBackend.kind, storageBackendLabel, syncState, Boolean(saveError))
  const overlayEditor = view === 'outliner'
    && (!onboarding.active || onboarding.progress?.step === 'note' || onboarding.progress?.step === 'command')
    && workspaceState.panes.find(pane => pane.id === workspaceState.activePaneId)?.current.location.kind === 'outline' ? editor : null

  function openInbox() {
    if (!editor) return
    const inbox = findSystemNode(editor.state.doc, 'inbox')
    if (!inbox) return
    setViewError(null)
    setView('outliner')
    setZoom(editor, inbox.id)
    focusFirstChildOrCreate(editor, inbox.id, newNodeId)
  }

  function openDailyNotes() {
    setViewError(null)
    setView('outliner')
    if (!editor) return
    openOrCreateDailyNote(editor, {
      nextId: newNodeId,
      locale: typeof navigator === 'undefined' ? undefined : navigator.language,
    })
  }

  function openTasks() {
    setViewError(null)
    setView('tasks')
  }

  return (
    <div id="app" data-onboarding={onboarding.active ? 'true' : undefined}>
      {saveError && (
        <div className="persistence-error" role="alert">
          <span><strong>Outline not saved.</strong> {saveError}</span>
          <button onClick={() => void session.retrySave()}>Retry</button>
          <button onClick={() => session.dismissSaveError()}>Dismiss</button>
        </div>
      )}
      {maintenanceError && (
        <div className="persistence-warning" role="alert">
          <span><strong>Outline saved, but its recovery checkpoint could not be refreshed.</strong> {maintenanceError}</span>
          <button onClick={() => void session.retryCheckpoint()}>Retry checkpoint</button>
          <button onClick={() => session.dismissMaintenanceError()}>Dismiss</button>
        </div>
      )}
      {discardedEditError && (
        <div className="persistence-warning" role="alert">
          <span><strong>An edit was discarded.</strong> {discardedEditError}</span>
          <button onClick={() => session.dismissDiscardedEditError()}>Dismiss</button>
        </div>
      )}
      {agentErrorPresence.mounted && visibleAgentError.current && (
        <SystemAlertBanner
          title="Agent error"
          description={visibleAgentError.current}
          onDismiss={() => setAgentError(null)}
          motionState={agentErrorPresence.motionState}
        />
      )}

      <main className="outliner-main">
        <OutlinerSidebar
          editor={editor}
          shortcuts={shortcuts}
          onToggle={() => setSidebarCollapsed(value => !value)}
          collapsed={sidebarCollapsed}
          trashCount={trash.length}
          activeView={view}
          shortcutsOpen={shortcutsOpen}
          onChange={handleShortcutsChange}
          onOpenOutline={() => leaveSettings(() => { setViewError(null); setView('outliner') })}
          onOpenInbox={() => leaveSettings(openInbox)}
          onOpenDailyNotes={() => leaveSettings(openDailyNotes)}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenSettings={() => { setViewError(null); setView('settings') }}
          onOpenTrash={() => leaveSettings(() => { setViewError(null); setView('trash') })}
          onOpenTasks={() => leaveSettings(openTasks)}
          storageStatus={storageStatus}
        />
        <section className="outline-workspace">
          <OnboardingShell controller={onboarding}>
          <div className="outline-editor-view" hidden={view !== 'outliner' || (onboarding.active && onboarding.progress?.step !== 'note' && onboarding.progress?.step !== 'command')}>
            <WorkspaceStrip workspace={workspace} state={workspaceState}>
            {id => { const pane = workspaceState.panes.find(pane => pane.id === id)!; return workspace && ( pane.current.location.kind === 'outline' ? <OutlinePane
              key={pane.id}
              minimal={onboarding.active}
              workspace={workspace}
              pane={pane}
              active={workspaceState.activePaneId === pane.id}
              globalTarget={outlineTarget(workspaceState).id === pane.id}
              onReady={handlePaneReady}
              onUndo={handleUndo}
              onRedo={handleRedo}
              trash={trash}
              onTrashChange={handleTrashChange}
              shortcuts={shortcuts}
              onShortcutsChange={handleShortcutsChange}
              sidebarCollapsed={sidebarCollapsed}
              onToggleSidebar={() => setSidebarCollapsed((collapsed) => !collapsed)}
              activitySidebarCollapsed={activitySidebarCollapsed}
              onToggleActivitySidebar={() => setActivitySidebarCollapsed((collapsed) => !collapsed)}
              onOpenSettings={() => { setViewError(null); setView('settings') }}
              onOpenTrash={() => { setViewError(null); setView('trash') }}
              onOpenInbox={openInbox}
              onOpenDailyNotes={openDailyNotes}
              onOpenTasks={openTasks}
            /> : <section className="workspace-web-pane" data-pane-id={pane.id} key={pane.id} style={{ flexBasis: pane.width }}
              tabIndex={-1} aria-label={`Web pane ${pane.current.location.href}`}
              onPointerDownCapture={event => { if (!(event.target as Element).closest('[data-preserve-pane-focus]')) workspace.activate(pane.id, false) }}
              onFocusCapture={event => { if (!(event.target as Element).closest('[data-preserve-pane-focus]')) workspace.activate(pane.id, false) }}>
              {<LinkPeekPane
                paneId={pane.id} active={workspaceState.activePaneId === pane.id} visible={view === 'outliner' && !onboarding.active}
                onRunSkill={request => { skillRuns.start(request) }}
                onOpenRight={href => workspace.openRight(pane.id, { kind: 'web', href, sourceNodeId: pane.current.location.kind === 'web' ? pane.current.location.sourceNodeId : undefined })}
                renderPaneActions={overflow => <PaneActions workspace={workspace} id={pane.id} overflow={overflow} />}
                editor={canonicalEditor}
                href={pane.current.location.href}
                sourceNodeId={pane.current.location.sourceNodeId}
                navigation={{ scrollTop: pane.current.scrollTop, onScroll: scrollTop => workspace.scroll(pane.id, scrollTop), canBack: Boolean(pane.back.length), canForward: Boolean(pane.forward.length),
                  onNavigate: href => workspace.navigate(pane.id, { ...pane.current.location, kind: 'web', href }),
                  onBack: () => workspace.history(pane.id, 'back'), onForward: () => workspace.history(pane.id, 'forward') }}
                onClose={() => workspace.close(pane.id)}
              />}
            </section>)}}
            </WorkspaceStrip>
            <FormattingBubbleMenu key={`format-${workspaceState.lastOutlinePaneId}`} editor={overlayEditor} />
            <SlashMenu
              key={`slash-${workspaceState.lastOutlinePaneId}`}
              editor={editor}
              interactive={Boolean(overlayEditor) && !onboarding.active}
              onError={setAgentError}
              onActivity={handleActivity}
              runs={skillRuns}
            />
            <TagMenu key={`tag-${workspaceState.lastOutlinePaneId}`} editor={overlayEditor} />
            <InternalLinkMenu key={`link-${workspaceState.lastOutlinePaneId}`} editor={overlayEditor} />
          </div>
          </OnboardingShell>
          {viewError && <div className="action-error" role="alert">{viewError}<button onClick={() => setViewError(null)}>Dismiss</button></div>}
          {view === 'settings' && <SettingsPanel onBack={() => setView('outliner')} registerExit={(exit) => { settingsExit.current = exit }} onboarding={{ available: storageBackend.kind === 'local', onStart: () => void onboarding.act(async () => {
            if (storageBackend.kind !== 'local') return
            if (useSettingsStore.getState().error) throw new Error('Restore Settings before starting setup.')
            const store = useOnboardingStore.getState()
            if (!store.loaded) await store.initialize(false, session.context()?.outlineId)
            if (workspace) {
              const target = outlineTarget(workspace.getSnapshot())
              workspace.navigate(target.id, { kind: 'outline', nodeId: null })
              workspace.activate(target.id, false)
            }
            await store.update({ status: 'in-progress', ...(store.progress?.status === 'paused' ? {} : { step: 'note' as const }) })
            setView('outliner')
          }) }} />}
          {view === 'trash' && editor && (
            <TrashPanel
              editor={editor}
              entries={trash}
              onChange={handleTrashChange}
              onRestore={(entry) => removeTrashEntry('restore', entry)}
              onPurge={(entry) => removeTrashEntry('purge', entry)}
              onError={setViewError}
              onClose={() => setView('outliner')}
            />
          )}
          {view === 'tasks' && editor && (
            <TasksPanel editor={editor} onClose={() => setView('outliner')} />
          )}
        </section>
        <ActivitySidebar
          calls={activityCalls}
          onToggle={() => setActivitySidebarCollapsed(value => !value)}
          collapsed={activitySidebarCollapsed}
          onClear={clearActivity}
          onOpenNode={openActivityNode}
          onPlaceResult={(runId) => void placeRetainedResult(runId)}
          canCancel={(runId) => skillRuns.canCancel(runId)}
          onCancel={(runId) => { skillRuns.cancel(runId) }}
          describeNode={describeActivityNode}
          canSteer={canSteerCall}
          onSteer={steerCall}
        />
      </main>
      {shortcutsPresence.mounted && (
        <KeyboardShortcutsPanel onClose={closeShortcuts} motionState={shortcutsPresence.motionState} />
      )}
    </div>
  )
}
