import type { MockInstance } from 'vitest'
import type { Runner } from '../../src'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AGENTS, parseNa, parseNi, parseNlx, parseNun, parseNup, runCli } from '../../src'

let basicLog: MockInstance, errorLog: MockInstance, warnLog: MockInstance, infoLog: MockInstance

function runCliTest(fixtureName: string, agent: string, runner: Runner, args: string[]) {
  return async () => {
    const cwd = await fs.mkdtemp(path.join(tmpdir(), 'ni-'))
    const fixture = path.join(__dirname, '..', 'fixtures', fixtureName, agent)
    await fs.cp(fixture, cwd, { recursive: true })

    await runCli(
      async (agent, _, ctx) => {
        // we override the args to be test specific
        return runner(agent, args, ctx)
      },
      {
        programmatic: true,
        cwd,
        args,
      },
    ).catch((e) => {
      // it will always throw if ezspawn is mocked
      if (e.command)
        expect(e.command).toMatchSnapshot()
      else
        expect(e.message).toMatchSnapshot()
    })
  }
}

/**
 * Helper: create a temp dir pre-populated with a fixture,
 * returning the resolved path.
 */
async function createFixtureDir(fixturePath: string): Promise<string> {
  const cwd = await fs.mkdtemp(path.join(tmpdir(), 'ni-'))
  const fixture = path.join(__dirname, '..', 'fixtures', fixturePath)
  await fs.cp(fixture, cwd, { recursive: true })
  return cwd
}

beforeAll(() => {
  basicLog = vi.spyOn(console, 'log')
  warnLog = vi.spyOn(console, 'warn')
  errorLog = vi.spyOn(console, 'error')
  infoLog = vi.spyOn(console, 'info')

  vi.mock('tinyexec', async (importOriginal) => {
    const mod = await importOriginal() as any
    return {
      ...mod,
      x: (cmd: string, args?: string[]) => {
        // break execution flow for easier snapshotting
        // eslint-disable-next-line no-throw-literal
        throw { command: [cmd, ...(args ?? [])].join(' ') }
      },
    }
  })
})

afterAll(() => {
  vi.resetAllMocks()
})

const agents = [...AGENTS, 'unknown']
const fixtures = ['lockfile', 'packager']
const skippedAgents: string[] = []

// matrix testing of: fixtures x agents x commands
fixtures.forEach(fixture => describe(fixture, () => agents.forEach(agent => describe(agent, () => {
  if (skippedAgents.includes(agent))
    return it.skip(`skipped for ${agent}`, () => {})

  /** na */
  it('na', runCliTest(fixture, agent, parseNa, []))
  it('na run foo', runCliTest(fixture, agent, parseNa, ['run', 'foo']))

  /** ni */
  it('ni', runCliTest(fixture, agent, parseNi, []))
  it('ni foo', runCliTest(fixture, agent, parseNi, ['foo']))
  it('ni foo -D', runCliTest(fixture, agent, parseNi, ['foo', '-D']))
  it('ni --frozen', runCliTest(fixture, agent, parseNi, ['--frozen']))
  it('ni -g foo', runCliTest(fixture, agent, parseNi, ['-g', 'foo']))

  /** nlx */
  it('nlx', runCliTest(fixture, agent, parseNlx, ['foo']))

  /** nup */
  it('nup', runCliTest(fixture, agent, parseNup, []))
  it('nup -i', runCliTest(fixture, agent, parseNup, ['-i']))

  /** nun */
  it('nun foo', runCliTest(fixture, agent, parseNun, ['foo']))
  it('nun -g foo', runCliTest(fixture, agent, parseNun, ['-g', 'foo']))

  it('no logs', () => {
    expect(basicLog).not.toHaveBeenCalled()
    expect(warnLog).not.toHaveBeenCalled()
    expect(errorLog).not.toHaveBeenCalled()
    expect(infoLog).not.toHaveBeenCalled()
  })
}))))

// ── debug mode (? dry-run) ────────────────────────────────────
// https://github.com/antfu-collective/ni/issues/266

describe('debug mode', () => {
  beforeAll(() => basicLog.mockClear())

  it('ni ? resolves and prints the command without executing', runCliTest('lockfile', 'npm', parseNi, ['@antfu/ni', '?']))

  it('should print the resolved npm install command directly', () => {
    expect(basicLog).toHaveBeenCalledOnce()
    // Direct assertion instead of snapshot: the output must be exactly
    // the resolved package-manager command + args.
    expect(basicLog.mock.calls[0][0]).toBe('npm i @antfu/ni')
  })
})

// ── -C flag (integration) ─────────────────────────────────────

describe('-C flag (integration)', () => {
  it('uses -C directory for detection and does not forward -C to the package manager', async () => {
    const cwd = await createFixtureDir('lockfile/pnpm')

    // Run from os.tmpdir() but point -C at the pnpm fixture.
    // The thrown command (from the tinyexec mock) must contain pnpm,
    // proving that detection used the -C directory.
    await runCli(
      async (agent, _, ctx) => parseNi(agent, ['lodash'], ctx),
      {
        programmatic: true,
        cwd: tmpdir(),
        args: ['-C', cwd, 'lodash'],
      },
    ).catch((e) => {
      expect(e.command).toContain('pnpm')
      expect(e.command).toContain('lodash')
      // -C and the directory must NOT leak into the final command
      expect(e.command).not.toContain('-C')
      expect(e.command).not.toContain(cwd)
    })
  })

  it('works with dry-run (?): prints the command using the detected agent from -C dir', async () => {
    const logSpy = basicLog
    logSpy.mockClear()

    const cwd = await createFixtureDir('lockfile/yarn')

    await runCli(
      async (agent, _, ctx) => parseNi(agent, ['lodash'], ctx),
      {
        programmatic: true,
        cwd: tmpdir(),
        args: ['-C', cwd, 'lodash', '?'],
        detectVolta: false,
      },
    )

    expect(logSpy).toHaveBeenCalledOnce()
    // Should detect yarn from the fixture, not whatever is in tmpdir
    expect(logSpy.mock.calls[0][0]).toBe('yarn add lodash')
  })
})

// ── --agent flag (integration) ────────────────────────────────

describe('--agent flag (integration)', () => {
  let stdoutWriteSpy: MockInstance

  beforeAll(() => {
    stdoutWriteSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterAll(() => {
    stdoutWriteSpy.mockRestore()
  })

  it('prints the detected agent for a pnpm lockfile project', async () => {
    stdoutWriteSpy.mockClear()
    const cwd = await createFixtureDir('lockfile/pnpm')

    await runCli(
      async (agent, _, ctx) => parseNi(agent, [], ctx),
      { programmatic: true, cwd, args: ['--agent'] },
    )

    expect(stdoutWriteSpy).toHaveBeenCalledWith('pnpm\n')
  })

  it('prints the detected agent for a bun lockfile project', async () => {
    stdoutWriteSpy.mockClear()
    const cwd = await createFixtureDir('lockfile/bun')

    await runCli(
      async (agent, _, ctx) => parseNi(agent, [], ctx),
      { programmatic: true, cwd, args: ['--agent'] },
    )

    expect(stdoutWriteSpy).toHaveBeenCalledWith('bun\n')
  })

  it('prints the agent from packageManager field (packager fixture)', async () => {
    stdoutWriteSpy.mockClear()
    const cwd = await createFixtureDir('packager/npm')

    await runCli(
      async (agent, _, ctx) => parseNi(agent, [], ctx),
      { programmatic: true, cwd, args: ['--agent'] },
    )

    expect(stdoutWriteSpy).toHaveBeenCalledWith('npm\n')
  })

  it('does not call the runner or execute any command', async () => {
    stdoutWriteSpy.mockClear()
    const runnerSpy = vi.fn<Runner>(() => ({ command: 'npm', args: [] }))
    const cwd = await createFixtureDir('lockfile/npm')

    await runCli(runnerSpy, {
      programmatic: true,
      cwd,
      args: ['--agent'],
    })

    expect(runnerSpy).not.toHaveBeenCalled()
  })

  it('respects -C when printing agent', async () => {
    stdoutWriteSpy.mockClear()
    const cwd = await createFixtureDir('lockfile/pnpm')

    await runCli(
      async (agent, _, ctx) => parseNi(agent, [], ctx),
      {
        programmatic: true,
        cwd: tmpdir(),
        args: ['-C', cwd, '--agent'],
      },
    )

    expect(stdoutWriteSpy).toHaveBeenCalledWith('pnpm\n')
  })
})
