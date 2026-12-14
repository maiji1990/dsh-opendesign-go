/**
 * The update card's decision logic, tested without a Host.
 *
 * Every branch here turns a `PluginChangeResult` into something the user reads,
 * and several of them are the difference between "nothing changed" and "your
 * plugin is gone" — which is exactly why they are worth pinning down in text.
 *
 * The wire-contract block at the end covers a different class of failure: calls
 * the Host gateway rejects because the argument count does not match the
 * parameters the endpoint declares. Those compile fine and fail on click, which
 * is how a short call shipped broken once already.
 */
import { describe, expect, it } from 'vitest'
import { changeOutcome, updateCommands } from '../src/client/update-controller.ts'
import type { Context as ClientContext } from '@deepseek-ai/cordis'

describe('changeOutcome', () => {
  it('reports a landed install', () => {
    expect(changeOutcome({ application: 'applied' }, '0.1.14'))
      .toEqual({ ok: true, message: '已更新到 0.1.14' })
  })

  it('asks for a restart rather than calling a pending activation done', () => {
    // `restart-required` means the files landed but the running Host still holds
    // the old module, so claiming "已更新" would be read as "already working".
    expect(changeOutcome({ application: 'restart-required' }, '0.1.14'))
      .toEqual({ ok: true, message: '已装好 0.1.14，重启 DSH 后生效' })
  })

  it('passes the Host diagnostic through untouched', () => {
    expect(changeOutcome({
      application: 'failed',
      error: { code: 'operation-error', diagnostic: 'pnpm exited 1' },
    }, '0.1.14')).toEqual({ ok: false, message: 'pnpm exited 1' })
  })

  it('names the supply-chain gate, which is the likeliest refusal on release day', () => {
    // pnpm 11 rejects a version published inside its minimum-release-age window
    // and rolls the whole operation back. Its raw output is the only place that
    // fact appears, so it is translated rather than dropped.
    expect(changeOutcome({
      application: 'failed',
      packageResult: { kind: 'network', output: 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION  dsh-opendesign-go@0.1.14' },
    })).toEqual({ ok: false, message: '这个版本刚发布，尚未通过 pnpm 的最短发布时长检查；等几小时后再试' })
  })

  it('explains a version the running DSH rejects', () => {
    expect(changeOutcome({ application: 'failed', error: { code: 'incompatible-version' } }))
      .toEqual({ ok: false, message: '该版本要求的 DSH 版本高于当前运行版本' })
  })

  it('falls back to the error code when there is no diagnostic', () => {
    expect(changeOutcome({ application: 'failed', error: { code: 'not-removable' } }))
      .toEqual({ ok: false, message: '宿主认为这个包不能移除' })
  })

  it('reads a cancellation as a refusal, not as success', () => {
    expect(changeOutcome({ application: 'cancelled' }).ok).toBe(false)
  })
})

/**
 * Parameters each endpoint declares, counted exactly as the Host gateway counts.
 *
 * The gateway computes `descriptor.parameters.length` — which includes slots
 * TypeScript marks optional — and rejects a call whose argument count differs.
 * A fake that enforces the same rule is the only way to catch this class of bug
 * locally, because the compiler accepts the short call.
 */
const DECLARED: Readonly<Record<string, number>> = {
  removeBundle: 1,
  installBundle: 2,
}

/** A remote envelope holding one value. */
function ok<T>(value: T): { ok: true, value: T } {
  return { ok: true, value }
}

/**
 * Build a `remote.pluginManager` that rejects a wrong argument count.
 *
 * Overrides replace only the *answer*, never the recording wrapper: assigning a
 * bare method over the fake would also remove its argument-count check, and the
 * call log would then silently stay empty while the test still seemed to pass.
 * @param overrides - per-method answers, replacing the defaults.
 * @returns the fake manager, the call log, and a setter for one answer.
 */
function fakeManager(overrides: Partial<Record<string, (...args: unknown[]) => unknown>> = {}): {
  manager: Record<string, (...args: unknown[]) => Promise<unknown>>
  calls: { method: string, args: unknown[] }[]
  answer: (method: string, fn: (...args: unknown[]) => unknown) => void
} {
  const calls: { method: string, args: unknown[] }[] = []
  const answers: Record<string, (...args: unknown[]) => unknown> = {
    removeBundle: () => ok({ application: 'applied', version: '0.1.20' }),
    installBundle: () => ok({ application: 'applied', version: '0.1.21' }),
    ...overrides,
  }
  const manager: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const [method, declared] of Object.entries(DECLARED)) {
    manager[method] = async (...args: unknown[]) => {
      calls.push({ method, args })
      // The Host's exact check and wording: a wrong count fails before any value
      // is decoded, which is what made this look like a provider error.
      if (args.length !== declared) {
        throw new Error(
          `client api: pluginManager/${method} expected ${declared} business argument(s) `
          + `plus an optional AbortSignal, got ${args.length}`,
        )
      }
      return answers[method]!(...args)
    }
  }
  return {
    manager,
    calls,
    answer: (method: string, fn: (...args: unknown[]) => unknown) => {
      answers[method] = fn
    },
  }
}

/**
 * Build a context whose `inject` hands out the fake remote synchronously.
 *
 * `inject` returns a thenable the caller reads through `ready`, so the stand-in
 * has to settle like the real one: returning a bare object makes `await ready`
 * hang until the test times out.
 * @param manager - the fake plugin manager.
 * @returns the context.
 */
function fakeContext(manager: unknown): ClientContext {
  const ctx = {
    inject: (_names: string[], callback: (scope: unknown) => void) => {
      callback({ remote: { pluginManager: manager } })
      return Promise.resolve()
    },
    logger: { warn: () => undefined },
  }
  return ctx as unknown as ClientContext
}

describe('update channel wire contract', () => {
  it('calls removeBundle and installBundle with their declared counts', async () => {
    const { manager, calls } = fakeManager()
    const commands = updateCommands(fakeContext(manager))
    await commands.ready

    const outcome = await commands.installFromGithub('0.1.21')

    expect(calls.map((entry) => [entry.method, entry.args.length])).toEqual([
      ['removeBundle', 1],
      ['installBundle', 2],
    ])
    expect(outcome.ok).toBe(true)
  })

  it('installs the tag from this fork, not the upstream repository', async () => {
    // The tag has to name the repository the tags were read from: pointing the
    // check at one fork and the install at another offers a version the user
    // cannot actually get.
    const { manager, calls } = fakeManager()
    const commands = updateCommands(fakeContext(manager))
    await commands.ready

    await commands.installFromGithub('0.1.21')

    const install = calls.find((entry) => entry.method === 'installBundle')
    expect(install?.args[0]).toBe('github:maiji1990/dsh-opendesign-go#v0.1.21')
  })

  it('reports a wrong-argument-count failure instead of claiming success', async () => {
    // A gateway declaring a different count is the one case this page cannot
    // satisfy; the Host's sentence must reach the user, because their next step
    // differs completely from "the install failed".
    const { manager, answer } = fakeManager()
    answer('removeBundle', () => {
      throw new Error('client api: pluginManager/removeBundle expected 3 business argument(s), got 1')
    })
    const commands = updateCommands(fakeContext(manager))
    await commands.ready

    const outcome = await commands.installFromGithub('0.1.21')

    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('expected 3 business argument(s)')
  })

  it('does not install over a removal that was refused', async () => {
    const { manager, calls, answer } = fakeManager()
    answer('removeBundle', () => ok({ application: 'failed', error: { diagnostic: 'bundle-in-use' } }))
    const commands = updateCommands(fakeContext(manager))
    await commands.ready

    const outcome = await commands.installFromGithub('0.1.21')

    expect(outcome).toEqual({ ok: false, message: '卸载当前版本失败，未做改动：bundle-in-use' })
    expect(calls.map((entry) => entry.method)).toEqual(['removeBundle'])
  })

  it('puts the old version back when the install fails after removal', async () => {
    // The removal already happened, so a silent failure would leave the user
    // with no plugin at all.
    const { manager, calls, answer } = fakeManager()
    // Only the tag install fails; the restore that follows it is a different
    // spec (`name@version`) and has to be allowed to succeed.
    answer('installBundle', (spec) => (String(spec).startsWith('github:')
      ? ok({ application: 'failed', error: { diagnostic: 'pnpm exited 1' } })
      : ok({ application: 'applied', version: '0.1.20' })))
    const commands = updateCommands(fakeContext(manager))
    await commands.ready

    const outcome = await commands.installFromGithub('0.1.21')

    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('已恢复 0.1.20')
    expect(calls.map((entry) => entry.method)).toEqual(['removeBundle', 'installBundle', 'installBundle'])
    expect(calls[2]?.args[0]).toBe('dsh-opendesign-go@0.1.20')
  })
})
