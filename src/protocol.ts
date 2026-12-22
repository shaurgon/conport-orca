// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// The data shapes are the JSON the `conport sdd list --json` and `conport epic ... --json`
// commands print.

/** A refusal of the conport CLI (or of orca), shown to the person as is. */
export interface Refusal {
  code: string
  message: string
  /** The one thing to do about it; empty when the refusal names none. */
  action: string
}

/** What every worker answer is: the data, or the refusal that stands in its place. */
export type Result<T> = { ok: true; data: T } | { ok: false; error: Refusal }

/** A repository and its ConPort project. */
export interface RepoContext {
  /** The main working tree of the repository. */
  root: string
  /** The project as written in the settings or by the person: a handle or a name. */
  project: string | null
  /**
   * Where `project` came from: `file` — `.conport.json` or `.conport.local.json` of the main
   * working tree; `repository` — `CONPORT_PROJECT_NAME` in its `.claude/settings.local.json`, the
   * old place; `stored` — the binding the panel remembered. `file` with no project: a settings
   * file is there but broken, or git could not tell about the repository, so no project is named
   * and nothing stands in for it until the lines are fixed.
   */
  source: 'file' | 'repository' | 'stored' | null
  /** What the person should know about the settings files, each line naming the one thing to do. */
  lines: string[]
  /**
   * Whether the repository's own files were read for the project. False for a submodule or a
   * worktree of a bare repository, which has no main working tree (only the binding names its
   * project); when git could not tell about the repository (no project at all); and for an Orca
   * project of kind `folder`, which is never read.
   */
  filesRead: boolean
}

/** A project of Orca's sidebar, as `orca repo list` names it, with its ConPort project. */
export interface OrcaProject extends RepoContext {
  /** The name Orca shows for it. */
  name: string
  /** A folder without git cannot run an epic. */
  kind: 'git' | 'folder'
  /** The repository of the workspace in focus. */
  focused: boolean
}

/** The milestone of an epic, as `conport epic list` names it. */
export interface Milestone {
  id: number
  title: string
  /** The place of the milestone in the roadmap: the lower, the sooner. */
  sequence: number
  is_release: boolean
  /** A release whose every epic is closed. */
  ready_to_close: boolean
  /** How many epics of the milestone are open. */
  open_epics: number
}

/** The status of a root task of ConPort that a row of `conport sdd list` shows. */
export type OpenStatus = 'TODO' | 'IN_PROGRESS' | 'REVIEW' | 'BLOCKED'

/**
 * The person who leads a task, as `conport sdd list` names one: a handle, the email when the
 * person has one, and whether the person has left the team.
 */
export interface Assignee {
  handle: string
  email: string | null
  former_member: boolean
}

/**
 * Who leads a row: null for nobody. Absent in a Private Team and from the answer of a CLI older
 * than the field.
 */
interface Led {
  assignee?: Assignee | null
}

/**
 * An idea — a root task with no spec — or an open task of an epic outside SDD, as
 * `conport sdd list` names it. `updated_at` comes with a task in progress: the time of its last
 * change, which a session that leads it renews.
 */
export interface IdeaRow extends Led {
  id: number
  kind: 'task' | 'bug'
  title: string
  status: OpenStatus
  updated_at?: string
  /** 1 critical … 5 idle. */
  priority: number
  /** In progress after a review that asked for changes: its fixes are due, it is not taken. */
  changes_requested: boolean
}

/** An open epic with its spec and its plan: the section In work. */
export interface InWorkRow extends Led {
  id: number
  title: string
  status: EpicTaskStatus
  updated_at?: string
  /** The tasks of the epic: those not closed, of all. */
  progress: { open: number; total: number }
  milestone: Milestone | null
  /** Every task closed and the newest readiness entry of the core says it is ready to merge. */
  ready: boolean
  /** Why the epic cannot start (several specs or plans); null when it can. */
  reason: string | null
  /** The spec of the epic; the epic inherits the terminal its plan was written in. */
  spec: number | null
  /** The idea the spec clarifies; the epic inherits the terminal of that idea. */
  idea: number | null
}

/**
 * A spec without a plan: a document tagged `awaiting-plan` (`epic` null, `status` null), or an
 * epic with a spec and no plan (`epic` its number, `status` its status).
 */
export interface SpecRow extends Led {
  doc: number
  title: string
  /** The idea the spec clarifies; null when it clarifies none. */
  idea: number | null
  /** The priority of that idea; 3 without one. */
  priority: number
  epic: number | null
  status: EpicTaskStatus | null
  updated_at?: string
}

/** A proposal of the team waiting for an answer. */
export interface ProposalRow {
  doc: number
  title: string
  author: string | null
}

/** An open epic without a spec, with its open tasks: the section Outside SDD. */
export interface OutsideRow extends Led {
  id: number
  title: string
  status: EpicTaskStatus
  updated_at?: string
  milestone: Milestone | null
  progress: { open: number; total: number }
  tasks: IdeaRow[]
}

/** `conport sdd list --json`: the work of the project by the stages of SDD, each in the order to show it. */
export interface SddList {
  /** The handle of the project. */
  project: string
  in_work: InWorkRow[]
  specs: SpecRow[]
  ideas: IdeaRow[]
  proposals: ProposalRow[]
  /** Proposals whose state line the CLI could not read, with why. */
  skipped_proposals: Array<{ doc: number; reason: string }>
  outside: OutsideRow[]
  /**
   * The open root tasks the list read and shows in no section (an idea a spec clarifies): the
   * light read can name them. Absent from the answer of a CLI older than the field.
   */
  unlisted?: number[]
  /** The caller's handle, null when the CLI could not name the caller; absent in a Private Team. */
  me?: string | null
}

/** What an agent was started for, as a launch of `conport orca` records it. */
export type LaunchMode = 'idea' | 'spec' | 'epic' | HandMode

/** An agent started on this machine whose terminal is live, from this panel or from a terminal. */
export interface Launch {
  /** `task-N`, `doc-N`, `plan-N` (the plan of epic N) or `epic-N`. */
  row: string
  mode: LaunchMode
  agent: string
  terminal: string
}

/** `conport orca taken --json`: the root tasks in progress, read without documents or links, and the live launches of this machine. */
export interface TakenList {
  /** The handle of the project. */
  project: string
  taken: Array<{ id: number; kind: 'task' | 'bug' | 'epic'; updated_at: string } & Led>
  launches: Launch[]
}

/** The live terminal of a row, with what its agent was started for; `mode` null when nothing tells. */
export interface RowSession {
  terminal: string | null
  mode: LaunchMode | null
}

/**
 * A row of the panel a terminal can belong to: an idea, a spec document — with the idea it
 * clarifies, whose terminal it inherits — an epic — with the spec and the idea it was made from,
 * whose terminals it inherits — or a task outside SDD.
 */
export type RowRef =
  | { kind: 'idea'; id: number }
  | { kind: 'spec'; doc: number; idea: number | null }
  | { kind: 'epic'; id: number; spec: number | null; idea: number | null }
  | { kind: 'task'; id: number }

/**
 * Names a row of a project. `project` is the handle `conport sdd list` answered with: the
 * terminals of the rows are kept under it, and a name is refused with `project_not_handle`.
 */
export interface RowTarget {
  project: string
  root: string
  row: RowRef
}

/**
 * What the person said yes to, passed to the start of the CLI. `takeOver`: another person leads
 * the row, and the agent is told it may take the task over (`--take-over`). `again`: the row is
 * taken, or an earlier start of it was cut short, and one more agent is started (`--again`).
 * Both absent on a plain start, which the CLI refuses then.
 */
export interface StartWord {
  takeOver?: boolean
  again?: boolean
}

/** What an agent is handed a task for: to do it, to review the work done, or to fix what the review found. */
export type HandMode = 'do' | 'review' | 'fix'

/** `conport epic agents --json` */
export interface AgentKind {
  id: string
  label: string
  command: string
  found: boolean
}

/** The subagent type of the epic's harness chosen for each role of an epic. */
export interface Roles {
  implementer: string
  reviewer: string
  gapHunter: string
  finalReviewer: string
}

/** Names the epic a request is about. */
export interface EpicRef {
  /**
   * The project: its handle, or the name the person wrote where the CLI resolves it. The
   * requests about what was started — `epic.start`, `epic.session`, `rows.sessions` and
   * `terminal.show` — take the handle only (`project` of `SddList`) and refuse
   * anything else with `project_not_handle`.
   */
  project: string
  root: string
  epic: number
}

/**
 * What is chosen for an epic and whether its session is alive. Of a live session the harness and the
 * roles are its own, whoever started it. Else the choice is what the last start of the epic from the
 * panel remembered; an epic never started answers the defaults. An epic is done one way
 * only: by the SDD skill in the working copy of its branch `epic-<N>`.
 */
export interface EpicSession {
  harness: string
  roles: Roles
  /** The path of the working copy on the branch `epic-<N>`; null when there is none. */
  worktree: string | null
  alive: boolean
  /** The terminal of the live session, as orca lists it; null when no session is alive. */
  terminal: string | null
}

export type EpicTaskStatus = 'TODO' | 'IN_PROGRESS' | 'REVIEW' | 'BLOCKED' | 'PARKED' | 'DONE' | 'CANCELLED'

/** A task of an epic, as ConPort names it. */
export interface EpicTask {
  id: number
  title: string
  status: EpicTaskStatus
}

/** A subagent type of a harness, as `conport epic subagents` names it. */
export interface Subagent {
  type: string
  source: 'plugin' | 'user' | 'project'
  /** The plugin the type comes from; null for the user's and the project's. */
  plugin: string | null
  description: string
}

/** `conport epic subagents --harness <kind> --json` */
export interface SubagentList {
  harness: string
  /** False for a harness that has no subagents with types. */
  typed: boolean
  subagents: Subagent[]
}

declare module 'orca' {
  interface PluginRequests {
    /** The projects of Orca's sidebar in its order, each with its ConPort project. */
    'projects.list': { output: Result<OrcaProject[]> }
    /** Remembers the project the person typed for this repository. */
    'project.set': { input: { root: string; project: string }; output: Result<RepoContext> }
    /** Forgets the remembered project, so the panel asks again. */
    'project.forget': { input: { root: string }; output: Result<RepoContext> }
    /** The work of the project by the stages of SDD: `conport sdd list`. */
    'sdd.list': { input: { project: string; root: string }; output: Result<SddList> }
    /** The root tasks in progress and the live launches of this machine, the light read: `conport orca taken`. */
    'sdd.taken': { input: { project: string; root: string }; output: Result<TakenList> }
    /**
     * The address of the project in the ConPort dashboard, in the team that holds it: a spec is
     * opened there. `project` is the handle `sdd.list` answered with.
     */
    'project.page': { input: { project: string; root: string }; output: Result<{ url: string }> }
    /**
     * The agent kinds the CLI knows and the agent last chosen in this project to start an idea or
     * a spec or to take a task. The choice an earlier release kept under `prepare:<project>` is
     * read once and moved to `launcher:<project>`.
     */
    'agents.get': {
      input: { project: string; root: string }
      output: Result<{ agents: AgentKind[]; launcher?: string | null }>
    }
    /**
     * Opens a terminal in the repository root with the chosen agent, told to work the idea through
     * with the person. The agent is remembered for the project; the launch is recorded by the CLI.
     */
    'idea.start': { input: { project: string; root: string; task: number; agent: string } & StartWord; output: Result<{ terminal: string }> }
    /**
     * Accepts a proposal of the team — its idea is found or made — and starts that idea as
     * `idea.start` does. A refused accept opens nothing.
     */
    'proposal.start': {
      input: { project: string; root: string; doc: number; agent: string } & StartWord
      output: Result<{ terminal: string; task: number }>
    }
    /**
     * Opens a terminal in the repository root with the chosen agent, told to write the plan of a
     * spec — a document or the epic that has it — and build it; the branch of the main working copy
     * is the base of the epic. The agent is remembered for the project.
     */
    'spec.start': {
      input: { project: string; root: string; target: { doc: number } | { epic: number }; agent: string } & StartWord
      output: Result<{ terminal: string }>
    }
    /** Declines a proposal of the team with the reason the person wrote; no agent is started. */
    'proposal.decline': { input: { project: string; root: string; doc: number; reason: string }; output: Result<null> }
    /**
     * The terminals of the live sessions of the rows, in their order, found anew by
     * `conport orca session`: the one opened for the row, whoever started it, while an agent runs
     * in it; an epic's own first, then that of its plan, its spec, its idea. A row that cannot be
     * told has none.
     */
    'rows.sessions': { input: { project: string; root: string; rows: RowRef[] }; output: Result<RowSession[]> }
    /**
     * Starts an epic by the SDD skill with the harness chosen for it: finds or creates the working
     * copy of the branch `epic-<N>` and opens the harness there with the task of the epic. The
     * harness and the roles are remembered for the epic.
     */
    'epic.start': {
      input: EpicRef & { harness: string; roles: Roles } & StartWord
      output: Result<{ terminal: string; worktree: string }>
    }
    /**
     * The harness and the roles of an epic, and whether its session is alive: orca is asked for
     * its working copies and terminals, ConPort is not. `project` is the handle the SDD list
     * answered with; a name is refused, since a start remembers by the handle.
     */
    'epic.session': { input: EpicRef; output: Result<EpicSession> }
    /** Every task of an epic in ConPort, by its number, the cancelled ones last. */
    'epic.tasks': { input: EpicRef; output: Result<EpicTask[]> }
    /** The subagent types of a harness, read in the repository root. */
    'subagents.get': { input: { root: string; harness: string }; output: Result<SubagentList> }
    /**
     * Brings the terminal of a row's live session to the front, found anew by the rule of
     * `rows.sessions`; refused when the row has none. `project` is the handle.
     */
    'terminal.show': { input: RowTarget; output: Result<null> }
    /**
     * Opens a terminal in the repository root with the chosen agent, told to do a task of an epic
     * outside SDD, or to review or fix the work done on it or on an idea.
     */
    'task.hand': {
      input: { project: string; root: string; task: number; agent: string; mode: HandMode } & StartWord
      output: Result<{ terminal: string }>
    }
  }
}
