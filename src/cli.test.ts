// What the plugin keeps of the CLI: the subagent types, the agent kinds and the arguments of the
// commands the worker runs. The texts of the agents and their terminals are the CLI's.
// The assert of orca/testing is Node's, but its typings leave doesNotMatch out.
import { doesNotMatch } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { assert, test } from 'orca/testing'
import { HANDLE } from '../test/fixtures'
import * as cli from './cli'
import {
  CLI_VERSION,
  CONPORT,
  DEFAULT_ROLES,
  FIXER_TYPE,
  ROLE_TYPE_FORM,
  TASK_AGENTS,
  orcaSessionArgs,
  orcaShowArgs,
  orcaStartArgs,
  orcaTakenArgs,
  proposalDeclineArgs,
  rowArg,
  sddListArgs
} from './cli'
import type { StartOf } from './cli'
import type { HandMode, Roles } from './protocol'

/** A document as the CLI names it, `doc-<N>`, made from its number. */
const doc = (n: number): string => `doc-${n}`

const OTHER_ROLES: Roles = {
  implementer: 'sdd-implementer',
  reviewer: 'team:strict-reviewer',
  gapHunter: 'gap.hunter',
  finalReviewer: 'final_reviewer-2'
}

test('passesWrapperVersion: npx runs the pinned CLI with the plugin version before the command', () => {
  const { version } = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.deepEqual([...CONPORT, ...sddListArgs(HANDLE)], [
    'npx', '-y', `conport@${CLI_VERSION}`, `--caller=conport-orca/${version}`, 'sdd', 'list', '-p', HANDLE, '--json'
  ])
})

test('the default roles are the types of the conport plugin, and the fixer is never chosen', () => {
  assert.deepEqual(DEFAULT_ROLES, {
    implementer: 'conport:sdd-implementer',
    reviewer: 'conport:sdd-task-reviewer',
    gapHunter: 'conport:sdd-gap-hunter',
    finalReviewer: 'conport:sdd-final-reviewer'
  })
  assert.equal(FIXER_TYPE, 'conport:sdd-fixer')
})

test('a role type is a plain name', () => {
  for (const type of [...Object.values(DEFAULT_ROLES), ...Object.values(OTHER_ROLES), FIXER_TYPE]) {
    assert.match(type, ROLE_TYPE_FORM)
  }
  for (const type of ['', 'two words', "it's", 'a"b', 'a\nb', 'a`b', 'a$b', 'a/b']) {
    doesNotMatch(type, ROLE_TYPE_FORM)
  }
})

test('only the agents that take their task as an argument can be handed one', () => {
  assert.deepEqual(TASK_AGENTS, ['claude', 'codex', 'cursor'])
  // The name of an earlier release is gone: every reader takes TASK_AGENTS.
  assert.equal('PREPARE_AGENTS' in cli, false)
})

test('the texts of the tasks and the command lines of the agents are not built by the plugin', () => {
  for (const name of ['epicTask', 'prepareTask', 'handTask', 'commandLine', 'ideaPromptArgs', 'epicPromptArgs']) {
    assert.equal(name in cli, false, name)
  }
})

const AT = { project: HANDLE, root: '/work/app' }
const PLACE = ['-p', HANDLE, '--root', '/work/app', '--json']

test('each start names its row, its agent and the repository, and brings the terminal forward', () => {
  const start = (of: StartOf, agent = 'codex') => orcaStartArgs({ ...AT, of, agent })
  assert.deepEqual(start({ command: 'idea', task: 41 }), ['orca', 'idea', '41', '--agent', 'codex', '--focus', ...PLACE])
  assert.deepEqual(start({ command: 'proposal', doc: 301 }), ['orca', 'proposal', doc(301), '--agent', 'codex', '--focus', ...PLACE])
  assert.deepEqual(start({ command: 'spec', target: { doc: 30 } }), ['orca', 'spec', doc(30), '--agent', 'codex', '--focus', ...PLACE])
  assert.deepEqual(start({ command: 'spec', target: { epic: 9 } }), ['orca', 'spec', 'task-9', '--agent', 'codex', '--focus', ...PLACE])
  for (const mode of ['do', 'review', 'fix'] as HandMode[]) {
    assert.deepEqual(start({ command: 'task', task: 41, mode }), ['orca', 'task', '41', '--mode', mode, '--agent', 'codex', '--focus', ...PLACE])
  }
  assert.deepEqual(start({ command: 'epic', epic: 7, harness: 'claude', roles: OTHER_ROLES }, 'claude'), [
    'orca', 'epic', '7',
    '--implementer', 'sdd-implementer', '--reviewer', 'team:strict-reviewer', '--gap-hunter', 'gap.hunter', '--final-reviewer', 'final_reviewer-2',
    '--agent', 'claude', '--focus', ...PLACE
  ])
})

test('an epic in another harness names no type: the roles go by the texts of the CLI', () => {
  // Types Claude Code would refuse are never read for another harness.
  const roles = { ...OTHER_ROLES, reviewer: 'my reviewer' }
  for (const harness of ['codex', 'cursor']) {
    assert.deepEqual(orcaStartArgs({ ...AT, of: { command: 'epic', epic: 12, harness, roles }, agent: harness }), [
      'orca', 'epic', '12', '--agent', harness, '--focus', ...PLACE
    ])
  }
})

test("the person's word and what Orca knows of the agent are flags, absent when not said", () => {
  const start = (extra: object) => orcaStartArgs({ ...AT, of: { command: 'idea', task: 41 }, agent: 'claude', ...extra })
  assert.deepEqual(start({ agentFound: true, takeOver: true, again: true }).slice(3, -5), ['--agent', 'claude', '--agent-found', '--take-over', '--again', '--focus'])
  assert.deepEqual(start({ agentFound: false, takeOver: false, again: false }), start({}))
})

test('a row is named with what it goes on from, so ConPort is not asked for it', () => {
  assert.equal(rowArg({ kind: 'idea', id: 41 }), 'task-41/')
  assert.equal(rowArg({ kind: 'task', id: 51 }), 'task-51/')
  assert.equal(rowArg({ kind: 'spec', doc: 30, idea: null }), `${doc(30)}/`)
  assert.equal(rowArg({ kind: 'spec', doc: 30, idea: 6 }), `${doc(30)}/task-6`)
  assert.equal(rowArg({ kind: 'epic', id: 15, spec: null, idea: null }), 'epic-15/')
  assert.equal(rowArg({ kind: 'epic', id: 15, spec: 20, idea: 5 }), `epic-15/${doc(20)}/task-5`)
})

test('the reads name the project and the repository, with the terminals an earlier release remembered', () => {
  const earlier = ['task-41=term-1', 'epic-7=term-2']
  const old = ['--earlier', 'task-41=term-1', '--earlier', 'epic-7=term-2']
  const place = ['-p', HANDLE, '--root', '/work/app', ...old, '--json']
  assert.deepEqual(sddListArgs(HANDLE), ['sdd', 'list', '-p', HANDLE, '--json'])
  assert.deepEqual(orcaTakenArgs(AT), ['orca', 'taken', ...PLACE])
  assert.deepEqual(orcaSessionArgs({ ...AT, earlier, rows: [{ kind: 'idea', id: 41 }, { kind: 'task', id: 51 }] }), ['orca', 'session', 'task-41/', 'task-51/', ...place])
  assert.deepEqual(orcaShowArgs({ ...AT, earlier, row: { kind: 'idea', id: 41 } }), ['orca', 'show', 'task-41/', ...place])
})

test('a proposal is declined by its document', () => {
  assert.deepEqual(proposalDeclineArgs({ doc: 301, project: HANDLE, reason: 'Out of scope for this year' }), [
    'proposal', 'decline', doc(301), '-p', HANDLE, '--reason', 'Out of scope for this year', '--json'
  ])
})

test('a value the shell would read is one argument of the command: the CLI is run without a shell', () => {
  // A path and a reason as a person may name them reach the CLI word for word.
  const root = "/work/my app's $(x)"
  const start = orcaStartArgs({ project: HANDLE, root, of: { command: 'idea', task: 41 }, agent: 'claude' })
  assert.equal(start[start.indexOf('--root') + 1], root)
  const reason = `it's "not" $now \`x\``
  const decline = proposalDeclineArgs({ doc: 301, project: HANDLE, reason })
  assert.equal(decline[decline.indexOf('--reason') + 1], reason)
})
