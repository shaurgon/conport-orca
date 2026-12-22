// The worker against the fake conport and orca executables (test/fake-cli.mjs): every call
// spawns a real child process, as in Orca.
// The assert of orca/testing is Node's, but its typings leave doesNotMatch out.
import { doesNotMatch } from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import {
  AGENTS,
  EPIC_TASKS,
  HANDLE,
  NO_KEY,
  SDD_LIST,
  SUBAGENTS,
  TAKEN
} from '../test/fixtures'
import {
  type FakeAnswer,
  type FakeDirs,
  fake,
  json,
  until
} from '../test/fake'
import {
  DEFAULT_ROLES,
  HANDLE_FORM,
  interpret,
  orcaSessionArgs,
  orcaShowArgs,
  orcaStartArgs,
  orcaTakenArgs,
  proposalDeclineArgs,
  sddListArgs
} from './cli'
import { runProcess } from './exec'
import type { EpicTask, HandMode, Roles, RowRef } from './protocol'
import { launchRefusal, proposalFailure, proposalRefusal, refusalText } from './text'

/** What `conport orca epic` answers once the agent is open, and what `session` answers of it. */
const STARTED = { ok: true, row: 'epic-7', mode: 'epic', agent: 'claude', terminal: 'term-epic', worktree: '/copies/epic-7', shown: true }
const EPIC_SESSION = { row: 'epic-7', at: 'epic-7', terminal: 'term-epic', mode: 'epic', agent: 'claude', worktree: '/copies/epic-7', copy: '/copies/epic-7', unfinished: false }
/** A row without a live terminal. */
const NO_SESSION = { row: 'epic-7', at: null, terminal: null, mode: null, agent: null, worktree: null, copy: null, unfinished: false }

const ROLES = { implementer: 'codex', reviewer: 'claude', gapHunter: 'claude', finalReviewer: 'gemini' }

function writeSettings(dir: string, value: unknown): void {
  mkdirSync(join(dir, '.claude'), { recursive: true })
  writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify(value))
}

const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), '..', 'orca-plugin.json')

/**
 * Records the timers set while it is on that are neither fired nor cleared: what a worker leaves
 * scheduled after it answered. Real delays: a timer seconds away still counts as pending.
 */
function pendingTimers() {
  const real = { setTimeout, clearTimeout, setInterval, clearInterval }
  const pending = new Map<unknown, number>()
  const wrap = (set: typeof setTimeout | typeof setInterval, repeats: boolean) =>
    ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const handle: unknown = set(
        (...a: unknown[]) => {
          if (!repeats) pending.delete(handle)
          fn(...a)
        },
        ms,
        ...args
      )
      pending.set(handle, ms ?? 0)
      return handle
    }) as typeof setTimeout
  const clear = (fn: (handle: never) => void) => (handle: unknown) => {
    pending.delete(handle)
    fn(handle as never)
  }
  globalThis.setTimeout = wrap(real.setTimeout, false)
  globalThis.setInterval = wrap(real.setInterval, true) as unknown as typeof setInterval
  globalThis.clearTimeout = clear(real.clearTimeout) as typeof clearTimeout
  globalThis.clearInterval = clear(real.clearInterval) as typeof clearInterval
  return {
    delays: (): number[] => [...pending.values()],
    restore: (): void => {
      Object.assign(globalThis, real)
    }
  }
}

test('the worker polls nothing and shows no status bar item', async () => {
  // An epic with a live session and tasks in progress: the worker reads them when asked, never by
  // itself. The panel times its reads of the list; the worker keeps no timer of its own.
  const f = fake(
    [
      { match: 'orca taken', stdout: json(TAKEN) },
      { match: 'orca session', stdout: json({ sessions: [EPIC_SESSION] }) },
      { match: 'orca show', stdout: json({ ok: true, terminal: 'term-epic' }) },
      { match: 'orca epic', stdout: json(STARTED) },
      { match: 'sdd list', stdout: json(SDD_LIST) },
      { match: 'epic agents', stdout: json(AGENTS) },
      { match: 'api tasks list', stdout: json({ tasks: EPIC_TASKS, total: EPIC_TASKS.length }) },
      { match: 'epic subagents', stdout: json(SUBAGENTS) }
    ]
  )
  const host = f.host({ 'agents.list': { agents: [] } }, { [`session:${HANDLE}:7`]: { terminal: 'term-epic' } })
  const timers = pendingTimers()
  try {
    const worker = await mountWorker(f.worker, { host })
    const epic = { project: HANDLE, root: f.root, epic: 7 }
    const row: RowRef = { kind: 'epic', id: 7, spec: null, idea: null }
    const answers = [
      await worker.request('sdd.list', { project: HANDLE, root: f.root }),
      await worker.request('sdd.taken', { project: HANDLE, root: f.root }),
      await worker.request('agents.get', { project: HANDLE, root: f.root }),
      await worker.request('epic.session', epic),
      await worker.request('epic.tasks', epic),
      await worker.request('subagents.get', { root: f.root, harness: 'claude' }),
      await worker.request('terminal.show', { project: HANDLE, root: f.root, row }),
      await worker.request('epic.start', { ...epic, harness: 'claude', roles: DEFAULT_ROLES })
    ]
    // Every request did its work: a refusal would leave nothing to schedule and prove nothing.
    assert.deepEqual(answers.map((answer) => answer.ok), [true, true, true, true, true, true, true, true], JSON.stringify(answers))
    // Nothing is left scheduled once the answers are in: no read waits its turn, however far off.
    assert.deepEqual(timers.delays(), [])
    // Each read of ConPort was asked for by one request: none is repeated behind it.
    assert.deepEqual(f.conportCalls().map((call) => call.slice(0, 2).join(' ')), [
      'sdd list', 'orca taken', 'epic agents', 'orca session', 'api tasks', 'epic subagents', 'orca show', 'orca epic'
    ])
    assert.deepEqual(worker.posts, [])
    assert.deepEqual(host.callsOf('statusBar.update'), [])
    assert.deepEqual(host.callsOf('notifications.show'), [])
    await worker.deactivate()
  } finally {
    timers.restore()
  }
  // Nor does the manifest ask for a status bar item, an event or notifications.
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
    contributes: Record<string, unknown>
    capabilities: Array<{ kind: string }>
  }
  assert.deepEqual(Object.keys(manifest.contributes), ['panels'])
  assert.deepEqual(manifest.capabilities.map((c) => c.kind).filter((k) => k.startsWith('notifications')), [])
})

type Worker = Awaited<ReturnType<typeof mountWorker>>

/** The fake repository as `projects.list` names it. */
const shop = (root: string, focused: boolean) => ({
  name: 'repo',
  root,
  kind: 'git',
  project: 'shop-api',
  source: 'repository',
  lines: [],
  filesRead: true,
  focused
})

/** The roots `projects.list` marks as in focus; the list itself must answer. */
async function focusedRoots(worker: Worker): Promise<string[]> {
  const answer = await worker.request('projects.list')
  assert.equal(answer.ok, true, JSON.stringify(answer))
  return answer.ok ? answer.data.filter((p) => p.focused).map((p) => p.root) : []
}

/** The orca calls made to find the focus: all but the list of repositories. */
const focusCalls = (f: ReturnType<typeof fake>): string[][] => f.orcaCalls().filter((c) => c[0] !== 'repo')

test('project comes from CONPORT_PROJECT_NAME of the repository settings', async () => {
  const f = fake([])
  // The settings of the main working tree count, not those of the focused worktree.
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
  writeSettings(f.focused, { env: { CONPORT_PROJECT_NAME: 'somewhere-else' } })
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('projects.list'), { ok: true, data: [shop(f.root, true)] })
  await worker.deactivate()
})

/** What `projects.list` says of the fake repository: its project, where it came from and the settings lines. */
async function contextOfRepo(worker: Worker): Promise<unknown> {
  const answer = await worker.request('projects.list')
  if (!answer.ok) return answer
  return answer.data.map(({ project, source, lines }) => ({ project, source, lines }))
}

/** git of a repository whose personal settings file is untracked and ignored. */
const localIgnored = ({ root }: FakeDirs): FakeAnswer[] => [
  { match: `-C ${root} ls-files --error-unmatch -- .conport.local.json`, code: 1 },
  { match: `-C ${root} check-ignore -q -- .conport.local.json`, code: 0 }
]

test('project comes from .conport.json of the main working tree', async () => {
  const f = fake([])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ $schema: 'https://conport.app/schema/conport.json', project_name: 'shop-api' }))
  // The old place and the remembered binding lose to the file; the focused worktree is not read.
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'old-place' } })
  mkdirSync(f.focused, { recursive: true })
  writeFileSync(join(f.focused, '.conport.json'), JSON.stringify({ project_name: 'somewhere-else' }))
  const worker = await mountWorker(f.worker, { host: f.host({}, { [`project:${f.root}`]: 'remembered' }) })
  assert.deepEqual(await contextOfRepo(worker), [{ project: 'shop-api', source: 'file', lines: [] }])
  // Git is asked only whether the root has a main working tree: with no personal file, not about one.
  assert.deepEqual(f.gitCalls(), [['-C', f.root, 'rev-parse', '--show-toplevel', '--git-common-dir']])
  await worker.deactivate()
})

test('the local settings file of the main working tree overrides it', async () => {
  const f = fake([], [], localIgnored)
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  // Written by a Windows editor: a byte order mark and CRLF line ends read as any file.
  writeFileSync(join(f.root, '.conport.local.json'), '﻿{\r\n  "project_name": "mine"\r\n}\r\n')
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await contextOfRepo(worker), [
    { project: 'mine', source: 'file', lines: ['project_name from .conport.local.json (mine) overrides .conport.json (shop-api)'] }
  ])
  // Whether the personal file is ignored is asked in the working tree that holds it.
  assert.deepEqual(f.gitCalls(), [
    ['-C', f.root, 'rev-parse', '--show-toplevel', '--git-common-dir'],
    ['-C', f.root, 'ls-files', '--error-unmatch', '--', '.conport.local.json'],
    ['-C', f.root, 'check-ignore', '-q', '--', '.conport.local.json']
  ])
  await worker.deactivate()
})

// The old place is read after the rules, never as their variable: naming another project than
// the file, it loses and says nothing — as in the Herdr mod.
test('a file and the old place naming another project: the file, with no line', async () => {
  const f = fake([])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'acme-app' } })
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await contextOfRepo(worker), [{ project: 'shop-api', source: 'file', lines: [] }])
  await worker.deactivate()
})

test('the old settings place is read when there is no file', async () => {
  for (const shared of [null, JSON.stringify({ plugins: { superpowers: true } })]) {
    const f = fake([])
    // A settings file without project_name names no project: the old place is read next.
    if (shared !== null) writeFileSync(join(f.root, '.conport.json'), shared)
    writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: ' shop-api ' } })
    const worker = await mountWorker(f.worker, { host: f.host({}, { [`project:${f.root}`]: 'remembered' }) })
    assert.deepEqual(await contextOfRepo(worker), [{ project: 'shop-api', source: 'repository', lines: [] }], String(shared))
    await worker.deactivate()
  }
})

test('the stored binding is read last', async () => {
  const f = fake([])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ arch: { git: true } }))
  writeSettings(f.root, { env: { OTHER: 'x' } })
  const worker = await mountWorker(f.worker, { host: f.host({}, { [`project:${f.root}`]: 'remembered' }) })
  assert.deepEqual(await contextOfRepo(worker), [{ project: 'remembered', source: 'stored', lines: [] }])
  // Once the file names the project, the binding no longer counts.
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  assert.deepEqual(await contextOfRepo(worker), [{ project: 'shop-api', source: 'file', lines: [] }])
  await worker.deactivate()
})

test('settings lines reach the context', async () => {
  // A personal file git does not ignore. The variable in the user config folder is read by no
  // one: it gives neither a project nor a line.
  const config = mkdtempSync(join(tmpdir(), 'conport-orca-xdg-'))
  mkdirSync(join(config, 'conport'))
  writeFileSync(join(config, 'conport', '.env'), 'CONPORT_API_KEY=x\nCONPORT_PROJECT_NAME=everywhere\n')
  const saved = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = config
  const exposed = fake([], [], ({ root }) => [
    { match: `-C ${root} ls-files --error-unmatch -- .conport.local.json`, code: 1 },
    { match: `-C ${root} check-ignore -q -- .conport.local.json`, code: 1 }
  ])
  writeFileSync(join(exposed.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  writeFileSync(join(exposed.root, '.conport.local.json'), JSON.stringify({ plugins: { superpowers: true }, units: [] }))
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    worker = await mountWorker(exposed.worker, { host: exposed.host() })
    assert.deepEqual(await contextOfRepo(worker), [
      {
        project: 'shop-api',
        source: 'file',
        lines: ['units is read from .conport.json only', '.conport.local.json is not ignored by git: add it to .gitignore']
      }
    ])
    // The answers of the binding carry the lines too.
    const set = await worker.request('project.set', { root: exposed.root, project: 'other' })
    assert.deepEqual(set.ok ? set.data.lines.length : set, 2)
  } finally {
    await worker?.deactivate()
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved
    rmSync(config, { recursive: true, force: true })
  }

  // A broken file names no project: neither the old place nor the binding stands in for it.
  const broken = fake([])
  writeFileSync(join(broken.root, '.conport.json'), '{"project_name": "shop-api",}')
  writeSettings(broken.root, { env: { CONPORT_PROJECT_NAME: 'old-place' } })
  worker = await mountWorker(broken.worker, { host: broken.host({}, { [`project:${broken.root}`]: 'remembered' }) })
  assert.deepEqual(await contextOfRepo(worker), [
    { project: null, source: 'file', lines: ['.conport.json is not valid JSON (line 1, column 29): fix it'] }
  ])
  await worker.deactivate()

  // A folder where the file should be is a line, not a crash.
  const folder = fake([])
  mkdirSync(join(folder.root, '.conport.json'))
  worker = await mountWorker(folder.worker, { host: folder.host() })
  assert.deepEqual(await contextOfRepo(worker), [
    { project: null, source: 'file', lines: ['.conport.json cannot be read (EISDIR): fix it'] }
  ])
  await worker.deactivate()
})

test('a submodule or a worktree of a bare repository has only the stored binding', async () => {
  for (const commonDir of ['/work/super/.git/modules/repo', '/work/repo.git']) {
    const f = fake([], [], ({ root }) => [
      { match: `-C ${root} rev-parse --show-toplevel --git-common-dir`, stdout: `${root}\n${commonDir}\n` }
    ])
    // Neither the settings files nor the old place are read: the repository has no main working tree.
    writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
    writeFileSync(join(f.root, '.conport.local.json'), '{')
    writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'old-place' } })
    let worker = await mountWorker(f.worker, { host: f.host() })
    assert.deepEqual(await contextOfRepo(worker), [{ project: null, source: null, lines: [] }], commonDir)
    await worker.deactivate()
    worker = await mountWorker(f.worker, { host: f.host({}, { [`project:${f.root}`]: 'remembered' }) })
    assert.deepEqual(await contextOfRepo(worker), [{ project: 'remembered', source: 'stored', lines: [] }], commonDir)
    assert.deepEqual(f.gitCalls().map((call) => call[2]), ['rev-parse', 'rev-parse'], commonDir)
    // The panel is told that the files were not read, so its bind card does not claim there are none.
    const listed = await worker.request('projects.list')
    assert.deepEqual(listed.ok ? listed.data.map((p) => p.filesRead) : listed, [false], commonDir)
    await worker.deactivate()
  }
})

test('a git that fails names no project, and nothing stands in for it', async () => {
  const f = fake([], [], ({ root }) => [
    {
      match: `-C ${root} rev-parse --show-toplevel --git-common-dir`,
      code: 128,
      stderr: `fatal: detected dubious ownership in repository at '${root}'\nTo add an exception for this directory, call:\n`
    }
  ])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'old-place' } })
  const worker = await mountWorker(f.worker, { host: f.host({}, { [`project:${f.root}`]: 'remembered' }) })
  assert.deepEqual(await contextOfRepo(worker), [
    {
      project: null,
      source: 'file',
      lines: [`git failed (fatal: detected dubious ownership in repository at '${f.root}'): ConPort settings were not read`]
    }
  ])
  await worker.deactivate()

  // A git that cannot start fails the same way.
  const { createWorker } = await import('./worker')
  const missing = createWorker({ ...f.deps, git: ['/nonexistent/bin/git'] })
  const broken = await mountWorker({ default: missing.activate, deactivate: missing.deactivate } as typeof f.worker, { host: f.host() })
  const answer = await contextOfRepo(broken)
  assert.match(JSON.stringify(answer), /"lines":\["git failed \(spawn \/nonexistent\/bin\/git ENOENT\): ConPort settings were not read"\]/)
  await broken.deactivate()
})

test('outside git the settings files are read and git is not asked about the personal file', async () => {
  const f = fake([], [], ({ root }) => [
    {
      match: `-C ${root} rev-parse --show-toplevel --git-common-dir`,
      code: 128,
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n'
    }
  ])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  writeFileSync(join(f.root, '.conport.local.json'), JSON.stringify({ project_name: 'mine' }))
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await contextOfRepo(worker), [
    { project: 'mine', source: 'file', lines: ['project_name from .conport.local.json (mine) overrides .conport.json (shop-api)'] }
  ])
  assert.deepEqual(f.gitCalls(), [['-C', f.root, 'rev-parse', '--show-toplevel', '--git-common-dir']])
  const listed = await worker.request('projects.list')
  assert.deepEqual(listed.ok ? listed.data.map((p) => p.filesRead) : listed, [true])
  await worker.deactivate()

  // Without a settings file the old place is read there too.
  const old = fake([], [], ({ root }) => [
    {
      match: `-C ${root} rev-parse --show-toplevel --git-common-dir`,
      code: 128,
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n'
    }
  ])
  writeSettings(old.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
  const oldWorker = await mountWorker(old.worker, { host: old.host({}, { [`project:${old.root}`]: 'remembered' }) })
  assert.deepEqual(await contextOfRepo(oldWorker), [{ project: 'shop-api', source: 'repository', lines: [] }])
  await oldWorker.deactivate()
})

test('git is asked in English: under a Russian locale a folder outside git is still outside git', async () => {
  const f = fake([], [], ({ root }) => [
    {
      match: `-C ${root} rev-parse --show-toplevel --git-common-dir`,
      code: 128,
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
      translatedStderr: 'fatal: не найден git репозиторий (или один из родительских каталогов): .git\n'
    }
  ])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE }
  Object.assign(process.env, { LANG: 'ru_RU.UTF-8', LC_ALL: 'ru_RU.UTF-8', LANGUAGE: 'ru' })
  try {
    const worker = await mountWorker(f.worker, { host: f.host() })
    assert.deepEqual(await contextOfRepo(worker), [{ project: 'shop-api', source: 'file', lines: [] }])
    await worker.deactivate()
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('git that does not answer in time names no project, and nothing stands in for it', async () => {
  const { GIT_TIMEOUT_MS, createWorker } = await import('./worker')
  // Every reader of the settings waits 5 s for git.
  assert.equal(GIT_TIMEOUT_MS, 5000)
  const f = fake([], [], ({ root }) => [
    { match: `-C ${root} rev-parse --show-toplevel --git-common-dir`, stdout: `${root}\n.git\n`, delayMs: 3000 }
  ])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'old-place' } })
  const quick = createWorker({ ...f.deps, gitTimeoutMs: 200 })
  const worker = await mountWorker({ default: quick.activate, deactivate: quick.deactivate } as typeof f.worker, {
    host: f.host({}, { [`project:${f.root}`]: 'remembered' })
  })
  assert.deepEqual(await contextOfRepo(worker), [
    { project: null, source: 'file', lines: ['git failed (no answer in 0.2 s): ConPort settings were not read'] }
  ])
  await worker.deactivate()
})

test('a command past its timeout is killed and told as a failure', async () => {
  const { runProcess } = await import('./exec')
  const started = Date.now()
  const answer = await runProcess([process.execPath, '-e', 'setTimeout(() => {}, 10000)'], undefined, 200)
  assert.equal(answer.code, null)
  assert.equal(answer.failure, 'no answer in 0.2 s')
  assert.ok(Date.now() - started < 5000)
})

test('a program that gave no answer in time is not told as one that is missing', async () => {
  const slow = { code: null, stdout: '', stderr: '', failure: 'no answer in 110 s', timedOut: true as const }
  const answer = interpret('conport', slow, 'npx')
  assert.deepEqual(answer, {
    ok: false,
    error: { code: 'no_answer', message: 'conport gave no answer in 110 s', action: 'Check the network and that Orca is running, then press Refresh.' }
  })
  assert.deepEqual(answer.ok === false && refusalText(answer.error), {
    what: 'conport gave no answer in 110 s',
    action: 'Check the network and that Orca is running, then press Refresh.'
  })
  assert.equal((await runProcess([process.execPath, '-e', 'setTimeout(() => {}, 10000)'], undefined, 100)).timedOut, true)
  assert.equal((await runProcess(['/no/such/program'])).timedOut, undefined)
})

test('a settings root inside CONPORT_SETTINGS_FORBID_ROOT is refused', async () => {
  const f = fake([])
  writeFileSync(join(f.root, '.conport.json'), JSON.stringify({ project_name: 'shop-api' }))
  const worker = await mountWorker(f.worker, { host: f.host() })
  const before = process.env.CONPORT_SETTINGS_FORBID_ROOT
  const forbidding = async (path: string, check: () => Promise<void>): Promise<void> => {
    process.env.CONPORT_SETTINGS_FORBID_ROOT = path
    try {
      await check()
    } finally {
      if (before === undefined) delete process.env.CONPORT_SETTINGS_FORBID_ROOT
      else process.env.CONPORT_SETTINGS_FORBID_ROOT = before
    }
  }
  // The root itself and a folder above it are forbidden.
  for (const path of [f.root, dirname(f.root)]) {
    await forbidding(path, () =>
      assert.rejects(worker.request('projects.list'), (error: unknown) => {
        assert.equal(
          (error as Error).message,
          `settings root ${f.root} is inside CONPORT_SETTINGS_FORBID_ROOT: run the test in a temporary folder`
        )
        return true
      })
    )
  }
  // A root beside the forbidden path, not inside it, is read.
  await forbidding(`${f.root}-beside`, async () => {
    assert.deepEqual(await contextOfRepo(worker), [{ project: 'shop-api', source: 'file', lines: [] }])
  })
  await worker.deactivate()
})

test('the focus is found through the host, not from the folder of the plugin', async () => {
  const f = fake([])
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
  // What `active` would name from the worker's own folder: the plugin's repository.
  writeSettings(f.pluginRepo, { env: { CONPORT_PROJECT_NAME: 'the-plugin' } })
  const host = f.host({
    'workspace.readContext': { branch: 'feature', displayName: 'feature', terminals: [{ id: 'term_focus' }] }
  })
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await focusedRoots(worker), [f.root])
  // The focused workspace is found through the host, then named to orca by its path; one
  // workspace of the focused name and branch needs no comparison of terminals.
  assert.equal(host.callsOf('workspace.readContext').length, 1)
  assert.deepEqual(focusCalls(f), [['worktree', 'show', '--worktree', `path:${f.focused}`, '--json']])
  await worker.deactivate()
})

test('the one workspace of the focused name is taken when no branch matches', async () => {
  const f = fake([])
  // A detached HEAD: the list names no branch for the focused worktree.
  const host = f.host({
    'workspace.list': {
      workspaces: [
        { id: 'ws-focus', kind: 'worktree', name: 'feature', path: f.focused, branch: null, hostId: null },
        { id: 'ws-root', kind: 'worktree', name: 'repo', path: f.root, branch: 'main', hostId: null }
      ],
      truncated: false
    }
  })
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await focusedRoots(worker), [f.root])
  await worker.deactivate()
})

test('without a focused workspace none is guessed', async () => {
  const f = fake([])
  const named = (path: string, branch: string) => ({ id: path, kind: 'worktree', name: 'feature', path, branch, hostId: null })
  const list = (...workspaces: ReturnType<typeof named>[]) => ({ 'workspace.list': { workspaces, truncated: false } })
  // The focus has terminals: with no workspace to compare them with, orca is not asked.
  const focus = { branch: 'feature', displayName: 'feature', terminals: [{ id: 'term_focus' }] }
  const cases = [
    { 'workspace.readContext': null },
    { 'workspace.readContext': focus, 'workspace.list': { workspaces: [], truncated: false } },
    { 'workspace.readContext': focus, 'workspace.list': { workspaces: [], truncated: true } },
    // Two workspaces of the focused name and a focus without terminals: nothing tells them apart,
    // whether both are on the focused branch or neither is.
    list(named('/a/feature', 'feature'), named('/b/feature', 'feature')),
    list(named('/a/feature', 'hotfix'), named('/b/feature', 'main'))
  ]
  for (const results of cases) {
    const worker = await mountWorker(f.worker, { host: f.host(results) })
    assert.deepEqual(await focusedRoots(worker), [], JSON.stringify(results))
    await worker.deactivate()
  }
  assert.deepEqual(focusCalls(f), [])
})

const ELSEWHERE = '/elsewhere/main'
const UNAVAILABLE = { ok: false, error: { code: 'runtime_unavailable', message: 'Orca is not running' } }
const terminalsOf = (...handles: string[]) => json({ ok: true, result: { terminals: handles.map((handle) => ({ handle })) } })
const listElsewhere = (answer: Omit<FakeAnswer, 'match'>): FakeAnswer => ({
  match: `terminal list --worktree path:${ELSEWHERE} `,
  ...answer
})
// Any other `terminal list` is the one of the focused worktree.
const listFocused = (answer: Omit<FakeAnswer, 'match'>): FakeAnswer => ({ match: 'terminal list --worktree path:', ...answer })

/**
 * Two workspaces `main` on the branch `main`, as two repositories have them: one elsewhere,
 * one the focused worktree of the fake repository. The answers give their `orca terminal list`.
 */
function twoMains(elsewhere: FakeAnswer, focused: FakeAnswer, focusTerminals: string[]) {
  const f = fake([], [elsewhere, focused])
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
  const main = (id: string, path: string) => ({ id, kind: 'worktree', name: 'main', path, branch: 'main', hostId: null })
  const host = f.host({
    'workspace.readContext': { branch: 'main', displayName: 'main', terminals: focusTerminals.map((id) => ({ id })) },
    'workspace.list': { workspaces: [main('ws-elsewhere', ELSEWHERE), main('ws-focus', f.focused)], truncated: false }
  })
  return { f, host }
}

test('of workspaces sharing the focused name the one holding a focused terminal is taken', async () => {
  const { f, host } = twoMains(
    listElsewhere({ stdout: terminalsOf('term_other') }),
    listFocused({ stdout: terminalsOf('term_shell', 'term_focus') }),
    ['term_focus']
  )
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await focusedRoots(worker), [f.root])
  assert.deepEqual(focusCalls(f), [
    ['terminal', 'list', '--worktree', `path:${ELSEWHERE}`, '--limit', '10000', '--json'],
    ['terminal', 'list', '--worktree', `path:${f.focused}`, '--limit', '10000', '--json'],
    ['worktree', 'show', '--worktree', `path:${f.focused}`, '--json']
  ])
  await worker.deactivate()
})

test('a focused terminal found in no workspace or in two of the same name picks none', async () => {
  const cases = [
    // The terminals of the focus belong to neither workspace.
    [terminalsOf('term_other'), terminalsOf('term_shell'), ['term_focus']],
    // A terminal of the focus is listed for both.
    [terminalsOf('term_focus'), terminalsOf('term_focus'), ['term_focus']],
    // Each workspace holds one of the focused terminals.
    [terminalsOf('term_a'), terminalsOf('term_b'), ['term_a', 'term_b']]
  ] as const
  for (const [elsewhere, focused, focusTerminals] of cases) {
    const { f, host } = twoMains(listElsewhere({ stdout: elsewhere }), listFocused({ stdout: focused }), [...focusTerminals])
    const worker = await mountWorker(f.worker, { host })
    assert.deepEqual(await focusedRoots(worker), [])
    // Nothing picked: the repository of neither workspace is asked for.
    assert.equal(focusCalls(f).some((c) => c[0] === 'worktree'), false)
    await worker.deactivate()
  }
})

test('a workspace whose terminals orca cannot list does not match, the other still can', async () => {
  const { f, host } = twoMains(
    listElsewhere({ code: 1, stdout: json(UNAVAILABLE) }),
    listFocused({ stdout: terminalsOf('term_focus') }),
    ['term_focus']
  )
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await focusedRoots(worker), [f.root])
  await worker.deactivate()
})

test('a workspace orca cannot list beside one listed without a focused terminal picks none', async () => {
  const { f, host } = twoMains(
    listElsewhere({ code: 1, stdout: json(UNAVAILABLE) }),
    listFocused({ stdout: terminalsOf('term_shell') }),
    ['term_focus']
  )
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await focusedRoots(worker), [])
  await worker.deactivate()
})

test('when orca lists the terminals of no workspace none is focused and the projects still answer', async () => {
  const other = { ok: false, error: { code: 'other_refusal', message: 'second' } }
  const { f, host } = twoMains(
    listElsewhere({ code: 1, stdout: json(UNAVAILABLE) }),
    listFocused({ code: 1, stdout: json(other) }),
    ['term_focus']
  )
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await worker.request('projects.list'), { ok: true, data: [shop(f.root, false)] })
  await worker.deactivate()
})

test('without the repository setting the project is asked once and remembered', async () => {
  const f = fake([])
  writeSettings(f.root, { env: { OTHER: 'x' } })
  const worker = await mountWorker(f.worker, { host: f.host() })
  const listed = async () => {
    const answer = await worker.request('projects.list')
    return answer.ok ? answer.data.map((p) => [p.project, p.source]) : answer
  }

  assert.deepEqual(await listed(), [[null, null]])
  assert.deepEqual(await worker.request('project.set', { root: f.root, project: ' shop-api ' }), {
    ok: true,
    data: { root: f.root, project: 'shop-api', source: 'stored', lines: [], filesRead: true }
  })
  assert.deepEqual(await listed(), [['shop-api', 'stored']])
  assert.deepEqual(await worker.request('project.forget', { root: f.root }), {
    ok: true,
    data: { root: f.root, project: null, source: null, lines: [], filesRead: true }
  })
  assert.deepEqual(await listed(), [[null, null]])
  await worker.deactivate()
})

test('an orca refusal while finding the focus leaves the projects listed with none focused', async () => {
  const f = fake([], [{ match: 'worktree show', code: 1, stdout: json(UNAVAILABLE) }])
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('projects.list'), { ok: true, data: [shop(f.root, false)] })
  await worker.deactivate()
})

test('a host failing while finding the focus leaves the projects listed with none focused', async () => {
  for (const failing of ['workspace.readContext', 'workspace.list']) {
    const f = fake([])
    writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
    const host = f.host({
      [failing]: () => {
        throw hostError('unavailable', 'the workspace service is not running yet')
      }
    })
    const worker = await mountWorker(f.worker, { host })
    assert.deepEqual(await worker.request('projects.list'), { ok: true, data: [shop(f.root, false)] }, failing)
    await worker.deactivate()
  }
})

test('a repository orca lists without a kind is a git project', async () => {
  const f = fake([], (d) => [
    { match: 'repo list ', stdout: json({ ok: true, result: { repos: [{ id: 'repo-focus', displayName: 'repo', path: d.root }] } }) }
  ])
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('projects.list'), { ok: true, data: [shop(f.root, true)] })
  await worker.deactivate()
})

test('a cli that cannot start names npx, Node.js and the PATH of the app', async () => {
  const { createWorker } = await import('./worker')
  const missing = createWorker({ conport: ['/nonexistent/bin/npx', '-y', 'conport'], orca: ['/nonexistent/bin/orca'], git: ['/nonexistent/bin/git'] })
  const worker = await mountWorker({ default: missing.activate, deactivate: missing.deactivate }, { host: mockHost() })
  const answer = await worker.request('sdd.list', { project: 'p', root: '/' })
  assert.equal(answer.ok, false)
  if (!answer.ok) {
    assert.equal(answer.error.code, 'spawn_failed')
    assert.match(answer.error.message, /^npx: /)
    assert.match(answer.error.action, /Node\.js/)
    assert.match(answer.error.action, /Orca app's PATH/)
  }
  await worker.deactivate()
})

test('a missing api key shows the cli refusal', async () => {
  const f = fake([
    {
      match: 'sdd list',
      code: 2,
      stdout: json({ ok: false, error: NO_KEY }),
      stderr: `${NO_KEY.code}: ${NO_KEY.message} — ${NO_KEY.action}\n`
    }
  ])
  const worker = await mountWorker(f.worker, { host: f.host() })
  const answer = await worker.request('sdd.list', { project: 'shop-api', root: f.root })
  assert.deepEqual(answer, { ok: false, error: NO_KEY })
  assert.deepEqual(f.conportCalls(), [sddListArgs('shop-api')])
  await worker.deactivate()
})

test('the json refusal on standard output is read before the error stream', async () => {
  const f = fake([
    { match: 'sdd list', code: 2, stdout: json({ ok: false, error: NO_KEY }), stderr: 'npm warn exec something\n' }
  ])
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('sdd.list', { project: 'p', root: f.root }), { ok: false, error: NO_KEY })
  await worker.deactivate()
})

test('a refusal printed only to the error stream is read from its one line', async () => {
  const f = fake([
    { match: 'sdd list', code: 1, stderr: 'epic_busy: epic 7 is led by yuri — wait until their session ends\n' },
    { match: 'epic agents', code: 1, stderr: 'boom\n' }
  ])
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('sdd.list', { project: 'p', root: f.root }), {
    ok: false,
    error: { code: 'epic_busy', message: 'epic 7 is led by yuri', action: 'wait until their session ends' }
  })
  assert.deepEqual(await worker.request('agents.get', { project: 'p', root: f.root }), {
    ok: false,
    error: { code: 'cli_failed', message: 'boom', action: '' }
  })
  await worker.deactivate()
})

test('agents come from epic agents json with the agent of the last launch, and no roles of the project', async () => {
  const f = fake([{ match: 'epic agents', stdout: json(AGENTS) }])
  // The record of the roles of a project, kept by earlier versions, is not read.
  const host = mockHost({ storage: { [`roles:${HANDLE}`]: ROLES, [`launcher:${HANDLE}`]: 'codex' } })
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await worker.request('agents.get', { project: HANDLE, root: f.root }), {
    ok: true,
    data: { agents: AGENTS.agents, launcher: 'codex' }
  })
  assert.deepEqual(f.conportCalls(), [['epic', 'agents', '--json']])
  await worker.deactivate()
})

/** One agent of the focused workspace, as the host's `agents.list` answers it. */
const inOrca = (agent: string | null) => ({ terminalId: null, title: null, agent, state: 'working' as const, stateStartedAt: 1 })

test('an agent kind Orca has is found though the worker PATH lacks its command', async () => {
  // The PATH of Orca's app finds only Codex, which Orca does not run; Orca runs Claude Code and an
  // agent the CLI does not know. Orca adds to the list of the CLI, it never takes from it.
  const onPath = { agents: AGENTS.agents.map((a) => ({ ...a, found: a.id === 'codex' })) }
  const f = fake([{ match: 'epic agents', stdout: json(onPath) }])
  const host = f.host({ 'agents.list': { agents: [inOrca('claude'), inOrca(null), inOrca('aider')] } })
  const worker = await mountWorker(f.worker, { host })
  const answer = await worker.request('agents.get', { project: HANDLE, root: f.root })

  assert.deepEqual(answer, {
    ok: true,
    data: {
      agents: [
        { id: 'claude', label: 'Claude Code', command: 'claude', found: true },
        { id: 'codex', label: 'Codex', command: 'codex', found: true },
        { id: 'gemini', label: 'Gemini CLI', command: 'gemini', found: false }
      ],
      launcher: null
    }
  })
  assert.equal(host.callsOf('agents.list').length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('agents Orca cannot list leave the list of the CLI as it is', async () => {
  const f = fake([{ match: 'epic agents', stdout: json(AGENTS) }])
  const host = f.host({
    'agents.list': () => {
      throw hostError('unavailable', 'the agent service is not running yet')
    }
  })
  const worker = await mountWorker(f.worker, { host })
  assert.deepEqual(await worker.request('agents.get', { project: HANDLE, root: f.root }), {
    ok: true,
    data: { agents: AGENTS.agents, launcher: null }
  })
  await worker.deactivate()
})

test('the worker answers no request of the tabs it had: epics.list, tasks.list, epic.prepare', async () => {
  const f = fake([])
  const worker = await mountWorker(f.worker, { host: f.host() })
  for (const name of ['epics.list', 'tasks.list', 'epic.prepare']) {
    await assert.rejects(worker.request(name as never, { project: HANDLE, root: f.root, epic: 9, agent: 'claude' } as never), new RegExp(`no panel handler named ${name.replace(".", "\\.")}`))
  }
  assert.deepEqual(f.conportCalls(), [])
  await worker.deactivate()
})

test('project.page names the project in the team that holds it', async () => {
  const project = { handle: HANDLE, canonical_name: 'k7m2qx9d/shop' }
  const f = fake([{ match: `api projects get --project ${HANDLE}`, stdout: json(project) }])
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('project.page', { project: HANDLE, root: f.root }), {
    ok: true,
    data: { url: `https://me.conport.app/t/k7m2qx9d/p/${HANDLE}` }
  })
  assert.deepEqual(f.conportCalls(), [['api', 'projects', 'get', '--project', HANDLE]])
  await worker.deactivate()
  // The Private Team is named pers; a name of a project is refused before the CLI is asked.
  const own = fake([{ match: 'api projects get', stdout: json({ handle: HANDLE, canonical_name: 'pers/shop' }) }])
  const second = await mountWorker(own.worker, { host: own.host() })
  assert.deepEqual(await second.request('project.page', { project: HANDLE, root: own.root }), { ok: true, data: { url: `https://me.conport.app/t/pers/p/${HANDLE}` } })
  const named = await second.request('project.page', { project: 'shop-api', root: own.root })
  assert.equal(named.ok === false && named.error.code, 'project_not_handle')
  assert.equal(own.conportCalls().length, 1)
  await second.deactivate()
  // An answer without the canonical name is bad output; a refusal of the CLI comes as it is.
  const odd = fake([{ match: 'api projects get', stdout: json({ handle: HANDLE }) }])
  const third = await mountWorker(odd.worker, { host: odd.host() })
  const bad = await third.request('project.page', { project: HANDLE, root: odd.root })
  assert.equal(bad.ok === false && bad.error.code, 'bad_output')
  await third.deactivate()
  const refusing = fake([{ match: 'api projects get', code: 2, stdout: json({ ok: false, error: NO_KEY }) }])
  const fourth = await mountWorker(refusing.worker, { host: refusing.host() })
  assert.deepEqual(await fourth.request('project.page', { project: HANDLE, root: refusing.root }), { ok: false, error: NO_KEY })
  await fourth.deactivate()
})

/** `orca repo list` of a machine with four projects in Orca's own order, the focused repository second. */
function fourProjects(d: FakeDirs): FakeAnswer[] {
  const repos = [
    { id: 'repo-billing', displayName: 'Billing', path: join(d.dir, 'billing'), kind: 'git' },
    { id: 'repo-focus', displayName: 'Shop', path: d.root, kind: 'git' },
    { id: 'repo-notes', displayName: 'Notes', path: join(d.dir, 'notes'), kind: 'folder' },
    { id: 'repo-docs', displayName: 'Docs', path: join(d.dir, 'docs'), kind: 'git' }
  ]
  return [{ match: 'repo list ', stdout: json({ ok: true, result: { repos } }) }]
}

test('projects follow the orca repo list order and names', async () => {
  const f = fake([], fourProjects)
  const dir = dirname(f.root)
  const [billing, notes, docs] = ['billing', 'notes', 'docs'].map((name) => join(dir, name))
  writeSettings(f.root, { env: { CONPORT_PROJECT_NAME: 'shop-api' } })
  // A folder is not read for a project: it cannot run an epic anyway.
  writeSettings(notes, { env: { CONPORT_PROJECT_NAME: 'notes-api' } })
  const host = f.host()
  const worker = await mountWorker(f.worker, { host })
  // A project bound by the panel, the others as their settings name them.
  await worker.request('project.set', { root: billing, project: 'billing-api' })

  assert.deepEqual(await worker.request('projects.list'), {
    ok: true,
    data: [
      { name: 'Billing', root: billing, kind: 'git', project: 'billing-api', source: 'stored', lines: [], filesRead: true, focused: false },
      { name: 'Shop', root: f.root, kind: 'git', project: 'shop-api', source: 'repository', lines: [], filesRead: true, focused: true },
      { name: 'Notes', root: notes, kind: 'folder', project: null, source: null, lines: [], filesRead: false, focused: false },
      { name: 'Docs', root: docs, kind: 'git', project: null, source: null, lines: [], filesRead: true, focused: false }
    ]
  })
  // The focused workspace is matched to a project of the list by its repository id.
  assert.deepEqual(f.orcaCalls(), [
    ['repo', 'list', '--json'],
    ['worktree', 'show', '--worktree', `path:${f.focused}`, '--json']
  ])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a focus orca cannot tell leaves the projects listed with none focused', async () => {
  const named = (path: string) => ({ id: path, kind: 'worktree', name: 'feature', path, branch: 'feature', hostId: null })
  const cases = [
    { 'workspace.readContext': null },
    { 'workspace.list': { workspaces: [named('/a/feature'), named('/b/feature')], truncated: false } }
  ]
  for (const results of cases) {
    const f = fake([], fourProjects)
    const worker = await mountWorker(f.worker, { host: f.host(results) })
    const answer = await worker.request('projects.list')
    assert.equal(answer.ok, true)
    if (answer.ok) {
      assert.deepEqual(answer.data.map((p) => p.name), ['Billing', 'Shop', 'Notes', 'Docs'])
      assert.deepEqual(answer.data.filter((p) => p.focused), [])
    }
    await worker.deactivate()
  }
})

test('a refusal of orca repo list is returned as is', async () => {
  const f = fake([], [{ match: 'repo list', code: 1, stdout: json(UNAVAILABLE) }])
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('projects.list'), {
    ok: false,
    error: { code: 'runtime_unavailable', message: 'Orca is not running', action: '' }
  })
  await worker.deactivate()
})

// --- the launches ---

/** A document as the CLI names it, `doc-<N>`, made from its number. */
const doc = (n: number): string => `doc-${n}`

/** Subagent types as a person may choose them: with the prefix of a plugin and without one. */
const TYPES: Roles = {
  implementer: 'conport:sdd-implementer',
  reviewer: 'sdd-task-reviewer',
  gapHunter: 'my.plugin:gap_hunter',
  finalReviewer: 'conport:sdd-final-reviewer'
}

/** What a request about the session of an epic answers when its project is not named by the handle. */
const OTHER_TYPES: Roles = { ...TYPES, reviewer: 'team:strict' }

const NOT_HANDLE = {
  code: 'project_not_handle',
  message: "The project is not named by its handle: the choice and the epic's session are kept under the project's handle",
  action: 'Press Refresh.'
}

/** A machine whose CLI answers by `conport`; Orca runs `inOrca` in the focused workspace. */
async function launchMachine(conport: FakeAnswer[] = [], options: { storage?: Record<string, unknown>; running?: string[] } = {}) {
  const f = fake(conport)
  const host = f.host({ 'agents.list': { agents: (options.running ?? []).map(inOrca) } }, options.storage)
  const worker = await mountWorker(f.worker, { host })
  return { f, host, worker, storage: (): Record<string, unknown> => host.data().storage as Record<string, unknown> }
}

type LaunchMachine = Awaited<ReturnType<typeof launchMachine>>

const opened = (row: string, extra: Record<string, unknown> = {}) =>
  json({ ok: true, row, mode: 'do', agent: 'codex', terminal: 'term-1', worktree: '/repo', shown: true, ...extra })

/** The worker opens nothing itself: neither orca nor git is run, and no terminal is asked of the host. */
function assertNothingOwn({ f, host }: LaunchMachine): void {
  assert.deepEqual([f.orcaCalls(), f.gitCalls(), host.callsOf('terminal.create')], [[], [], []])
}

const EPIC_START = { epic: 7, harness: 'claude', roles: TYPES }

test('every start is one run of conport orca, brought to the front; the worker opens and records nothing itself', async () => {
  const m = await launchMachine([
    { match: 'orca epic', stdout: json(STARTED) },
    { match: 'orca proposal', stdout: opened('task-60', { task: 60 }) },
    { match: 'orca ', stdout: opened('any') }
  ])
  const at = { project: HANDLE, root: m.f.root }
  const answers = [
    await m.worker.request('idea.start', { ...at, task: 41, agent: 'codex' }),
    await m.worker.request('proposal.start', { ...at, doc: 301, agent: 'codex' }),
    await m.worker.request('spec.start', { ...at, target: { doc: 30 }, agent: 'codex' }),
    await m.worker.request('spec.start', { ...at, target: { epic: 9 }, agent: 'codex' }),
    await m.worker.request('task.hand', { ...at, task: 42, agent: 'codex', mode: 'review' }),
    await m.worker.request('epic.start', { ...at, ...EPIC_START })
  ]
  const terminal = { ok: true, data: { terminal: 'term-1' } }
  assert.deepEqual(answers, [
    terminal,
    { ok: true, data: { terminal: 'term-1', task: 60 } },
    terminal,
    terminal,
    terminal,
    { ok: true, data: { terminal: 'term-epic', worktree: '/copies/epic-7' } }
  ])
  const tail = ['--focus', '-p', HANDLE, '--root', m.f.root, '--json']
  assert.deepEqual(m.f.conportCalls(), [
    ['orca', 'idea', '41', '--agent', 'codex', ...tail],
    ['orca', 'proposal', doc(301), '--agent', 'codex', ...tail],
    ['orca', 'spec', doc(30), '--agent', 'codex', ...tail],
    ['orca', 'spec', 'task-9', '--agent', 'codex', ...tail],
    ['orca', 'task', '42', '--mode', 'review', '--agent', 'codex', ...tail],
    [
      'orca', 'epic', '7', '--implementer', TYPES.implementer, '--reviewer', TYPES.reviewer, '--gap-hunter', TYPES.gapHunter,
      '--final-reviewer', TYPES.finalReviewer, '--agent', 'claude', ...tail
    ]
  ])
  assertNothingOwn(m)
  // What the person chose is kept; no terminal is: the CLI records the launch.
  assert.deepEqual(m.storage(), {
    [`launcher:${HANDLE}`]: 'codex',
    [`harness:${HANDLE}:7`]: 'claude',
    [`roles:${HANDLE}:7`]: TYPES,
    [`harness:${HANDLE}`]: 'claude'
  })
  assert.deepEqual(m.worker.refusals, [])
  await m.worker.deactivate()
})

test('Start again passes --again, Take over of a row another person leads --take-over too; a plain start neither', async () => {
  const m = await launchMachine([{ match: 'orca epic', stdout: json(STARTED) }, { match: 'orca ', stdout: opened('any', { task: 60 }) }])
  const at = { project: HANDLE, root: m.f.root, agent: 'codex' }
  for (const word of [{}, { again: true }, { takeOver: true, again: true }]) {
    const before = m.f.conportCalls().length
    await m.worker.request('idea.start', { ...at, task: 43, ...word })
    await m.worker.request('proposal.start', { ...at, doc: 301, ...word })
    await m.worker.request('spec.start', { ...at, target: { epic: 9 }, ...word })
    await m.worker.request('task.hand', { ...at, task: 42, mode: 'do', ...word })
    await m.worker.request('epic.start', { ...at, ...EPIC_START, ...word })
    const calls = m.f.conportCalls().slice(before)
    assert.equal(calls.length, 5)
    for (const call of calls) {
      assert.deepEqual(call.filter((a) => a === '--again' || a === '--take-over'), [
        ...('takeOver' in word ? ['--take-over'] : []),
        ...('again' in word ? ['--again'] : [])
      ])
    }
  }
  await m.worker.deactivate()
})

test('an agent Orca runs is started though the PATH of the app lacks it: the CLI is told so', async () => {
  const m = await launchMachine([{ match: 'orca ', stdout: opened('task-41') }], { running: ['claude'] })
  for (const agent of ['claude', 'codex']) await m.worker.request('idea.start', { project: HANDLE, root: m.f.root, task: 41, agent })
  assert.deepEqual(m.f.conportCalls().map((call) => call.includes('--agent-found')), [true, false])
  await m.worker.deactivate()
})

test('an agent that takes no task and a project not named by its handle are refused before the CLI is run', async () => {
  const m = await launchMachine()
  const starts = (project: string, agent: string) => {
    const at = { project, root: m.f.root, agent }
    return [
      m.worker.request('idea.start', { ...at, task: 41 }),
      m.worker.request('proposal.start', { ...at, doc: 301 }),
      m.worker.request('spec.start', { ...at, target: { doc: 30 } }),
      m.worker.request('task.hand', { ...at, task: 51, mode: 'do' as HandMode }),
      m.worker.request('epic.start', { ...at, ...EPIC_START, harness: agent })
    ]
  }
  for (const [i, answer] of (await Promise.all(starts(HANDLE, 'gemini'))).entries()) {
    const message = `The ${i === 4 ? 'harness' : 'agent'} “gemini” does not take a task at start`
    assert.deepEqual(answer, { ok: false, error: { code: 'agent_cannot_prepare', message, action: 'Choose Claude Code, Codex or Cursor.' } })
  }
  for (const answer of await Promise.all(starts('shop-api', 'claude'))) assert.deepEqual(answer, { ok: false, error: NOT_HANDLE })
  const noRoles = await m.worker.request('epic.start', { project: HANDLE, root: m.f.root, epic: 7, harness: 'claude', roles: null as never })
  assert.equal(noRoles.ok === false && noRoles.error.code, 'role_invalid')
  assert.deepEqual([m.f.conportCalls(), m.storage()], [[], {}])
  assert.deepEqual(refusalText(NOT_HANDLE), { what: NOT_HANDLE.message, action: NOT_HANDLE.action })
  // The form of a handle is one for the worker and the panel.
  assert.equal(HANDLE_FORM.test(HANDLE), true)
  for (const name of ['shop-api', `${HANDLE}/shop-api`, HANDLE.slice(0, -1), `${HANDLE}x`, HANDLE.toUpperCase()]) assert.equal(HANDLE_FORM.test(name), false, name)
  await m.worker.deactivate()
})

test('the api key never reaches a command line', async () => {
  const key = 'cport_live_secretvalue'
  process.env.CONPORT_API_KEY = key
  try {
    const m = await launchMachine([{ match: 'orca ', stdout: opened('task-41') }])
    await m.worker.request('idea.start', { project: HANDLE, root: m.f.root, task: 41, agent: 'claude' })
    assert.equal(m.f.conportCalls().length, 1)
    doesNotMatch(JSON.stringify(m.f.conportCalls()), /cport_|secretvalue/)
    await m.worker.deactivate()
  } finally {
    delete process.env.CONPORT_API_KEY
  }
})

test('a terminal orca could not bring forward is only logged, and the start stands', async () => {
  const m = await launchMachine([
    { match: 'orca ', stdout: opened('task-41', { shown: false, show_error: { code: 'terminal_not_found', message: 'no such terminal' } }) }
  ])
  assert.equal((await m.worker.request('idea.start', { project: HANDLE, root: m.f.root, task: 41, agent: 'codex' })).ok, true)
  assert.deepEqual(m.worker.logs, ['terminal switch: terminal_not_found: no such terminal'])
  assert.equal(m.storage()[`launcher:${HANDLE}`], 'codex')
  await m.worker.deactivate()
})

test('a start that takes longer than the panel waits goes on, and the panel is told that its agent may be open', async () => {
  const f = fake([{ match: 'orca ', stdout: json(STARTED), delayMs: 600 }])
  const { createWorker } = await import('./worker')
  const { activate, deactivate } = createWorker({ ...f.deps, startAnswerMs: 100 })
  const host = f.host({ 'agents.list': { agents: [] } })
  const worker = await mountWorker({ default: activate, deactivate }, { host })
  const stored = (): Record<string, unknown> => host.data().storage as Record<string, unknown>
  const answer = await worker.request('epic.start', { project: HANDLE, root: f.root, ...EPIC_START })
  const action = 'Look for the agent among the terminals of the repository in Orca, then press Refresh.'
  assert.deepEqual(answer, {
    ok: false,
    error: { code: 'start_unanswered', message: 'Epic 7 has not answered yet: its agent may be open already, or open soon', action }
  })
  assert.equal(answer.ok === false && refusalText(answer.error).action, action)
  assert.deepEqual(stored(), {})
  // The command was not killed: its answer is still taken, and the choice of the start remembered.
  await until(() => stored()[`harness:${HANDLE}`] === 'claude')
  assert.deepEqual(stored()[`roles:${HANDLE}:7`], TYPES)
  assert.equal(f.conportCalls().length, 1)
  await worker.deactivate()
})

test('a start that names no terminal, or a proposal without its task, is bad output', async () => {
  for (const [name, body] of [['idea', {}], ['idea', { terminal: 7, worktree: '/repo' }], ['proposal', JSON.parse(opened('task-60') as string)]] as const) {
    const m = await launchMachine([{ match: 'orca ', stdout: json(body) }])
    const at = { project: HANDLE, root: m.f.root, agent: 'codex' }
    const answer = name === 'idea' ? await m.worker.request('idea.start', { ...at, task: 41 }) : await m.worker.request('proposal.start', { ...at, doc: 301 })
    assert.equal(answer.ok === false && answer.error.code, 'bad_output')
    await m.worker.deactivate()
  }
})

/** What the fake conport answers when a command starting with `match` refuses with `code`, in the CLI's English. */
function refusedAs(match: string, code: string): FakeAnswer {
  const message = `${code.replace(/_/g, ' ')}, as the CLI words it`
  return { match, code: 2, stdout: json({ ok: false, error: { code, message, action: 'do what the CLI says' } }) }
}

const PROPOSAL_CLOSED = { code: 'proposal_closed', message: `Proposal ${doc(301)} is no longer open: it was accepted or declined`, action: 'Press Refresh.' }
const NOT_A_PROPOSAL = { code: 'not_a_proposal', message: `Document ${doc(301)} is not a proposal`, action: 'Press Refresh.' }
/** A decline of a proposal whose idea an accept left and someone took up. */
const PROPOSAL_ACCEPTED = { code: 'proposal_accepted', message: `Proposal ${doc(301)} already has its idea, and the idea is taken up`, action: 'Press Refresh.' }

test('proposalFailure keeps every completed step and replaces only the CLI fact', () => {
  for (const { code, message, what } of [
    {
      code: 'proposal_state_missing',
      message: `${doc(301)} has no editable state line`,
      what: `Proposal ${doc(301)}. The proposal has no editable state`
    },
    {
      code: 'document_changed',
      message: `Created task-60. Linked task-60 to ${doc(301)}. Updated the answer. The document changed.`,
      what: `Created task-60. Linked task-60 to ${doc(301)}. Updated the answer. Proposal ${doc(301)}. The document changed`
    },
    {
      code: 'expected_hash_missing',
      message: 'Updated the answer. The write completed without protection. Further writes must wait until expected_hash forwarding is fixed.',
      what: `Updated the answer. Proposal ${doc(301)}. The write completed without protection. Further writes must wait until expected_hash forwarding is fixed`
    }
  ]) {
    assert.equal(proposalFailure({ code, message, action: '' }, 301)?.what, what, code)
  }
})

/** The refusals of a start in the panel's words, whatever the CLI said for a terminal. */
test("a refused start is said in the panel's words with one action, and remembers nothing", async () => {
  const REFRESH = 'Press Refresh.'
  const cases: Array<[Parameters<typeof launchRefusal>[1] & object, string, string, string]> = [
    [{ command: 'idea', task: 41 }, 'not_an_idea', 'Task 41 is not an idea: it is an epic or a task of an epic', REFRESH],
    [{ command: 'idea', task: 41 }, 'idea_taken', 'Task 41 is past brainstorming: it is in review, blocked or closed', REFRESH],
    [{ command: 'idea', task: 41 }, 'task_not_found', 'Task 41 is not in the project', REFRESH],
    [{ command: 'spec', target: { doc: 30 } }, 'no_spec', `Document ${doc(30)} is not a spec`, REFRESH],
    [{ command: 'spec', target: { epic: 9 } }, 'spec_planned', 'Epic 9 already has its plan: it is In work', REFRESH],
    [{ command: 'spec', target: { epic: 99 } }, 'task_not_found', 'Epic 99 is not in the project', REFRESH],
    [{ command: 'task', task: 99, mode: 'do' }, 'task_not_found', 'Task 99 is not among the open tasks of the panel', REFRESH],
    [{ command: 'task', task: 42, mode: 'do' }, 'task_moved', 'Task 42 is already in progress', REFRESH],
    [{ command: 'task', task: 41, mode: 'review' }, 'task_moved', 'Task 41 is not waiting for review', REFRESH],
    [{ command: 'task', task: 43, mode: 'fix' }, 'task_moved', 'Task 43 is not waiting for fixes', REFRESH],
    [{ command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'epic_not_found', 'Epic 7 is not in the project', REFRESH],
    [{ command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'epic_not_ready', 'Epic 7 has no spec or no plan', 'Plan it from the Specs section.'],
    [{ command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'role_invalid', 'The subagent type is not a plain name', 'Choose a type for the role from the list.'],
    [{ command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'agent_not_found', 'Harness “claude” not found on this machine', 'Start it in this Orca workspace and press Refresh.'],
    [{ command: 'proposal', doc: 301 }, 'proposal_closed', PROPOSAL_CLOSED.message, REFRESH],
    [{ command: 'proposal', doc: 301 }, 'not_a_proposal', NOT_A_PROPOSAL.message, REFRESH],
    [{ command: 'idea', task: 41 }, 'agent_not_found', 'The agent was not found', 'Start the agent in this Orca workspace and press Refresh.'],
    [{ command: 'idea', task: 41 }, 'already_started', 'Task 41 is already started: its agent is open in a terminal on this machine', 'Go on in its terminal, or start one more agent.'],
    [
      { command: 'spec', target: { doc: 30 } }, 'start_unfinished', `Spec ${doc(30)} may have an agent already: an earlier start was cut short`,
      'Look for the agent among the terminals of the repository in Orca; when there is none, start again.'
    ],
    [
      { command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'taken_elsewhere', 'Epic 7 is in progress in ConPort, and no terminal on this machine has it',
      'Start again only when nobody works on it.'
    ],
    [{ command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'root_detached', "The repository's main working copy is not on a branch, so the epic has no base", 'Check out a branch in the main working copy.'],
    [{ command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'epic_branch_taken', 'The branch of the epic is there, but it has no working copy', 'Open the branch as a workspace in Orca.'],
    [{ command: 'epic', epic: 7, harness: 'claude', roles: TYPES }, 'workspaces_truncated', "The repository's working copies did not fit in Orca's answer", 'Delete the working copies you do not need in Orca and try again.'],
    [{ command: 'idea', task: 41 }, 'terminals_truncated', "The workspace's terminals did not fit in Orca's answer", 'Close the terminals you do not need in this Orca workspace and press Refresh.'],
    [{ command: 'idea', task: 41 }, 'root_not_open', 'The repository is not in Orca', 'Add the repository to Orca.']
  ]
  for (const [of, code, what, action] of cases) {
    const said = launchRefusal({ code, message: 'as the CLI words it', action: 'do what the CLI says' }, of)
    assert.deepEqual(said, { what, action }, `${of.command} ${code}`)
    // The panel shows the words of the worker as they are.
    assert.deepEqual(refusalText({ code, message: what, action }), { what, action }, code)
  }
  // Over the CLI: the refusal reaches the panel worded, and nothing is remembered.
  const m = await launchMachine([refusedAs('orca epic ', 'already_started'), refusedAs('orca task ', 'epic_ready')])
  const at = { project: HANDLE, root: m.f.root }
  assert.deepEqual(await m.worker.request('epic.start', { ...at, ...EPIC_START }), {
    ok: false,
    error: { code: 'already_started', message: 'Epic 7 is already started: its agent is open in a terminal on this machine', action: 'Go on in its terminal, or start one more agent.' }
  })
  // A code that is not about the thing asked for reaches the panel as the CLI gave it.
  assert.deepEqual(await m.worker.request('task.hand', { ...at, task: 41, agent: 'claude', mode: 'do' }), {
    ok: false,
    error: { code: 'epic_ready', message: 'epic ready, as the CLI words it', action: 'do what the CLI says' }
  })
  assert.deepEqual(m.storage(), {})
  await m.worker.deactivate()
})

test('a refusal orca worded reaches the panel in the words of orca', async () => {
  const error = { code: 'shell_refused', message: 'The shell did not start.', action: 'fix what orca names, then run the command again', program: 'orca' }
  const m = await launchMachine([{ match: 'orca ', code: 1, stdout: json({ ok: false, error }) }])
  const answer = await m.worker.request('idea.start', { project: HANDLE, root: m.f.root, task: 41, agent: 'claude' })
  assert.deepEqual(answer, { ok: false, error: { code: 'shell_refused', message: 'The shell did not start.', action: '' } })
  assert.equal(answer.ok === false && refusalText(answer.error).what, 'The shell did not start.')
  await m.worker.deactivate()
})

test('refusedProposalNeverLaunches: both decisions keep the code and one corrective action', async () => {
  const actions = {
    expected_hash_required: 'Update your client.',
    invalid_expected_hash: 'Copy document_hash from the original response into expected_hash unchanged.',
    rendered_document_content: 'Read the document again with raw=true.',
    document_changed: 'Read the document again and prepare the edit on its document_hash.',
    expected_hash_missing: 'Read the document again to verify it.',
    task_write_unknown: 'Verify the proposal, tasks and links before running the command again.',
    document_hash_missing: 'Read again after the server is updated.',
    proposal_state_missing: 'Restore the state line in the proposal.',
    document_write_unknown: 'Read the document again to verify what was saved.'
  }
  for (const [code, fallback] of Object.entries(actions)) {
    assert.equal(proposalRefusal(code, 301)?.action, fallback, code)
    const cliAction = 'Check the saved proposal in ConPort.'
    for (const [decision, action, expectedAction] of [
      ['accept', cliAction, cliAction],
      ['decline', cliAction, cliAction],
      ['accept', '', fallback],
      ['decline', '', fallback]
    ] as const) {
      const error = { code, message: 'Updated the answer. The edit stopped.', action }
      const m = await launchMachine([{ match: decision === 'accept' ? 'orca proposal ' : 'proposal decline ', code: 1, stdout: json({ ok: false, error }) }])
      const input = { project: HANDLE, root: m.f.root, doc: 301 }
      const answer = decision === 'accept'
        ? await m.worker.request('proposal.start', { ...input, agent: 'claude' })
        : await m.worker.request('proposal.decline', { ...input, reason: 'Out of scope' })
      assertNothingOwn(m)
      assert.equal(m.f.conportCalls().length, 1)
      if (answer.ok) throw new Error(`${decision} ignored ${code}`)
      assert.equal(answer.error.code, code)
      assert.equal(answer.error.action, expectedAction, code)
      const shown = refusalText(answer.error)
      assert.equal(shown.action, expectedAction, code)
      assert.match(shown.what, new RegExp(doc(301)), code)
      assert.match(shown.what, /Updated the answer/, code)
      doesNotMatch(shown.what, /The edit stopped/, code)
      await m.worker.deactivate()
    }
  }
})

test('proposal.decline passes the reason; an empty reason is reason_missing, the CLI not run', async () => {
  const m = await launchMachine([{ match: 'proposal decline ', stdout: json({ doc: 301, state: 'declined' }) }])
  const declined = await m.worker.request('proposal.decline', { project: HANDLE, root: m.f.root, doc: 301, reason: '  Out of scope this year \n' })
  assert.deepEqual(declined, { ok: true, data: null })
  assert.deepEqual(m.f.conportCalls(), [proposalDeclineArgs({ doc: 301, project: HANDLE, reason: 'Out of scope this year' })])
  // No agent is started for a decline, and nothing is remembered.
  assertNothingOwn(m)
  assert.deepEqual(m.storage(), {})
  const error = { code: 'reason_missing', message: 'No reason is given', action: 'Write why the proposal is declined.' }
  for (const reason of ['', '   ', '\n', undefined, 7]) {
    const answer = await m.worker.request('proposal.decline', { project: HANDLE, root: m.f.root, doc: 301, reason: reason as string })
    assert.deepEqual(answer, { ok: false, error }, JSON.stringify(reason))
  }
  assert.equal(m.f.conportCalls().length, 1)
  assert.deepEqual(refusalText(error), { what: error.message, action: error.action })
  await m.worker.deactivate()
  // A refusal of the CLI is said in the panel's words.
  for (const refusal of [PROPOSAL_CLOSED, NOT_A_PROPOSAL, PROPOSAL_ACCEPTED]) {
    const closed = await launchMachine([refusedAs('proposal decline ', refusal.code)])
    const answer = await closed.worker.request('proposal.decline', { project: HANDLE, root: closed.f.root, doc: 301, reason: 'No' })
    assert.deepEqual(answer, { ok: false, error: refusal })
    await closed.worker.deactivate()
  }
})

// --- the stages and the sessions ---

test('sdd.list answers the JSON of conport sdd list', async () => {
  const f = fake([{ match: 'sdd list', stdout: json(SDD_LIST) }])
  const worker = await mountWorker(f.worker, { host: f.host() })
  assert.deepEqual(await worker.request('sdd.list', { project: HANDLE, root: f.root }), { ok: true, data: SDD_LIST })
  // One read of the stages: epics and tasks are not listed apart from it.
  assert.deepEqual(f.conportCalls(), [sddListArgs(HANDLE)])
  await worker.deactivate()
  // A refusal of the CLI reaches the panel as it gave it.
  const refusing = fake([{ match: 'sdd list', code: 2, stdout: json({ ok: false, error: NO_KEY }) }])
  const refused = await mountWorker(refusing.worker, { host: refusing.host() })
  assert.deepEqual(await refused.request('sdd.list', { project: HANDLE, root: refusing.root }), { ok: false, error: NO_KEY })
  await refused.deactivate()
})

test('sdd.taken runs conport orca taken: the rows in progress and the live launches', async () => {
  const taken = { ...TAKEN, launches: [{ row: 'task-42', mode: 'review', agent: 'codex', terminal: 'term-9' }] }
  const m = await launchMachine([{ match: 'orca taken', stdout: json(taken) }])
  assert.deepEqual(await m.worker.request('sdd.taken', { project: HANDLE, root: m.f.root }), { ok: true, data: taken })
  // The light read alone: the full list is not read behind it.
  assert.deepEqual(m.f.conportCalls(), [orcaTakenArgs({ project: HANDLE, root: m.f.root })])
  assertNothingOwn(m)
  await m.worker.deactivate()
})

/** The terminals an earlier release of the panel kept, broken records and other projects among them. */
const EARLIER = {
  [`session:${HANDLE}:7`]: { terminal: 'term-epic', way: 'workflow' },
  [`session:${HANDLE}:task-41`]: { terminal: 'term-idea' },
  [`session:${HANDLE}:${doc(30)}`]: { terminal: 'term-spec' },
  [`session:${HANDLE}:plan-9`]: { terminal: 'term-plan' },
  [`session:${HANDLE}:task-42`]: { terminal: '' },
  [`session:${HANDLE}:task-43`]: 'term-odd',
  [`session:${HANDLE}:odd key`]: { terminal: 'term-odd' },
  'session:prother000:task-1': { terminal: 'term-other' }
}
const EARLIER_PAIRS = ['epic-7=term-epic', 'task-41=term-idea', `${doc(30)}=term-spec`, 'plan-9=term-plan']

test('the terminals an earlier release remembered go to every command that looks for one, and none is written', async () => {
  const m = await launchMachine(
    [
      { match: 'orca session', stdout: json({ sessions: [NO_SESSION] }) },
      { match: 'orca show', stdout: json({ ok: true }) },
      { match: 'orca ', stdout: opened('task-41') }
    ],
    { storage: EARLIER }
  )
  const at = { project: HANDLE, root: m.f.root }
  const row: RowRef = { kind: 'idea', id: 41 }
  await m.worker.request('rows.sessions', { ...at, rows: [row] })
  await m.worker.request('terminal.show', { ...at, row })
  await m.worker.request('idea.start', { ...at, task: 41, agent: 'codex' })
  const of = { ...at, earlier: EARLIER_PAIRS }
  assert.deepEqual(m.f.conportCalls(), [
    orcaSessionArgs({ ...of, rows: [row] }),
    orcaShowArgs({ ...of, row }),
    orcaStartArgs({ ...of, of: { command: 'idea', task: 41 }, agent: 'codex' })
  ])
  assert.deepEqual(m.storage(), { ...EARLIER, [`launcher:${HANDLE}`]: 'codex' })
  await m.worker.deactivate()
})

test('rows.sessions names every row with what it goes on from in one run, and answers in their order', async () => {
  const rows: RowRef[] = [
    { kind: 'epic', id: 15, spec: 20, idea: 5 },
    { kind: 'spec', doc: 30, idea: null },
    { kind: 'task', id: 51 }
  ]
  const sessions = [
    { ...NO_SESSION, row: 'epic-15', at: 'task-5', terminal: 'term-5', mode: 'idea' },
    { row: doc(30), error: { code: 'busy', message: 'busy', action: 'wait' } },
    { ...NO_SESSION, row: 'task-51', at: 'task-51', terminal: 'term-51', mode: 'review' }
  ]
  const m = await launchMachine([{ match: 'orca session', stdout: json({ sessions }) }])
  assert.deepEqual(await m.worker.request('rows.sessions', { project: HANDLE, root: m.f.root, rows }), {
    ok: true,
    data: [{ terminal: 'term-5', mode: 'idea' }, { terminal: null, mode: null }, { terminal: 'term-51', mode: 'review' }]
  })
  assert.deepEqual(m.f.conportCalls().map((call) => call.slice(0, 5)), [['orca', 'session', `epic-15/${doc(20)}/task-5`, `${doc(30)}/`, 'task-51/']])
  // No row: nothing to run. A name is refused.
  assert.deepEqual(await m.worker.request('rows.sessions', { project: HANDLE, root: m.f.root, rows: [] }), { ok: true, data: [] })
  assert.deepEqual(await m.worker.request('rows.sessions', { project: 'shop-api', root: m.f.root, rows }), { ok: false, error: NOT_HANDLE })
  // An answer that is not one per row is not read by guess.
  const short = await m.worker.request('rows.sessions', { project: HANDLE, root: m.f.root, rows: rows.slice(1) })
  assert.equal(short.ok === false && short.error.code, 'bad_output')
  assert.equal(m.f.conportCalls().length, 2)
  await m.worker.deactivate()
})

/** The repository the session of epic 7 is asked for. */
const ROOT_OF_MACHINE = tmpdir()

/** Asks for the session of epic 7, which the CLI answers with `answer`. */
async function session(answer: Record<string, unknown>, storage: Record<string, unknown> = {}) {
  const m = await launchMachine([{ match: 'orca session epic-7/ ', stdout: json({ sessions: [answer] }) }], { storage })
  const got = await m.worker.request('epic.session', { project: HANDLE, root: ROOT_OF_MACHINE, epic: 7 })
  await m.worker.deactivate()
  return got
}

test('epic.session tells the working copy of the epic and its own session, not the one it goes on from', async () => {
  const choice = { harness: 'claude', roles: DEFAULT_ROLES }
  assert.deepEqual(await session(NO_SESSION), { ok: true, data: { ...choice, worktree: null, alive: false, terminal: null } })
  assert.deepEqual(await session({ ...NO_SESSION, copy: '/copies/epic-7' }), { ok: true, data: { ...choice, worktree: '/copies/epic-7', alive: false, terminal: null } })
  assert.deepEqual(await session(EPIC_SESSION), { ok: true, data: { ...choice, worktree: '/copies/epic-7', alive: true, terminal: 'term-epic' } })
  // The session of its plan is in the root: the row tells it, not the epic.
  assert.deepEqual(await session({ ...EPIC_SESSION, at: 'plan-7', worktree: '/repo' }), { ok: true, data: { ...choice, worktree: '/copies/epic-7', alive: false, terminal: null } })
  // The one an earlier release opened in the root has no copy.
  assert.deepEqual(await session({ ...EPIC_SESSION, worktree: ROOT_OF_MACHINE, copy: null }), { ok: true, data: { ...choice, worktree: null, alive: true, terminal: 'term-epic' } })
})

test('epic.session of a live session names the agent and the roles it was started with, not the stored choice', async () => {
  const stored = { [`harness:${HANDLE}:7`]: 'claude', [`roles:${HANDLE}:7`]: TYPES }
  const of = async (answer: Record<string, unknown>) => {
    const got = await session({ ...EPIC_SESSION, ...answer }, stored)
    return got.ok ? { harness: got.data.harness, roles: got.data.roles } : got.error
  }
  assert.deepEqual(await of({ agent: 'codex', roles: OTHER_TYPES }), { harness: 'codex', roles: OTHER_TYPES })
  // Nobody recorded its roles: the stored ones are of its harness, or of another.
  assert.deepEqual(await of({ agent: 'claude', roles: null }), { harness: 'claude', roles: TYPES })
  assert.deepEqual(await of({ agent: 'codex', roles: null }), { harness: 'codex', roles: DEFAULT_ROLES })
  // An agent the panel cannot start, an agent not told, and a session that is not live or not its own leave the choice.
  const choice = { harness: 'claude', roles: TYPES }
  assert.deepEqual(await of({ agent: 'gemini', roles: null }), choice)
  assert.deepEqual(await of({ agent: null }), choice)
  assert.deepEqual(await of({ agent: 'codex', roles: OTHER_TYPES, terminal: null }), choice)
  assert.deepEqual(await of({ agent: 'codex', roles: OTHER_TYPES, at: 'plan-7' }), choice)
  // Its copy is on another branch for a while: the session is still in it, not in the root.
  const away = await session({ ...EPIC_SESSION, copy: null })
  assert.equal(away.ok && away.data.worktree, '/copies/epic-7')
})

test('epic.session answers the stored harness and roles, and the defaults for a new epic', async () => {
  const chosen = async (storage: Record<string, unknown>) => {
    const answer = await session(NO_SESSION, storage)
    // The state names no way, whatever was stored.
    assert.equal(answer.ok && 'way' in answer.data, false)
    return answer.ok ? { harness: answer.data.harness, roles: answer.data.roles } : answer.error
  }
  assert.deepEqual(DEFAULT_ROLES, {
    implementer: 'conport:sdd-implementer',
    reviewer: 'conport:sdd-task-reviewer',
    gapHunter: 'conport:sdd-gap-hunter',
    finalReviewer: 'conport:sdd-final-reviewer'
  })
  assert.deepEqual(await chosen({}), { harness: 'claude', roles: DEFAULT_ROLES })
  // A new epic takes the harness of the last start in the project.
  assert.deepEqual(await chosen({ [`harness:${HANDLE}`]: 'codex' }), { harness: 'codex', roles: DEFAULT_ROLES })
  // What another epic and another project chose, and the old record of the project, are not read.
  const elsewhere = {
    [`way:${HANDLE}:15`]: 'workflow',
    [`harness:${HANDLE}:15`]: 'cursor',
    [`roles:${HANDLE}:15`]: TYPES,
    [`way:${HANDLE}:70`]: 'workflow',
    [`harness:${HANDLE}:70`]: 'cursor',
    'way:prother000:7': 'workflow',
    'harness:prother000:7': 'cursor',
    'harness:prother000': 'cursor',
    [`roles:${HANDLE}`]: ROLES,
    [`prepare:${HANDLE}`]: 'cursor',
    [`launcher:${HANDLE}`]: 'cursor'
  }
  assert.deepEqual(await chosen(elsewhere), { harness: 'claude', roles: DEFAULT_ROLES })
  // The records of the epic itself win over the harness of the project.
  const own = { [`way:${HANDLE}:7`]: 'workflow', [`harness:${HANDLE}:7`]: 'claude', [`roles:${HANDLE}:7`]: TYPES, [`harness:${HANDLE}`]: 'codex' }
  assert.deepEqual(await chosen({ ...elsewhere, ...own }), { harness: 'claude', roles: TYPES })
  // A record that is not what a start writes is no record.
  const broken = { [`way:${HANDLE}:7`]: 'dispatcher', [`harness:${HANDLE}:7`]: '', [`roles:${HANDLE}:7`]: { ...TYPES, reviewer: 7 }, [`harness:${HANDLE}`]: 3 }
  assert.deepEqual(await chosen(broken), { harness: 'claude', roles: DEFAULT_ROLES })
  assert.deepEqual(await chosen({ [`roles:${HANDLE}:7`]: {} }), { harness: 'claude', roles: DEFAULT_ROLES })
})

test('epic.session and terminal.show refuse a project that is not named by its handle, and tell a refusal of the CLI', async () => {
  const m = await launchMachine([refusedAs('orca session', 'runtime_unavailable'), refusedAs('orca show', 'session_gone')])
  const at = { project: 'shop-api', root: m.f.root }
  const row: RowRef = { kind: 'epic', id: 7, spec: null, idea: null }
  assert.deepEqual(await m.worker.request('epic.session', { ...at, epic: 7 }), { ok: false, error: NOT_HANDLE })
  assert.deepEqual(await m.worker.request('terminal.show', { ...at, row }), { ok: false, error: NOT_HANDLE })
  assert.deepEqual(m.f.conportCalls(), [])
  const refused = await m.worker.request('epic.session', { ...at, project: HANDLE, epic: 7 })
  assert.equal(refused.ok === false && refusalText(refused.error).what, 'Orca did not answer')
  const tail = 'has no live session: its terminal is closed or its agent has exited'
  const gone: Array<[RowRef, string]> = [[row, `Epic 7 ${tail}`], [{ kind: 'idea', id: 43 }, `Task 43 ${tail}`], [{ kind: 'spec', doc: 31, idea: 43 }, `Spec ${doc(31)} ${tail}`]]
  for (const [asked, message] of gone) {
    const answer = await m.worker.request('terminal.show', { ...at, project: HANDLE, row: asked })
    assert.deepEqual(answer, { ok: false, error: { code: 'session_gone', message, action: 'Press Refresh.' } })
  }
  await m.worker.deactivate()
})

test('the launcher of an earlier release is read once from prepare:<project> and moved to launcher:<project>', async () => {
  const f = fake([{ match: 'epic agents', stdout: json(AGENTS) }])
  const host = f.host({ 'agents.list': { agents: [] } }, { [`prepare:${HANDLE}`]: 'codex', 'prepare:prother000': 'cursor' })
  const worker = await mountWorker(f.worker, { host })
  const launcherOf = async (): Promise<unknown> => {
    const answer = await worker.request('agents.get', { project: HANDLE, root: f.root })
    return answer.ok ? answer.data.launcher : answer.error
  }
  assert.equal(await launcherOf(), 'codex')
  // Moved: the new key holds it, the old one is gone; another project is left until it is read.
  assert.deepEqual(host.data().storage, { [`launcher:${HANDLE}`]: 'codex', 'prepare:prother000': 'cursor' })
  assert.equal(await launcherOf(), 'codex')
  assert.deepEqual(host.data().storage, { [`launcher:${HANDLE}`]: 'codex', 'prepare:prother000': 'cursor' })
  await worker.deactivate()
  // A launcher already there wins over the old record, which is dropped all the same; a broken old record moves nothing.
  const cases: Array<[Record<string, unknown>, unknown, Record<string, unknown>]> = [
    [{ [`launcher:${HANDLE}`]: 'claude', [`prepare:${HANDLE}`]: 'codex' }, 'claude', { [`launcher:${HANDLE}`]: 'claude' }],
    [{ [`prepare:${HANDLE}`]: 7 }, null, {}],
    [{ [`prepare:${HANDLE}`]: '' }, null, {}]
  ]
  for (const [storage, launcher, after] of cases) {
    const g = fake([{ match: 'epic agents', stdout: json(AGENTS) }])
    const h = g.host({ 'agents.list': { agents: [] } }, storage)
    const w = await mountWorker(g.worker, { host: h })
    const answer = await w.request('agents.get', { project: HANDLE, root: g.root })
    assert.equal(answer.ok && answer.data.launcher, launcher, JSON.stringify(storage))
    assert.deepEqual(h.data().storage, after, JSON.stringify(storage))
    await w.deactivate()
  }
})

// --- epic.tasks ---

/** A task as `conport api tasks list` prints it: with more fields than the panel reads. */
const listedTask = (task: EpicTask): Record<string, unknown> => ({ ...task, kind: 'task', priority: 3, parent_task_id: 7, description: 'A long text' })

const tasksPage = (offset: number, tasks: EpicTask[], total: number): FakeAnswer => ({
  match: `api tasks list --parent_task_id 7 --status ALL --include_snoozed true --limit 200 --offset ${offset} --project ${HANDLE}`,
  stdout: json({ tasks: tasks.map(listedTask), total })
})

const tasksCall = (offset: number): string[] => [
  'api', 'tasks', 'list', '--parent_task_id', '7', '--status', 'ALL', '--include_snoozed', 'true', '--limit', '200', '--offset', String(offset), '--project', HANDLE
]

async function epicTasks(conport: FakeAnswer[]) {
  const f = fake(conport)
  const worker = await mountWorker(f.worker, { host: f.host() })
  const answer = await worker.request('epic.tasks', { project: HANDLE, root: f.root, epic: 7 })
  await worker.deactivate()
  return { f, answer }
}

test('epic.tasks names the seven statuses and puts the cancelled last', async () => {
  const cancelled: EpicTask = { id: 29, title: 'Keep the old ranking', status: 'CANCELLED' }
  const { f, answer } = await epicTasks([tasksPage(0, [...EPIC_TASKS, cancelled], 8)])
  // The number, the title and the status of each: by the number, the cancelled ones after the rest.
  assert.deepEqual(answer, {
    ok: true,
    data: [
      { id: 31, title: 'Store the embeddings', status: 'DONE' },
      { id: 32, title: 'Build the index', status: 'REVIEW' },
      { id: 33, title: 'Search by a phrase', status: 'IN_PROGRESS' },
      { id: 34, title: 'Read the queries', status: 'BLOCKED' },
      { id: 35, title: 'Rank the answers', status: 'TODO' },
      { id: 36, title: 'Measure the search', status: 'PARKED' },
      { id: 29, title: 'Keep the old ranking', status: 'CANCELLED' },
      { id: 30, title: 'Drop the old index', status: 'CANCELLED' }
    ]
  })
  assert.equal(new Set(EPIC_TASKS.map((task) => task.status)).size, 7)
  assert.deepEqual(f.conportCalls(), [tasksCall(0)])
  assert.deepEqual(f.orcaCalls(), [])
  // An epic without a task.
  const empty = await epicTasks([tasksPage(0, [], 0)])
  assert.deepEqual(empty.answer, { ok: true, data: [] })
  assert.deepEqual(empty.f.conportCalls(), [tasksCall(0)])
})

test('epic.tasks reads every page of an epic with more than 200 tasks', async () => {
  const all: EpicTask[] = Array.from({ length: 450 }, (_, i) => ({ id: 1000 - i, title: `Task ${1000 - i}`, status: i === 449 ? 'CANCELLED' : 'TODO' }))
  const { f, answer } = await epicTasks([tasksPage(0, all.slice(0, 200), 450), tasksPage(200, all.slice(200, 400), 450), tasksPage(400, all.slice(400), 450)])
  assert.equal(answer.ok && answer.data.length, 450)
  assert.deepEqual(answer.ok && answer.data.slice(0, 2).map((task) => task.id), [552, 553])
  assert.deepEqual(answer.ok && answer.data.at(-1), { id: 551, title: 'Task 551', status: 'CANCELLED' })
  assert.deepEqual(f.conportCalls(), [tasksCall(0), tasksCall(200), tasksCall(400)])
  // Exactly a page: no second one is asked for.
  const page = await epicTasks([tasksPage(0, all.slice(0, 200), 200)])
  assert.equal(page.answer.ok && page.answer.data.length, 200)
  assert.deepEqual(page.f.conportCalls(), [tasksCall(0)])
  // One task over a page.
  const over = await epicTasks([tasksPage(0, all.slice(0, 200), 201), tasksPage(200, all.slice(200, 201), 201)])
  assert.equal(over.answer.ok && over.answer.data.length, 201)
  assert.deepEqual(over.f.conportCalls(), [tasksCall(0), tasksCall(200)])
  // A page that comes empty before the total is reached ends the reading: tasks were removed meanwhile.
  const fewer = await epicTasks([tasksPage(0, all.slice(0, 2), 5), tasksPage(2, [], 5)])
  assert.equal(fewer.answer.ok && fewer.answer.data.length, 2)
  assert.deepEqual(fewer.f.conportCalls(), [tasksCall(0), tasksCall(2)])
})

test('epic.tasks returns the refusal of the cli, of the first page or of a later one', async () => {
  const refused = (offset: number): FakeAnswer => ({ ...tasksPage(offset, [], 0), code: 1, stdout: json({ ok: false, error: NO_KEY }) })
  assert.deepEqual((await epicTasks([refused(0)])).answer, { ok: false, error: NO_KEY })
  const first = Array.from({ length: 200 }, (_, i): EpicTask => ({ id: i + 1, title: `Task ${i + 1}`, status: 'TODO' }))
  // A part of the tasks is not shown as all of them.
  assert.deepEqual((await epicTasks([tasksPage(0, first, 300), refused(200)])).answer, { ok: false, error: NO_KEY })
  // An answer that is no list of tasks.
  const odd = await epicTasks([{ match: 'api tasks list', stdout: json({ detail: 'ok' }) }])
  assert.deepEqual(odd.answer, { ok: false, error: { code: 'bad_output', message: 'conport answered without a list of tasks', action: 'Update conport.' } })
})

// --- subagents.get ---

async function subagentsOf(harness: string, conport: FakeAnswer[]) {
  const f = fake(conport)
  const worker = await mountWorker(f.worker, { host: f.host() })
  const answer = await worker.request('subagents.get', { root: f.root, harness })
  await worker.deactivate()
  return { f, answer }
}

test('subagents.get returns what epic subagents answered', async () => {
  const { f, answer } = await subagentsOf('claude', [{ match: 'epic subagents --harness claude --json', stdout: json(SUBAGENTS) }])
  assert.deepEqual(answer, { ok: true, data: SUBAGENTS })
  assert.deepEqual(f.conportCalls(), [['epic', 'subagents', '--harness', 'claude', '--json']])
  assert.deepEqual(f.orcaCalls(), [])
  // A harness without typed subagents answers so, and that is passed on.
  const untyped = { harness: 'codex', typed: false, subagents: [] }
  const codex = await subagentsOf('codex', [{ match: 'epic subagents --harness codex --json', stdout: json(untyped) }])
  assert.deepEqual(codex.answer, { ok: true, data: untyped })
})

test('subagents.get returns the refusal of the cli', async () => {
  const error = {
    code: 'subagents_unavailable',
    message: 'claude plugin list did not answer',
    action: 'install Claude Code or make claude visible on the PATH, then run the command again'
  }
  // As `--json` prints a refusal, and as the one line of the error stream.
  const printed: Array<Omit<FakeAnswer, 'match'>> = [
    { code: 1, stdout: json({ ok: false, error }) },
    { code: 1, stderr: `${error.code}: ${error.message} — ${error.action}\n` }
  ]
  for (const answer of printed) {
    const refused = await subagentsOf('claude', [{ match: 'epic subagents', ...answer }])
    assert.deepEqual(refused.answer, { ok: false, error })
  }
  const unknown = { code: 'invalid_argument', message: 'unknown harness "aider"', action: 'choose one of claude, codex, cursor' }
  const aider = await subagentsOf('aider', [{ match: 'epic subagents --harness aider', code: 2, stdout: json({ ok: false, error: unknown }) }])
  assert.deepEqual(aider.answer, { ok: false, error: unknown })
})

test('subagents.get refuses a harness that is not named', async () => {
  const error = { code: 'harness_invalid', message: 'No harness is named', action: "Choose the epic's harness." }
  for (const harness of ['', '  ', 7, null, undefined]) {
    const { f, answer } = await subagentsOf(harness as string, [])
    assert.deepEqual(answer, { ok: false, error }, JSON.stringify(harness))
    assert.deepEqual(f.conportCalls(), [])
  }
  assert.deepEqual(refusalText(error), { what: error.message, action: error.action })
})
