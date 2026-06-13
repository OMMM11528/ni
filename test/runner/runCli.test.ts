import type { Runner } from '../../src'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src'

// Mock detect so we can assert the options runCli forwards to it, and mock
// tinyexec's `x` so resolved commands are never actually spawned. Together these
// keep the runner tests off real npm/pnpm/yarn/bun/deno binaries.
const mocks = vi.hoisted(() => ({
  detectSpy: vi.fn(() => Promise.resolve('npm')),
  baseRunFnSpy: vi.fn<Runner>(() => Promise.resolve(undefined)),
  xSpy: vi.fn((..._args: any[]) => Promise.resolve({ exitCode: 0 })),
}))
vi.mock('../../src/detect', () => ({
  detect: mocks.detectSpy,
}))
vi.mock('tinyexec', async (importOriginal) => {
  const mod = await importOriginal() as any
  return { ...mod, x: mocks.xSpy }
})

// A runner that echoes the (already-parsed) agent + args back as the resolved
// command, so a test can observe exactly what reaches the executed command.
const echoRunFnSpy = vi.fn<Runner>((agent, args) => ({ command: agent, args }))

// Synthetic, platform-absolute base dir: keeps `cwd` assertions deterministic
// and avoids depending on (or writing to) the real working directory.
const BASE_CWD = resolve('/ni-runner-test')

// `detectVolta: false` skips the which.sync('volta') probe so execution-path
// tests don't behave differently depending on whether volta is installed.
const execOpts = { cwd: BASE_CWD, detectVolta: false }

describe('runCli', () => {
  afterEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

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

  describe('detect option resolution', () => {
    it('defaults autoInstall and programmatic to false', async () => {
      await runCli(mocks.baseRunFnSpy)
      expect(mocks.detectSpy).toHaveBeenCalledWith({ autoInstall: false, programmatic: false, cwd: expect.any(String) })
    })

    it('reads autoInstall from the NI_AUTO_INSTALL env var', async () => {
      vi.stubEnv('NI_AUTO_INSTALL', 'true')
      await runCli(mocks.baseRunFnSpy)
      expect(mocks.detectSpy).toHaveBeenCalledWith({ autoInstall: true, programmatic: false, cwd: expect.any(String) })
    })

    it('uses explicit autoInstall, programmatic and cwd options', async () => {
      await runCli(mocks.baseRunFnSpy, { autoInstall: true, programmatic: true, cwd: BASE_CWD })
      expect(mocks.detectSpy).toHaveBeenCalledWith({ autoInstall: true, programmatic: true, cwd: BASE_CWD })
    })

    it('prefers explicit options over the environment', async () => {
      vi.stubEnv('NI_AUTO_INSTALL', 'true')
      await runCli(mocks.baseRunFnSpy, { autoInstall: false, programmatic: true, cwd: BASE_CWD })
      expect(mocks.detectSpy).toHaveBeenCalledWith({ autoInstall: false, programmatic: true, cwd: BASE_CWD })
    })
  })

  describe('--programmatic flag', () => {
    it('forwards programmatic to both detect and the runner', async () => {
      await runCli(echoRunFnSpy, { args: ['--programmatic', 'install'], ...execOpts })
      expect(mocks.detectSpy).toHaveBeenCalledWith(expect.objectContaining({ programmatic: true }))
      expect(echoRunFnSpy).toHaveBeenCalledWith('npm', ['install'], expect.objectContaining({ programmatic: true }))
    })

    it('strips --programmatic from the runner args and the executed command', async () => {
      await runCli(echoRunFnSpy, { args: ['--programmatic', 'install'], ...execOpts })
      // not handed to the runner...
      expect(echoRunFnSpy).toHaveBeenCalledWith('npm', ['install'], expect.anything())
      // ...nor to the executed package manager command
      expect(mocks.xSpy).toHaveBeenCalledTimes(1)
      expect(mocks.xSpy.mock.calls[0][1]).toEqual(['install'])
    })
  })

  describe('-C <dir> working directory', () => {
    it('resolves the directory and passes it to detect', async () => {
      await runCli(echoRunFnSpy, { args: ['-C', 'packages/app', 'install'], ...execOpts })
      expect(mocks.detectSpy).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: resolve(BASE_CWD, 'packages/app') }),
      )
    })

    it('resolves the directory and passes it to the runner context', async () => {
      await runCli(echoRunFnSpy, { args: ['-C', 'packages/app', 'install'], ...execOpts })
      expect(echoRunFnSpy).toHaveBeenCalledWith(
        'npm',
        ['install'],
        expect.objectContaining({ cwd: resolve(BASE_CWD, 'packages/app') }),
      )
    })

    it('does not forward -C or the directory to the package manager command', async () => {
      await runCli(echoRunFnSpy, { args: ['-C', 'packages/app', 'install', 'foo'], ...execOpts })
      expect(mocks.xSpy).toHaveBeenCalledTimes(1)
      const [command, commandArgs, options] = mocks.xSpy.mock.calls[0]
      expect(command).toBe('npm')
      expect(commandArgs).toEqual(['install', 'foo'])
      expect(commandArgs).not.toContain('-C')
      expect(commandArgs).not.toContain('packages/app')
      // the resolved command is executed in the resolved directory
      expect(options.nodeOptions.cwd).toBe(resolve(BASE_CWD, 'packages/app'))
    })
  })

  describe('? dry run', () => {
    it('prints the resolved command and does not execute it', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      await runCli(echoRunFnSpy, { args: ['install', '?'], ...execOpts })
      expect(log).toHaveBeenCalledWith('npm install')
      expect(mocks.xSpy).not.toHaveBeenCalled()
    })
  })

  describe('--agent', () => {
    it('writes the detected agent and does not execute a command', async () => {
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      await runCli(echoRunFnSpy, { args: ['--agent'], ...execOpts })
      expect(mocks.detectSpy).toHaveBeenCalledWith(expect.objectContaining({ cwd: BASE_CWD }))
      expect(write).toHaveBeenCalledWith('npm\n')
      expect(echoRunFnSpy).not.toHaveBeenCalled()
      expect(mocks.xSpy).not.toHaveBeenCalled()
    })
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
})
