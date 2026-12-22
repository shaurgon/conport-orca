// The plugin's worker: runs the conport CLI and orca as child processes for the panel. Each read
// is one request of the panel, which times its reads of the list itself; the worker keeps nothing
// running between requests. No status bar item, no notification — the state of the agents is
// Orca's own.
import { readFile, realpath } from 'node:fs/promises'
import { basename, join, resolve as resolvePath, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  CONPORT,
  DEFAULT_ROLES,
  HANDLE_FORM,
  interpret,
  orcaSessionArgs,
  orcaShowArgs,
  orcaStartArgs,
  orcaTakenArgs,
  proposalDeclineArgs,
  sddListArgs,
  type StartOf,
  TASK_AGENTS
} from './cli'
import { runProcess } from './exec'
import type {
  AgentKind,
  EpicSession,
  EpicTask,
  OrcaProject,
  Refusal,
  RepoContext,
  Result,
  Roles,
  RowRef,
  RowSession,
  SddList,
  StartWord,
  SubagentList,
  TakenList
} from './protocol'
import { readSettings, type SettingsText } from './settings'
import { launchRefusal, proposalFailure, REFUSED, type StartSubject } from './text'

/** How the worker starts the three programs it drives. */
export interface WorkerDeps {
  conport: readonly string[]
  orca: readonly string[]
  git: readonly string[]
  /** How long git may take to say anything about the settings; by default GIT_TIMEOUT_MS. */
  gitTimeoutMs?: number
  /** How long a start is waited for before the panel is told that it goes on; by default START_ANSWER_MS. */
  startAnswerMs?: number
}

/** A session as `conport orca session` answers it; a row that could not be told has none of these. */
type SessionAnswer = Partial<RowSession> & {
  at?: string | null
  copy?: string | null
  agent?: string | null
  worktree?: string | null
  roles?: Roles | null
}

/** What a start answers the worker. */
interface StartedAgent {
  terminal: string
  worktree: string
  /** The idea an accepted proposal became. */
  task?: number
}

const TRUNCATED = (): { ok: false; error: { code: string; message: string; action: string } } =>
  fail('workspaces_truncated', 'Orca returned an incomplete list of workspaces', 'Remove the workspaces you do not need from Orca and try again.')

/** More rows than a workspace has terminals: `orca terminal list` is asked for all of them. */
const TERMINAL_LIMIT = 10_000

/** How many tasks of an epic one call of `conport api tasks list` is asked for. */
const TASKS_PAGE = 200

const normalize = (path: string): string => path.replace(/\/+$/, '')
const branchName = (branch: string | null): string => (branch ?? '').replace(/^refs\/heads\//, '')

const fail = (code: string, message: string, action = ''): { ok: false; error: { code: string; message: string; action: string } } => ({
  ok: false,
  error: { code, message, action }
})

/** An answer with its data; `ok: true` stays a literal, as Result needs, inside a handler too. */
const ok = <T>(data: T): { ok: true; data: T } => ({ ok: true, data })

/** A refusal the worker words itself, by its code and its text of `text.ts`. */
const refuse = (code: string, { what, action }: { what: string; action: string }) => fail(code, what, action)

const FORBID_VAR = 'CONPORT_SETTINGS_FORBID_ROOT'

/** The ConPort dashboard, where a spec is opened. */
const DASHBOARD = 'https://me.conport.app'

/** How long git may take to say anything about the settings files, as every reader of them waits. */
export const GIT_TIMEOUT_MS = 5000

/** A request of the panel is answered within two minutes, or not at all: a start answers before that. */
const START_ANSWER_MS = 110_000

/**
 * How long the start itself may run: `npx` may download the CLI, and orca is given 100 s for the
 * working copy of an epic and as much for its terminal. Killed earlier, it would leave an agent
 * nobody recorded.
 */
const START_TIMEOUT_MS = 330_000

/** The text of a file, null when there is none, its error code when it is there but cannot be read. */
async function readText(file: string): Promise<SettingsText> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    return { error: code ?? 'EIO' }
  }
}

/** A path with its links resolved, as far as it exists. */
async function realPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolvePath(path)
  }
}

/**
 * With CONPORT_SETTINGS_FORBID_ROOT set, a root inside that path throws: a test must not read
 * the settings of the repository it runs in.
 */
async function guardRoot(root: string): Promise<void> {
  const forbid = process.env[FORBID_VAR]
  if (!forbid) return
  const [banned, real] = await Promise.all([realPath(forbid), realPath(root)])
  if (real === banned || real.startsWith(banned.endsWith(sep) ? banned : banned + sep)) {
    throw new Error(`settings root ${root} is inside ${FORBID_VAR}: run the test in a temporary folder`)
  }
}

/** CONPORT_PROJECT_NAME from `.claude/settings.local.json` of the repository's main working tree. */
async function repositoryProject(root: string): Promise<string | null> {
  try {
    const settings = JSON.parse(await readFile(join(root, '.claude', 'settings.local.json'), 'utf8')) as {
      env?: Record<string, unknown>
    }
    const value = settings.env?.CONPORT_PROJECT_NAME
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  } catch {
    return null
  }
}

export function createWorker(deps: WorkerDeps): {
  activate: (orca: OrcaWorkerApi) => void
  deactivate: () => void
} {
  // Nothing outlives a request: there is nothing to stop.
  const deactivate = (): void => undefined

  const activate = (orca: OrcaWorkerApi): void => {
    const conport = async <T>(args: string[], cwd?: string, timeoutMs?: number): Promise<Result<T>> =>
      interpret('conport', await runProcess([...deps.conport, ...args], cwd, timeoutMs), basename(deps.conport[0] ?? '')) as Result<T>

    /** An orca CLI call: its `result` on success. */
    const orcaCli = async <T>(args: string[]): Promise<Result<T>> => {
      const answer = interpret('orca', await runProcess([...deps.orca, ...args, '--json']), basename(deps.orca[0] ?? ''))
      if (!answer.ok) return answer
      const result = (answer.data as { result?: unknown }).result
      if (result === undefined) return fail('bad_output', 'orca answered without result', 'Update Orca.')
      return ok(result as T)
    }

    /**
     * Of several workspaces sharing the focused name, the one that holds a terminal of the
     * focus: the host names the focus's terminals by the handles orca lists per workspace.
     */
    const byTerminals = async (
      candidates: ReadonlyArray<{ path: string }>,
      focus: { displayName: string; terminals: ReadonlyArray<{ id: string }> }
    ): Promise<Result<string>> => {
      const ambiguous = fail(
        'workspace_ambiguous',
        `Orca has several workspaces named “${focus.displayName}” and cannot tell which one is in focus`,
        'Open a terminal in the right Orca workspace and try again.'
      )
      const focused = new Set(focus.terminals.map((t) => t.id))
      if (focused.size === 0) return ambiguous
      const matching: string[] = []
      let firstRefusal: Extract<Result<never>, { ok: false }> | null = null
      let listed = false
      for (const { path } of candidates) {
        const list = await orcaCli<{ terminals?: Array<{ handle: string }> }>(['terminal', 'list', '--worktree', `path:${path}`, '--limit', String(TERMINAL_LIMIT)])
        // A workspace orca cannot list does not match; only when none is listed is the refusal told.
        if (!list.ok) {
          firstRefusal ??= list
          continue
        }
        listed = true
        if ((list.data.terminals ?? []).some((t) => focused.has(t.handle))) matching.push(path)
      }
      if (!listed && firstRefusal) return firstRefusal
      const [match, ...more] = matching
      return match !== undefined && more.length === 0 ? ok(match) : ambiguous
    }

    /**
     * The path of the workspace in focus. The worker runs in its own folder, so orca's
     * `active` selector would name the plugin's folder: the host knows the focus.
     */
    const focusedPath = async (): Promise<Result<string>> => {
      const focus = await orca.host.call('workspace.readContext')
      if (focus === null) {
        return fail('no_workspace', 'Orca has no workspace in focus', 'Open a repository workspace.')
      }
      const { workspaces, truncated } = await orca.host.call('workspace.list')
      // The focus names no path: name and branch must point at one workspace, or nothing is picked.
      const named = workspaces.filter((w) => w.name === focus.displayName)
      const onBranch = named.filter((w) => branchName(w.branch) === branchName(focus.branch))
      const candidates = onBranch.length > 0 ? onBranch : named
      const [workspace, ...others] = candidates
      if (workspace && others.length === 0) return ok(workspace.path)
      if (workspace) return byTerminals(candidates, focus)
      if (truncated) return TRUNCATED()
      return fail('no_workspace', `The workspace “${focus.displayName}” is not in Orca's list`, 'Open a repository workspace.')
    }

    /** The id orca gives the repository of the workspace in focus. */
    const focusedRepoId = async (): Promise<Result<string>> => {
      const focused = await focusedPath()
      if (!focused.ok) return focused
      const shown = await orcaCli<{ worktree?: { repoId?: string } }>(['worktree', 'show', '--worktree', `path:${focused.data}`])
      if (!shown.ok) return shown
      const repoId = shown.data.worktree?.repoId
      if (!repoId) return fail('no_repository', 'The workspace in focus belongs to no repository', 'Open a repository workspace.')
      return ok(repoId)
    }

    /**
     * A call of git about the settings of `root`, bounded as every reader bounds it. Git is asked
     * in English (LC_ALL=C, no LANGUAGE): a git with translations would say "not a git repository"
     * in the person's language, and a folder outside git would read as a git failure.
     */
    const gitAbout = (root: string, args: string[]) =>
      runProcess([...deps.git, '-C', root, ...args], undefined, deps.gitTimeoutMs ?? GIT_TIMEOUT_MS, {
        ...process.env,
        LC_ALL: 'C',
        LANGUAGE: ''
      })

    /**
     * What git says of the repository at `root`: `main` — it has a main working tree, so its
     * settings files are read; `none` — a submodule or a worktree of a bare repository, whose common
     * git directory is not named `.git`: it has no main working tree and none of its files are
     * read; `outside` — not a git repository; `failed` — git could not tell.
     */
    const repositoryKind = async (root: string): Promise<{ kind: 'main' | 'none' | 'outside' } | { kind: 'failed'; line: string }> => {
      const answer = await gitAbout(root, ['rev-parse', '--show-toplevel', '--git-common-dir'])
      let error: string
      if (answer.failure !== undefined) {
        error = answer.failure
      } else if (answer.code !== 0) {
        error = answer.stderr.trim() || `exit code ${answer.code}`
        if (/not a git repository/i.test(error)) return { kind: 'outside' }
      } else {
        const [toplevel, commonDir] = answer.stdout.split(/\r?\n/).map((line) => line.trim())
        if (toplevel && commonDir) {
          const last = commonDir.replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1)
          return { kind: last === '.git' ? 'main' : 'none' }
        }
        error = `unexpected answer of git rev-parse: ${answer.stdout.trim()}`
      }
      const first = error.split('\n').map((line) => line.trim()).find(Boolean) ?? 'unknown error'
      return { kind: 'failed', line: `git failed (${first}): ConPort settings were not read` }
    }

    /**
     * Whether git ignores the personal settings file in `root` and does not track it: true, false,
     * or null when git cannot tell.
     */
    const localIgnoredIn = async (root: string): Promise<boolean | null> => {
      const tracked = await gitAbout(root, ['ls-files', '--error-unmatch', '--', '.conport.local.json'])
      if (tracked.failure !== undefined) return null
      if (tracked.code === 0) return false
      if (tracked.code !== 1) return null
      const ignored = await gitAbout(root, ['check-ignore', '-q', '--', '.conport.local.json'])
      if (ignored.failure !== undefined) return null
      return ignored.code === 0 ? true : ignored.code === 1 ? false : null
    }

    /**
     * The settings of the repository at `root`, read by the rules every reader of them follows,
     * and whether its own files may name the project. No environment variable names the project
     * here: the plugin's process is Orca's. A git that fails names no project; a submodule or a
     * worktree of a bare repository reads none of its files.
     */
    const settingsOf = async (root: string): Promise<{ settings: ReturnType<typeof readSettings>; readsFiles: boolean }> => {
      await guardRoot(root)
      const repository = await repositoryKind(root)
      const nothing = { shared: null, local: null, localIgnored: null, env: {}, explicit: null }
      if (repository.kind === 'failed') {
        const settings = readSettings(nothing)
        return { settings: { ...settings, lines: [repository.line, ...settings.lines], blocked: true }, readsFiles: false }
      }
      if (repository.kind === 'none') return { settings: readSettings(nothing), readsFiles: false }
      const [shared, local] = await Promise.all([readText(join(root, '.conport.json')), readText(join(root, '.conport.local.json'))])
      // Git is asked about the personal file only when it is there; outside git nothing ignores it.
      const localIgnored = local === null || repository.kind === 'outside' ? null : await localIgnoredIn(root)
      return { settings: readSettings({ ...nothing, shared, local, localIgnored }), readsFiles: true }
    }

    /**
     * The project of the repository at `root`: from its settings files, then from the old place
     * (`.claude/settings.local.json`), then from the binding the panel remembered. A broken
     * settings file, or a git that fails, names none, and nothing stands in for it. A submodule or
     * a worktree of a bare repository has only the binding.
     */
    const contextOf = async (root: string): Promise<RepoContext> => {
      const { settings, readsFiles: filesRead } = await settingsOf(root)
      const { lines } = settings
      if (settings.project !== null) return { root, project: settings.project, source: 'file', lines, filesRead }
      if (settings.blocked) return { root, project: null, source: 'file', lines, filesRead }
      const fromRepository = filesRead ? await repositoryProject(root) : null
      if (fromRepository) return { root, project: fromRepository, source: 'repository', lines, filesRead }
      const stored = await orca.storage.get(`project:${root}`)
      if (typeof stored === 'string' && stored !== '') return { root, project: stored, source: 'stored', lines, filesRead }
      return { root, project: null, source: null, lines, filesRead }
    }

    /** The repository id of the focus, or null when neither the host nor orca can tell it. */
    const focusedRepo = async (): Promise<string | null> => {
      try {
        const focus = await focusedRepoId()
        return focus.ok ? focus.data : null
      } catch (error) {
        orca.log(`focus: ${String(error)}`)
        return null
      }
    }

    // Orca's projects in the order of its sidebar. The focus only marks one of them: a focus
    // nobody can tell (none, several workspaces of one name, the host failing) keeps no list away.
    orca.panels.handle('projects.list', async () => {
      const listed = await orcaCli<{ repos?: Array<{ id?: string; displayName?: string; path?: string; kind?: string }> }>([
        'repo',
        'list'
      ])
      if (!listed.ok) return listed
      const focus = await focusedRepo()
      const projects: OrcaProject[] = []
      for (const repo of listed.data.repos ?? []) {
        if (!repo.path) continue
        const kind = repo.kind === 'folder' ? 'folder' : 'git'
        // A folder cannot run an epic: its settings are not read.
        const context = kind === 'git' ? await contextOf(repo.path) : { root: repo.path, project: null, source: null, lines: [], filesRead: false }
        projects.push({
          ...context,
          name: repo.displayName || basename(normalize(repo.path)),
          kind,
          focused: focus !== null && repo.id === focus
        })
      }
      return ok(projects)
    })

    orca.panels.handle('project.set', async ({ root, project }) => {
      const value = project.trim()
      if (value === '') return fail('empty_project', 'No project is named', "Enter the project's name or handle.")
      await orca.storage.set(`project:${root}`, value)
      return ok(await contextOf(root))
    })

    orca.panels.handle('project.forget', async ({ root }) => {
      await orca.storage.delete(`project:${root}`)
      return ok(await contextOf(root))
    })

    orca.panels.handle('sdd.list', ({ project, root }) => conport<SddList>(sddListArgs(project), root))

    orca.panels.handle('sdd.taken', async ({ project, root }) => {
      const read = await conport<TakenList>(orcaTakenArgs({ project, root }), root)
      return read.ok ? read : worded(read.error)
    })

    // The address of the project in the dashboard: its canonical name `<team>/<name>` names the
    // team that holds it, and an address of the dashboard names that team.
    orca.panels.handle('project.page', async ({ project, root }) => {
      const handle = byHandle(project)
      if (!handle.ok) return handle
      const read = await conport<{ canonical_name?: unknown; handle?: unknown }>(['api', 'projects', 'get', '--project', handle.data], root)
      if (!read.ok) return read
      const team = typeof read.data.canonical_name === 'string' ? read.data.canonical_name.split('/')[0] : ''
      if (!team) return fail('bad_output', 'conport answered without the team of the project', 'Update conport.')
      return ok({ url: `${DASHBOARD}/t/${encodeURIComponent(team)}/p/${handle.data}` })
    })

    /** The agent kinds Orca runs in the focused workspace; none when the host cannot tell. */
    const kindsInOrca = async (): Promise<Set<string>> => {
      try {
        const { agents } = await orca.host.call('agents.list')
        return new Set(agents.flatMap((a) => (a.agent === null ? [] : [a.agent])))
      } catch (error) {
        orca.log(`agents.list: ${String(error)}`)
        return new Set()
      }
    }

    // The CLI looks for each command on the PATH of Orca's app, which is often not the PATH of a
    // terminal; a kind Orca runs is one a terminal of Orca can start, found or not.
    const agentKinds = async (root: string): Promise<Result<AgentKind[]>> => {
      const answer = await conport<{ agents: AgentKind[] }>(['epic', 'agents', '--json'], root)
      if (!answer.ok) return answer
      const inOrca = await kindsInOrca()
      return ok(answer.data.agents.map((a) => (a.found || !inOrca.has(a.id) ? a : { ...a, found: true })))
    }

    /**
     * The agent of the last launch in the project. An earlier release kept it under
     * `prepare:<project>`: that record is read once, moved to `launcher:<project>` unless a
     * launcher is there already, and dropped.
     */
    const launcherOf = async (project: string): Promise<string | null> => {
      const name = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
      const [launcher, earlier] = await Promise.all([orca.storage.get(`launcher:${project}`), orca.storage.get(`prepare:${project}`)])
      if (earlier === undefined || earlier === null) return name(launcher)
      const moved = name(launcher) ?? name(earlier)
      if (name(launcher) === null && moved !== null) await orca.storage.set(`launcher:${project}`, moved)
      await orca.storage.delete(`prepare:${project}`)
      return moved
    }

    orca.panels.handle('agents.get', async ({ project, root }) => {
      const agents = await agentKinds(root)
      if (!agents.ok) return agents
      return ok({ agents: agents.data, launcher: await launcherOf(project) })
    })

    /** A refusal of `conport orca` in the panel's words where they are known. */
    const worded = (error: Refusal, subject?: StartSubject): Result<never> => {
      const said = launchRefusal(error, subject)
      return said ? refuse(error.code, said) : { ok: false, error }
    }

    /**
     * What is started and what is chosen for an epic is kept under the handle of its project: asked
     * by a name, the records of an earlier release would not be found, and a live session would be
     * told as none.
     */
    const byHandle = (project: unknown): Result<string> =>
      typeof project === 'string' && HANDLE_FORM.test(project)
        ? ok(project)
        : fail('project_not_handle', "The project is not named by its handle: the choice and the epic's session are kept under the project's handle", 'Press Refresh.')

    /**
     * The terminals an earlier release of the panel remembered in its storage, as `<row>=<terminal>`:
     * the CLI reads one for a row whose start it has not recorded itself. Nothing writes them any
     * more. The session of an epic was kept under its bare number.
     */
    const earlierOf = async (project: string): Promise<string[]> => {
      const prefix = `session:${project}:`
      const pairs: string[] = []
      for (const key of await orca.storage.keys()) {
        if (!key.startsWith(prefix)) continue
        const kept = key.slice(prefix.length)
        const row = /^[1-9]\d*$/.test(kept) ? `epic-${kept}` : kept
        const terminal = ((await orca.storage.get(key)) as { terminal?: unknown } | null)?.terminal
        if (/^(?:task|doc|plan|epic)-[1-9]\d*$/.test(row) && typeof terminal === 'string' && terminal !== '') pairs.push(`${row}=${terminal}`)
      }
      return pairs
    }

    /**
     * Starts an agent by `conport orca`: the checks, the working copy of an epic, the terminal and
     * the record of the launch are the CLI's, the same a bot in a terminal goes through.
     */
    const startNow = async (
      named: string,
      root: string,
      of: StartOf,
      agent: string,
      { takeOver, again }: StartWord
    ): Promise<Result<StartedAgent>> => {
      const handle = byHandle(named)
      if (!handle.ok) return handle
      const project = handle.data
      const subject: StartSubject = of
      if (!TASK_AGENTS.includes(agent)) {
        return refuse('agent_cannot_prepare', REFUSED.agentCannotPrepare(of.command === 'epic' ? 'harness' : 'agent', agent))
      }
      // The CLI looks for the command on the PATH of Orca's app; a kind Orca runs starts without it.
      const agentFound = (await kindsInOrca()).has(agent)
      const args = orcaStartArgs({ of, agent, agentFound, takeOver, again, project, root, earlier: await earlierOf(project) })
      const answer = await conport<{ terminal?: unknown; worktree?: unknown; task?: unknown; show_error?: Refusal }>(args, root, START_TIMEOUT_MS)
      if (!answer.ok) return worded(answer.error, subject)
      const { terminal, worktree, task, show_error: hidden } = answer.data
      if (typeof terminal !== 'string' || typeof worktree !== 'string') {
        return fail('bad_output', 'conport started the agent without naming its terminal', 'Update conport.')
      }
      // The terminal is open, and the panel names it: that it is not in front is only logged.
      if (hidden) orca.log(`terminal switch: ${hidden.code}: ${hidden.message}`)
      if (of.command === 'epic') {
        await orca.storage.set(`harness:${project}:${of.epic}`, of.harness)
        await orca.storage.set(`roles:${project}:${of.epic}`, { ...of.roles })
        await orca.storage.set(`harness:${project}`, of.harness)
      } else await orca.storage.set(`launcher:${project}`, agent)
      return ok({ terminal, worktree, ...(typeof task === 'number' ? { task } : {}) })
    }

    /**
     * A start, answered in time for the panel: one that takes longer goes on, and the panel is told
     * that its agent may be open. The next light read shows it.
     */
    const startBy = async (named: string, root: string, of: StartOf, agent: string, word: StartWord): Promise<Result<StartedAgent>> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<Result<StartedAgent>>((resolve) => {
        timer = setTimeout(() => resolve(worded({ code: 'start_unanswered', message: '', action: '' }, of)), deps.startAnswerMs ?? START_ANSWER_MS)
      })
      try {
        return await Promise.race([startNow(named, root, of, agent, word), late])
      } finally {
        clearTimeout(timer)
      }
    }

    const terminalOf = (started: Result<{ terminal: string }>): Result<{ terminal: string }> =>
      started.ok ? ok({ terminal: started.data.terminal }) : started

    // An idea: its agent works it through with the person in a terminal of the root.
    orca.panels.handle('idea.start', async ({ project, root, task, agent, ...word }) =>
      terminalOf(await startBy(project, root, { command: 'idea', task }, agent, word))
    )

    // A proposal of the team: accepted first — the CLI finds or makes its idea and answers it —
    // then that idea is started. An accept repeated answers the same idea.
    orca.panels.handle('proposal.start', async ({ project, root, doc, agent, ...word }) => {
      const started = await startBy(project, root, { command: 'proposal', doc }, agent, word)
      if (!started.ok) return started
      const { terminal, task } = started.data
      if (task === undefined) return fail('bad_output', 'conport accepted the proposal without naming its task', 'Update conport.')
      return ok({ terminal, task })
    })

    // A spec without a plan, as a document or as the epic that has it: its agent writes the plan with
    // the person in a terminal of the root and builds the epic.
    orca.panels.handle('spec.start', async ({ project, root, target, agent, ...word }) =>
      terminalOf(await startBy(project, root, { command: 'spec', target }, agent, word))
    )

    // A proposal declined with the reason the person wrote: no agent is started.
    orca.panels.handle('proposal.decline', async ({ project, root, doc, reason }) => {
      const why = typeof reason === 'string' ? reason.trim() : ''
      if (why === '') return refuse('reason_missing', REFUSED.reasonMissing)
      const declined = await conport<unknown>(proposalDeclineArgs({ doc, project, reason: why }), root)
      if (declined.ok) return ok(null)
      const said = proposalFailure(declined.error, doc)
      return said ? refuse(declined.error.code, said) : declined
    })

    // An epic that has its spec and its plan: its harness gets the task of the epic in a terminal
    // of the working copy of the branch `epic-<N>` and does the rest by the SDD skill.
    orca.panels.handle('epic.start', async ({ project, root, epic, harness, roles, ...word }) => {
      // A request that names no roles has nothing to remember for the epic, whichever the harness.
      if (typeof roles !== 'object' || roles === null) return refuse('role_invalid', REFUSED.roleInvalid)
      const started = await startBy(project, root, { command: 'epic', epic, harness, roles }, harness, word)
      if (!started.ok) return started
      const { terminal, worktree } = started.data
      return ok({ terminal, worktree })
    })

    /**
     * What a start of the epic remembered, or the default where it remembered nothing. The key
     * `way:<project>:<epic>` an earlier release of the panel wrote is not read.
     */
    const chosenFor = async (project: string, epic: number): Promise<{ harness: string; roles: Roles }> => {
      const name = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
      const [harness, lastHarness, roles] = await Promise.all([
        orca.storage.get(`harness:${project}:${epic}`),
        orca.storage.get(`harness:${project}`),
        orca.storage.get(`roles:${project}:${epic}`)
      ])
      const types = (roles ?? {}) as Partial<Record<keyof Roles, unknown>>
      const stored = {
        implementer: name(types.implementer),
        reviewer: name(types.reviewer),
        gapHunter: name(types.gapHunter),
        finalReviewer: name(types.finalReviewer)
      }
      const whole = Object.values(stored).every((type) => type !== null)
      return {
        // A new epic takes the harness of the last start in the project.
        harness: name(harness) ?? name(lastHarness) ?? 'claude',
        roles: whole ? (stored as Roles) : DEFAULT_ROLES
      }
    }

    /** The sessions of the rows as `conport orca session` answers them, in their order; ConPort is not asked. */
    const sessionsOf = async (project: string, root: string, rows: RowRef[]): Promise<Result<SessionAnswer[]>> => {
      const read = await conport<{ sessions?: SessionAnswer[] }>(orcaSessionArgs({ rows, project, root, earlier: await earlierOf(project) }), root)
      if (!read.ok) return worded(read.error)
      const { sessions } = read.data
      if (!Array.isArray(sessions) || sessions.length !== rows.length) {
        return fail('bad_output', 'conport answered without the sessions of the rows', 'Update conport.')
      }
      return ok(sessions)
    }

    // What is chosen for an epic and whether its own session is alive. Of a live session the harness
    // and the roles are those it was started with, by the panel or by a bot; what the panel stored is
    // the choice for the next start.
    orca.panels.handle('epic.session', async ({ project, root, epic }) => {
      const handle = byHandle(project)
      if (!handle.ok) return handle
      const read = await sessionsOf(handle.data, root, [{ kind: 'epic', id: epic, spec: null, idea: null }])
      if (!read.ok) return read
      const [own] = read.data
      // The session of its plan is not its own: the panel tells it by the row.
      const terminal = own?.at === `epic-${epic}` ? (own.terminal ?? null) : null
      const chosen = await chosenFor(handle.data, epic)
      const running = terminal !== null && TASK_AGENTS.includes(own?.agent ?? '') ? (own?.agent ?? null) : null
      const session: EpicSession = {
        harness: running ?? chosen.harness,
        // The roles no launch tells are the stored ones, while they were chosen for this harness.
        roles: (running === null ? null : own?.roles) ?? (running === null || running === chosen.harness ? chosen.roles : DEFAULT_ROLES),
        // Its copy may be on another branch for a while; in the root it has none.
        worktree: own?.copy ?? (terminal !== null && own?.worktree !== root ? (own?.worktree ?? null) : null),
        alive: terminal !== null,
        terminal
      }
      return ok(session)
    })

    // The tasks of an epic, whatever their status, the snoozed ones too: every page of them.
    orca.panels.handle('epic.tasks', async ({ project, root, epic }) => {
      const tasks: EpicTask[] = []
      for (;;) {
        const page = await conport<{ tasks?: EpicTask[]; total?: number }>(
          ['api', 'tasks', 'list', '--parent_task_id', String(epic), '--status', 'ALL', '--include_snoozed', 'true', '--limit', String(TASKS_PAGE), '--offset', String(tasks.length), '--project', project],
          root
        )
        if (!page.ok) return page
        if (!Array.isArray(page.data.tasks)) return fail('bad_output', 'conport answered without a list of tasks', 'Update conport.')
        tasks.push(...page.data.tasks.map(({ id, title, status }) => ({ id, title, status })))
        // A page that comes empty ends the reading: tasks removed meanwhile leave the total unreached.
        if (page.data.tasks.length === 0 || tasks.length >= (page.data.total ?? 0)) break
      }
      const last = (task: EpicTask): number => (task.status === 'CANCELLED' ? 1 : 0)
      return ok(tasks.sort((a, b) => last(a) - last(b) || a.id - b.id))
    })

    orca.panels.handle('subagents.get', async ({ root, harness }) => {
      if (typeof harness !== 'string' || harness.trim() === '') return fail('harness_invalid', 'No harness is named', "Choose the epic's harness.")
      return conport<SubagentList>(['epic', 'subagents', '--harness', harness, '--json'], root)
    })

    // The live terminals of the rows of the panel, in one run of the CLI.
    orca.panels.handle('rows.sessions', async ({ project, root, rows }) => {
      const handle = byHandle(project)
      if (!handle.ok) return handle
      if (rows.length === 0) return ok([])
      const read = await sessionsOf(handle.data, root, rows)
      return read.ok ? ok(read.data.map(({ terminal, mode }) => ({ terminal: terminal ?? null, mode: mode ?? null }))) : read
    })

    // Brings the terminal of a row's live session to the front. The CLI finds it anew: the request
    // names a row, never a terminal of its own choice.
    orca.panels.handle('terminal.show', async ({ project, root, row }) => {
      const handle = byHandle(project)
      if (!handle.ok) return handle
      const shown = await conport<unknown>(orcaShowArgs({ row, project: handle.data, root, earlier: await earlierOf(handle.data) }), root)
      if (shown.ok) return ok(null)
      return shown.error.code === 'session_gone' ? refuse('session_gone', REFUSED.sessionGone(row)) : worded(shown.error)
    })

    // A task of an epic outside SDD to do, or a task to review or to fix.
    orca.panels.handle('task.hand', async ({ project, root, task, agent, mode, ...word }) =>
      terminalOf(await startBy(project, root, { command: 'task', task, mode }, agent, word))
    )
  }

  return { activate, deactivate }
}

const worker = createWorker({ conport: CONPORT, orca: ['orca'], git: ['git'] })

export default function activate(orca: OrcaWorkerApi): void {
  worker.activate(orca)
}

export function deactivate(): void {
  worker.deactivate()
}
