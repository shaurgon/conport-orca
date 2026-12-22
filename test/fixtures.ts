// Answers of `conport sdd list --json` and `conport epic ... --json` in the shape the CLI prints them, one of `orca worktree list --json` in the shape Orca prints it, and
// answers of the worker about an epic, for the tests and the check scenarios.
import { DEFAULT_ROLES } from '../src/cli'
import type {
  AgentKind,
  EpicSession,
  EpicTask,
  Milestone,
  Refusal,
  SddList,
  SubagentList,
  TakenList
} from '../src/protocol'

export const HANDLE = 'prk7m2qx9d'

/** A release milestone with two of its epics open. */
export const RELEASE: Milestone = {
  id: 3,
  title: 'Release 2.4',
  sequence: 2,
  is_release: true,
  ready_to_close: false,
  open_epics: 2
}

/**
 * `conport sdd list --json`: an epic In work taken from another client, one waiting to start
 * made from spec 20 of idea 5, a tagged spec and an epic with a spec and no plan, ideas in each
 * state a row shows, a proposal, one proposal the CLI could not read and a service epic.
 */
export const SDD_LIST: SddList = {
  project: HANDLE,
  in_work: [
    {
      id: 7,
      title: 'Search by meaning',
      status: 'IN_PROGRESS',
      updated_at: '2026-11-16T09:12:00Z',
      progress: { open: 5, total: 6 },
      milestone: RELEASE,
      ready: false,
      reason: null,
      spec: 18,
      idea: null
    },
    {
      id: 15,
      title: 'Offline mode',
      status: 'TODO',
      progress: { open: 4, total: 4 },
      milestone: null,
      ready: false,
      reason: null,
      spec: 20,
      idea: 5
    }
  ],
  specs: [
    { doc: 30, title: 'Archive export', idea: 6, priority: 2, epic: null, status: null },
    { doc: 22, title: 'Audit log', idea: null, priority: 3, epic: 9, status: 'TODO' }
  ],
  ideas: [
    { id: 41, kind: 'task', title: 'Rotate the backup key', status: 'TODO', priority: 2, changes_requested: false },
    { id: 43, kind: 'bug', title: 'Check the backups', status: 'IN_PROGRESS', updated_at: '2026-11-16T10:00:00Z', priority: 3, changes_requested: false },
    { id: 46, kind: 'task', title: 'Simplify the search answer', status: 'IN_PROGRESS', updated_at: '2026-11-15T18:30:00Z', priority: 3, changes_requested: true },
    { id: 42, kind: 'task', title: 'Compare the metrics after the release', status: 'REVIEW', priority: 3, changes_requested: false },
    { id: 47, kind: 'task', title: 'Read the old exports', status: 'BLOCKED', priority: 4, changes_requested: false }
  ],
  proposals: [{ doc: 301, title: 'Proposal: Search in the archive', author: 'Anna' }],
  skipped_proposals: [{ doc: 302, reason: 'no state line' }],
  outside: [
    {
      id: 50,
      title: 'Checks after the release',
      status: 'TODO',
      milestone: null,
      progress: { open: 1, total: 1 },
      tasks: [{ id: 51, kind: 'task', title: 'Compare the latency', status: 'TODO', priority: 2, changes_requested: false }]
    }
  ]
}

/** A project with nothing in any stage. */
export const EMPTY_SDD: SddList = { project: HANDLE, in_work: [], specs: [], ideas: [], proposals: [], skipped_proposals: [], outside: [] }

/** `conport orca taken --json`: no live launch, and the root tasks in progress, the epic and the ideas of SDD_LIST. */
export const TAKEN: TakenList = {
  project: HANDLE,
  taken: [
    { id: 7, kind: 'epic', updated_at: '2026-11-16T09:12:00Z' },
    { id: 43, kind: 'bug', updated_at: '2026-11-16T10:00:00Z' },
    { id: 46, kind: 'task', updated_at: '2026-11-15T18:30:00Z' }
  ],
  launches: []
}

export const AGENTS: { agents: AgentKind[] } = {
  agents: [
    { id: 'claude', label: 'Claude Code', command: 'claude', found: true },
    { id: 'codex', label: 'Codex', command: 'codex', found: true },
    { id: 'gemini', label: 'Gemini CLI', command: 'gemini', found: false }
  ]
}

/** A third harness, found on the machine. */
export const CURSOR: AgentKind = { id: 'cursor', label: 'Cursor', command: 'cursor-agent', found: true }

/** As the CLI words it, in English. */
export const NO_KEY: Refusal = {
  code: 'no_api_key',
  message: 'CONPORT_API_KEY is not set',
  action: 'put CONPORT_API_KEY=<key> in ~/.config/conport/.env'
}

/** The tasks of an epic in the order ConPort lists them, one in each of the seven statuses. */
export const EPIC_TASKS: EpicTask[] = [
  { id: 30, title: 'Drop the old index', status: 'CANCELLED' },
  { id: 36, title: 'Measure the search', status: 'PARKED' },
  { id: 31, title: 'Store the embeddings', status: 'DONE' },
  { id: 35, title: 'Rank the answers', status: 'TODO' },
  { id: 32, title: 'Build the index', status: 'REVIEW' },
  { id: 34, title: 'Read the queries', status: 'BLOCKED' },
  { id: 33, title: 'Search by a phrase', status: 'IN_PROGRESS' }
]

/** `conport epic subagents --harness claude --json`: the types of the conport plugin and one of each other source. */
export const SUBAGENTS: SubagentList = {
  harness: 'claude',
  typed: true,
  subagents: [
    { type: 'conport:sdd-implementer', source: 'plugin', plugin: 'conport', description: 'Implements one task of a plan' },
    { type: 'conport:sdd-task-reviewer', source: 'plugin', plugin: 'conport', description: 'Reviews one task' },
    { type: 'conport:sdd-gap-hunter', source: 'plugin', plugin: 'conport', description: 'Looks for what the plan missed' },
    { type: 'conport:sdd-final-reviewer', source: 'plugin', plugin: 'conport', description: 'Reviews the whole branch' },
    { type: 'conport:sdd-fixer', source: 'plugin', plugin: 'conport', description: 'Fixes what a review found' },
    { type: 'sdd-task-reviewer', source: 'user', plugin: null, description: 'Reviews one task' },
    { type: 'gap-hunter', source: 'project', plugin: null, description: 'Looks for what the plan missed' }
  ]
}

/** What a harness without typed subagents answers. */
export const untyped = (harness: string): SubagentList => ({ harness, typed: false, subagents: [] })

/** `epic.session` of an epic never started: the defaults, no working copy, no session. */
export const session = (extra: Partial<EpicSession> = {}): EpicSession => ({
  harness: 'claude',
  roles: DEFAULT_ROLES,
  worktree: null,
  alive: false,
  terminal: null,
  ...extra
})

/** The working copy of epic 7 is there and no agent is in it. */
export const SESSION_COPY: EpicSession = session({ worktree: '/work/shop/.claude/worktrees/shop/epic-7' })

/** An agent works in the working copy of epic 7. */
export const SESSION_ALIVE: EpicSession = { ...SESSION_COPY, alive: true, terminal: 'term-epic-7' }
