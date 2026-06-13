import type { MockInstance } from 'vitest'
import type { Runner } from '../../src'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src'

const mocks = vi.hoisted(() => ({
  detectSpy: vi.fn(() => Promise.resolve('npm' as any)),
  baseRunFnSpy: vi.fn<Runner>(() => Promise.resolve(undefined)),
  getUseSfwSpy: vi.fn(() => Promise.resolve(false)),
  getDefaultAgentSpy: vi.fn(() => Promise.resolve('npm' as any)),
  getGlobalAgentSpy: vi.fn(() => Promise.resolve('npm' as any)),
}))

vi.mock('../../src/detect', () => ({
  detect: mocks.detectSpy,
}))

// Mock config to avoid side-effects from getConfig() (which itself calls detect)
// and to keep sfw/volta wrappers deterministic in tests.
vi.mock('../../src/config', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/config')>()
  return {
    ...original,
    getUseSfw: mocks.getUseSfwSpy,
    getDefaultAgent: mocks.getDefaultAgentSpy,
    getGlobalAgent: mocks.getGlobalAgentSpy,
  }
})

/**
 * Creates a Runner mock that returns a resolved command, so code paths
 * past getCliCommand (e.g. debug/dry-run) can be exercised.
 */
function makeCommandRunner(command = 'npm', argsPrefix: string[] = ['i']): Runner {
  return (agent, args, ctx) => ({
    command,
    args: [...argsPrefix, ...args],
    cwd: ctx?.cwd,
  })
}

describe('runCli', () => {
  let stdoutWriteSpy: MockInstance

  beforeEach(() => {
    stdoutWriteSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    stdoutWriteSpy.mockRestore()
  })

  // ── basic behavior ──────────────────────────────────────────

  it('run without errors', async () => {
    const result = await runCli(mocks.baseRunFnSpy, {})
    expect(result).toBe(undefined)
  })

  it('handle errors in programmatic mode', async () => {
    await expect(
      runCli(() => {
        throw new Error('test error')
      }, { programmatic: true }),
    ).rejects.toThrow('test error')
  })

  it('calls detect with the correct options', async () => {
    await runCli(mocks.baseRunFnSpy)
    expect(mocks.detectSpy).toHaveBeenCalledWith(({ autoInstall: false, programmatic: false, cwd: expect.any(String) }))
  })

  it('detects environment options', async () => {
    vi.stubEnv('NI_AUTO_INSTALL', 'true')
    await runCli(mocks.baseRunFnSpy)
    expect(mocks.detectSpy).toHaveBeenCalledWith({ autoInstall: true, programmatic: false, cwd: expect.any(String) })
  })

  it('accepts options as input', async () => {
    await runCli(mocks.baseRunFnSpy, { autoInstall: true, programmatic: true })
    expect(mocks.detectSpy).toHaveBeenCalledWith({ autoInstall: true, programmatic: true, cwd: expect.any(String) })
  })

  it('merges inputs and environment prioritizing inputs', async () => {
    vi.stubEnv('NI_AUTO_INSTALL', 'true')
    await runCli(mocks.baseRunFnSpy, { autoInstall: false, programmatic: true })
    expect(mocks.detectSpy).toHaveBeenCalledWith({ autoInstall: false, programmatic: true, cwd: expect.any(String) })
  })

  it('parses --programmatic flag from args', async () => {
    await runCli(mocks.baseRunFnSpy, { args: ['--programmatic'] })
    expect(mocks.detectSpy).toHaveBeenCalledWith(expect.objectContaining({ autoInstall: false, programmatic: true, cwd: expect.any(String) }))
  })

  it('removes --programmatic from args before passing to runner', async () => {
    await runCli(mocks.baseRunFnSpy, { args: ['--programmatic', 'foo'] })
    expect(mocks.baseRunFnSpy).toHaveBeenCalledWith('npm', ['foo'], { programmatic: true, hasLock: true, cwd: expect.any(String) })
  })

  describe('onBeforeCommand', () => {
    it('skips running the command when exit() is called', async () => {
      await runCli(mocks.baseRunFnSpy, { onBeforeCommand: (_args, ctx) => ctx.exit() })
      expect(mocks.baseRunFnSpy).not.toHaveBeenCalled()
      // https://github.com/antfu-collective/ni/issues/308
      expect(mocks.detectSpy).not.toHaveBeenCalled()
    })

    it('continues to run the command when exit() is not called', async () => {
      await runCli(mocks.baseRunFnSpy, { onBeforeCommand: () => Promise.resolve() })
      expect(mocks.baseRunFnSpy).toHaveBeenCalledOnce()
    })
  })

  // ── -C <dir> (cwd switching) ───────────────────────────────

  describe('-C (cwd switching)', () => {
    it('passes the resolved -C directory as cwd to detect', async () => {
      const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))

      await runCli(mocks.baseRunFnSpy, {
        args: ['-C', tempDir, 'foo'],
        programmatic: true,
      })

      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: tempDir }),
      )
    })

    it('passes the resolved -C directory as cwd to the runner context', async () => {
      const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))

      await runCli(mocks.baseRunFnSpy, {
        args: ['-C', tempDir, 'foo'],
        programmatic: true,
      })

      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith(
        'npm',
        ['foo'],
        expect.objectContaining({ cwd: tempDir }),
      )
    })

    it('strips -C and the directory from args before passing to runner', async () => {
      const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))

      await runCli(mocks.baseRunFnSpy, {
        args: ['-C', tempDir, 'install', 'lodash'],
        programmatic: true,
      })

      const runnerArgs = mocks.baseRunFnSpy.mock.calls[0][1]
      expect(runnerArgs).toEqual(['install', 'lodash'])
      expect(runnerArgs).not.toContain('-C')
      expect(runnerArgs).not.toContain(tempDir)
    })

    it('resolves relative -C paths against options.cwd', async () => {
      const baseDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))
      const subDir = 'sub'
      await fs.mkdir(path.join(baseDir, subDir))

      await runCli(mocks.baseRunFnSpy, {
        args: ['-C', subDir, 'foo'],
        programmatic: true,
        cwd: baseDir,
      })

      const expectedCwd = path.resolve(baseDir, subDir)
      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: expectedCwd }),
      )
      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith(
        'npm',
        ['foo'],
        expect.objectContaining({ cwd: expectedCwd }),
      )
    })

    it('does not forward -C to the underlying package manager command', async () => {
      const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))
      const runner = makeCommandRunner('npm', ['i'])

      // Use a spy on console.log to capture dry-run output
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await runCli(runner, {
        args: ['-C', tempDir, 'lodash', '?'],
        programmatic: true,
        detectVolta: false,
      })

      // The dry-run output must not contain -C or the directory
      expect(logSpy).toHaveBeenCalledWith('npm i lodash')
      expect(logSpy.mock.calls[0][0]).not.toContain('-C')
      expect(logSpy.mock.calls[0][0]).not.toContain(tempDir)

      logSpy.mockRestore()
    })
  })

  // ── ? (dry-run / debug mode) ────────────────────────────────

  describe('? (dry-run / debug mode)', () => {
    it('prints the resolved command via console.log', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await runCli(makeCommandRunner(), {
        args: ['lodash', '?'],
        programmatic: true,
        detectVolta: false,
      })

      expect(logSpy).toHaveBeenCalledOnce()
      expect(logSpy).toHaveBeenCalledWith('npm i lodash')

      logSpy.mockRestore()
    })

    it('strips ? from args before passing to the runner', async () => {
      const runner = vi.fn<Runner>((agent, args, ctx) => ({
        command: agent,
        args,
        cwd: ctx?.cwd,
      }))

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await runCli(runner, {
        args: ['foo', '?', 'bar'],
        programmatic: true,
        detectVolta: false,
      })

      const runnerArgs = runner.mock.calls[0][1]
      expect(runnerArgs).not.toContain('?')
      expect(runnerArgs).toEqual(['foo', 'bar'])

      logSpy.mockRestore()
    })

    it('does not call tinyexec (no real command execution)', async () => {
      // We can verify this indirectly: if tinyexec were called, it would
      // either succeed (no throw) or fail (throw). Since we don't mock
      // tinyexec here and the runner returns a command, the only way
      // this test passes without error is if the debug block returns early.
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await expect(
        runCli(makeCommandRunner(), {
          args: ['lodash', '?'],
          programmatic: true,
          detectVolta: false,
        }),
      ).resolves.toBeUndefined()

      expect(logSpy).toHaveBeenCalledOnce()
      logSpy.mockRestore()
    })

    it('works combined with -C: changes cwd and prints correct command', async () => {
      const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await runCli(makeCommandRunner(), {
        args: ['-C', tempDir, 'lodash', '?'],
        programmatic: true,
        detectVolta: false,
      })

      expect(logSpy).toHaveBeenCalledWith('npm i lodash')
      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: tempDir }),
      )

      logSpy.mockRestore()
    })
  })

  // ── --agent ─────────────────────────────────────────────────

  describe('--agent', () => {
    it('prints the detected agent to stdout', async () => {
      await runCli(mocks.baseRunFnSpy, {
        args: ['--agent'],
        programmatic: true,
      })

      expect(stdoutWriteSpy).toHaveBeenCalledWith('npm\n')
    })

    it('does not call the runner function', async () => {
      await runCli(mocks.baseRunFnSpy, {
        args: ['--agent'],
        programmatic: true,
      })

      expect(mocks.baseRunFnSpy).not.toHaveBeenCalled()
    })

    it('prints "unknown" when no agent is detected and default is prompt', async () => {
      mocks.detectSpy.mockResolvedValueOnce(null)
      mocks.getDefaultAgentSpy.mockResolvedValueOnce('prompt')

      await runCli(mocks.baseRunFnSpy, {
        args: ['--agent'],
        programmatic: false,
      })

      expect(stdoutWriteSpy).toHaveBeenCalledWith('unknown\n')
      expect(mocks.baseRunFnSpy).not.toHaveBeenCalled()
    })

    it('passes -C cwd to detect when combined', async () => {
      const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))

      await runCli(mocks.baseRunFnSpy, {
        args: ['-C', tempDir, '--agent'],
        programmatic: true,
      })

      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: tempDir }),
      )
      expect(stdoutWriteSpy).toHaveBeenCalledWith('npm\n')
      expect(mocks.baseRunFnSpy).not.toHaveBeenCalled()
    })

    it('does not forward --agent to the runner args', async () => {
      await runCli(mocks.baseRunFnSpy, {
        args: ['--agent'],
        programmatic: true,
      })

      // Runner should not be called at all for --agent
      expect(mocks.baseRunFnSpy).not.toHaveBeenCalled()
    })
  })

  // ── --programmatic + env var priority ──────────────────────

  describe('--programmatic and env priority', () => {
    it('explicit autoInstall: false overrides NI_AUTO_INSTALL=true', async () => {
      vi.stubEnv('NI_AUTO_INSTALL', 'true')

      await runCli(mocks.baseRunFnSpy, { autoInstall: false })

      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ autoInstall: false }),
      )
    })

    it('explicit programmatic: true is passed to detect even without --programmatic in args', async () => {
      await runCli(mocks.baseRunFnSpy, { programmatic: true })

      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ programmatic: true }),
      )
    })

    it('--programmatic in args enables programmatic mode for detect and runner', async () => {
      await runCli(mocks.baseRunFnSpy, {
        args: ['--programmatic', 'foo'],
      })

      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ programmatic: true }),
      )
      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith(
        'npm',
        ['foo'],
        expect.objectContaining({ programmatic: true }),
      )
    })

    it('--programmatic combined with -C: both are stripped and applied correctly', async () => {
      const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'ni-test-'))

      await runCli(mocks.baseRunFnSpy, {
        args: ['-C', tempDir, '--programmatic', 'foo'],
      })

      // detect should see the resolved cwd and programmatic: true
      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ programmatic: true, cwd: tempDir }),
      )
      // runner should see stripped args, programmatic ctx, and resolved cwd
      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith(
        'npm',
        ['foo'],
        expect.objectContaining({ programmatic: true, cwd: tempDir }),
      )
    })

    it('programmatic mode suppresses process.exit on error', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)

      await expect(
        runCli(() => {
          throw new Error('boom')
        }, { programmatic: true }),
      ).rejects.toThrow('boom')

      expect(exitSpy).not.toHaveBeenCalled()
      exitSpy.mockRestore()
    })

    it('non-programmatic mode calls process.exit on error', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      // UnsupportedCommand triggers the red error message + exit
      const { UnsupportedCommand } = await import('../../src/parse')
      await runCli(() => {
        throw new UnsupportedCommand('bad command')
      }, { programmatic: false }).catch(() => {})

      expect(exitSpy).toHaveBeenCalledWith(1)

      exitSpy.mockRestore()
      logSpy.mockRestore()
    })
  })
})
