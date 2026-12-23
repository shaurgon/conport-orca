// The command lines of the conport CLI and how its answers read. No Node imports: pure.
import type { HandMode, IdeaRow, Refusal, Result, Roles, RowRef, StartWord } from './protocol'
import { PLUGIN_VERSION } from './version'

/** The conport CLI release the panel runs: kept equal to the CLI of the same repository. */
export const CLI_VERSION = '0.25.0'

/** How the CLI is started, as the person would type it. */
export const CONPORT = ['npx', '-y', `conport@${CLI_VERSION}`, `--caller=conport-orca/${PLUGIN_VERSION}`]

/** A child process's exit, or why it never ran. */
export interface ProcessResult {
  code: number | null
  stdout: string
  stderr: string
  /** Set when the process could not be started or was killed for running too long. */
  failure?: string
  /** It was started, and killed for running too long: what it did is not known. */
  timedOut?: true
}

/**
 * The agent kinds that take their first request as a positional argument and start a talk with
 * it: only these can be started with a task — an idea, a spec, a task, an epic. Others read that
 * argument as something else (a folder).
 */
export const TASK_AGENTS: readonly string[] = ['claude', 'codex', 'cursor']

/** The arguments of `conport sdd list`: the stages of the project, read in full. */
export function sddListArgs(project: string): string[] {
  return ['sdd', 'list', '-p', project, '--json']
}

/** What every `conport orca` command line of the panel names: the project by its handle, and the repository. */
interface OrcaPlace {
  project: string
  root: string
}

/** The place of a command that looks for the terminal of a row. */
interface OrcaRowPlace extends OrcaPlace {
  /** The terminals an earlier release of the panel remembered, as `<row>=<terminal>`. */
  earlier?: readonly string[]
}

const placeArgs = ({ project, root, earlier = [] }: OrcaRowPlace): string[] => [
  '-p', project, '--root', root, ...earlier.flatMap((pair) => ['--earlier', pair]), '--json'
]

/** The arguments of `conport orca taken`: the root tasks in progress and the live launches of this machine, the light read. */
export function orcaTakenArgs(i: OrcaPlace): string[] {
  return ['orca', 'taken', ...placeArgs({ project: i.project, root: i.root })]
}

/**
 * A row as `conport orca` takes it: itself, then what it goes on from. The slash tells the CLI
 * that this is known, so ConPort is not asked.
 */
export function rowArg(row: RowRef): string {
  if (row.kind === 'spec') return `doc-${row.doc}/${row.idea === null ? '' : `task-${row.idea}`}`
  if (row.kind !== 'epic') return `task-${row.id}/`
  const from = [...(row.spec === null ? [] : [`doc-${row.spec}`]), ...(row.idea === null ? [] : [`task-${row.idea}`])]
  return `epic-${row.id}/${from.join('/')}`
}

/** The arguments of `conport orca session`: the live terminals of the rows, answered in their order. */
export function orcaSessionArgs(i: OrcaRowPlace & { rows: readonly RowRef[] }): string[] {
  return ['orca', 'session', ...i.rows.map(rowArg), ...placeArgs(i)]
}

/** The arguments of `conport orca show`: the live terminal of a row comes to the front. */
export function orcaShowArgs(i: OrcaRowPlace & { row: RowRef }): string[] {
  return ['orca', 'show', rowArg(i.row), ...placeArgs(i)]
}

/** What an agent is started on. */
export type StartOf =
  | { command: 'idea'; task: number }
  | { command: 'proposal'; doc: number }
  | { command: 'spec'; target: { doc: number } | { epic: number } }
  | { command: 'task'; task: number; mode: HandMode }
  | { command: 'epic'; epic: number; harness: string; roles: Roles }

/**
 * The arguments of `conport orca idea|proposal|spec|task|epic`: the CLI opens the agent in a
 * terminal of Orca, and `--focus` brings it to the front, for a person started it. `agentFound`:
 * Orca runs this agent kind, though its command may not be on the PATH of the app. Only Claude
 * Code is told the subagent types of an epic: another harness works by the role texts of the CLI.
 */
export function orcaStartArgs(i: OrcaRowPlace & { of: StartOf; agent: string; agentFound?: boolean } & StartWord): string[] {
  const { of } = i
  const what = ((): string[] => {
    switch (of.command) {
      case 'idea':
        return ['idea', String(of.task)]
      case 'proposal':
        return ['proposal', `doc-${of.doc}`]
      case 'spec':
        return ['spec', 'doc' in of.target ? `doc-${of.target.doc}` : `task-${of.target.epic}`]
      case 'task':
        return ['task', String(of.task), '--mode', of.mode]
      case 'epic': {
        const { implementer, reviewer, gapHunter, finalReviewer } = of.roles
        const types = ['--implementer', implementer, '--reviewer', reviewer, '--gap-hunter', gapHunter, '--final-reviewer', finalReviewer]
        return ['epic', String(of.epic), ...(of.harness === 'claude' ? types : [])]
      }
    }
  })()
  return [
    'orca', ...what, '--agent', i.agent,
    ...(i.agentFound === true ? ['--agent-found'] : []),
    ...(i.takeOver === true ? ['--take-over'] : []),
    ...(i.again === true ? ['--again'] : []),
    '--focus', ...placeArgs(i)
  ]
}

/** The arguments of `conport proposal decline`, with the reason the proposal is answered with. */
export function proposalDeclineArgs(i: { doc: number; project: string; reason: string }): string[] {
  return ['proposal', 'decline', `doc-${i.doc}`, '-p', i.project, '--reason', i.reason, '--json']
}

/** The subagent type each role of an epic starts with: the types of the conport plugin. */
export const DEFAULT_ROLES: Roles = {
  implementer: 'conport:sdd-implementer',
  reviewer: 'conport:sdd-task-reviewer',
  gapHunter: 'conport:sdd-gap-hunter',
  finalReviewer: 'conport:sdd-final-reviewer'
}

/** The subagent type of a fix round whose implementer is gone: never chosen. */
export const FIXER_TYPE = 'conport:sdd-fixer'

/**
 * The form of a project handle. The panel never shows one as the name of a project, and the
 * worker keeps what is chosen for an epic under it.
 */
export const HANDLE_FORM = /^pr[a-hjkmnp-z2-9]{8}$/

/** A subagent type is a plain name: it goes into the text of a task and into a command line. */
export const ROLE_TYPE_FORM = /^[\w.:-]+$/

/**
 * What a task can be handed to an agent for: a todo one to do, one in review to review, one in
 * progress that its review sent back to fix; null for one an agent is at or one that is blocked.
 */
export function handMode(task: Pick<IdeaRow, 'status' | 'changes_requested'>): HandMode | null {
  if (task.status === 'TODO') return 'do'
  if (task.status === 'REVIEW') return 'review'
  return task.changes_requested ? 'fix' : null
}

function parseJson(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return undefined
  }
}

function asRefusal(value: unknown): Refusal | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const body = value as { ok?: unknown; error?: unknown }
  if (body.ok !== false || typeof body.error !== 'object' || body.error === null) return undefined
  const error = body.error as Record<string, unknown>
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  // The CLI adds an action of its own to a refusal of orca, worded for a terminal: the panel has its words.
  const action = error.program === 'orca' ? '' : text(error.action)
  return { code: text(error.code) || 'refused', message: text(error.message), action }
}

/** `<code>: <what> — <one action>`, the line a refusing command prints to its error stream. */
function refusalLine(stderr: string, exit: number | null): Refusal {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean)
  const last = lines.at(-1) ?? ''
  const match = /^([\w.-]+):\s*(.+?)\s+—\s+(.+)$/.exec(last)
  if (match) return { code: match[1] ?? '', message: match[2] ?? '', action: match[3] ?? '' }
  return { code: 'cli_failed', message: last || `exit code ${exit}`, action: '' }
}

/**
 * Reads what a `--json` command answered: its JSON on success, its refusal otherwise —
 * `{"ok": false, "error": {code, message, action}}` on standard output, or else the one line
 * of the error stream.
 */
export function interpret(program: string, result: ProcessResult, executable = program): Result<unknown> {
  if (result.timedOut) {
    return {
      ok: false,
      error: { code: 'no_answer', message: `${program} gave ${result.failure ?? 'no answer in time'}`, action: 'Check the network and that Orca is running, then press Refresh.' }
    }
  }
  if (result.failure !== undefined) {
    return {
      ok: false,
      error: {
        code: 'spawn_failed',
        message: `${executable}: ${result.failure}`,
        action:
          `${executable === 'npx' || executable === 'node' ? 'Install Node.js and make' : 'Make'} ${executable} visible ` +
          "on the Orca app's PATH, not only the terminal's; then restart Orca."
      }
    }
  }
  const body = parseJson(result.stdout)
  const refusal = asRefusal(body)
  if (refusal) return { ok: false, error: refusal }
  if (result.code !== 0) return { ok: false, error: refusalLine(result.stderr, result.code) }
  if (body === undefined) {
    return {
      ok: false,
      error: { code: 'bad_output', message: `${program} did not answer with JSON`, action: `Update ${program}.` }
    }
  }
  return { ok: true, data: body }
}
