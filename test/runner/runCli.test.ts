import type { Runner } from '../../src'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src'

// Mock detect to see what options are passed to it
const mocks = vi.hoisted(() => ({
  detectSpy: vi.fn(() => Promise.resolve('npm')),
  baseRunFnSpy: vi.fn<Runner>(() => Promise.resolve(undefined)),
}))
vi.mock('../../src/detect', () => ({
  detect: mocks.detectSpy,
}))

describe('runCli', () => {
  afterEach(() => {
    vi.clearAllMocks()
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

  describe('package manager override (--pm)', () => {
    it('uses --pm to override the detected agent', async () => {
      await runCli(mocks.baseRunFnSpy, { args: ['--pm', 'pnpm', 'foo'] })
      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith('pnpm', ['foo'], { programmatic: false, hasLock: true, cwd: expect.any(String) })
      // the override takes precedence, so detection is short-circuited
      expect(mocks.detectSpy).not.toHaveBeenCalled()
    })

    it('supports the --package-manager long form', async () => {
      await runCli(mocks.baseRunFnSpy, { args: ['--package-manager', 'bun', 'foo'] })
      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith('bun', ['foo'], { programmatic: false, hasLock: true, cwd: expect.any(String) })
    })

    it('works when the override flag is not the first argument', async () => {
      await runCli(mocks.baseRunFnSpy, { args: ['foo', '--pm', 'yarn'] })
      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith('yarn', ['foo'], { programmatic: false, hasLock: true, cwd: expect.any(String) })
    })

    it('removes the override flag and its value before passing args to the runner', async () => {
      await runCli(mocks.baseRunFnSpy, { args: ['--pm', 'npm', 'vite', '-D'] })
      expect(mocks.baseRunFnSpy).toHaveBeenCalledWith('npm', ['vite', '-D'], expect.anything())
    })

    it('throws a clear error for an unsupported agent', async () => {
      await expect(
        runCli(mocks.baseRunFnSpy, { args: ['--pm', 'cargo', 'foo'], programmatic: true }),
      ).rejects.toThrow(/Unsupported package manager "cargo"/)
      expect(mocks.baseRunFnSpy).not.toHaveBeenCalled()
    })

    it('throws when the override flag has no agent value', async () => {
      await expect(
        runCli(mocks.baseRunFnSpy, { args: ['--pm'], programmatic: true }),
      ).rejects.toThrow(/Missing package manager/)
      expect(mocks.baseRunFnSpy).not.toHaveBeenCalled()
    })
  })
})
