import { describe, expect, it } from 'vitest'
import {
  compareVersions,
  fetchLatestTag,
  parseLatestTag,
  parseVersionLine,
  snapshotOf,
  versionStateOf,
} from '../src/update-check.ts'

/** Minimal fetch double returning one canned response. */
function respondWith(body: unknown, ok = true): typeof fetch {
  return (async () => ({
    ok,
    json: async () => body,
  })) as unknown as typeof fetch
}

describe('compareVersions', () => {
  it('orders dotted versions numerically, not lexically', () => {
    // The whole point: as strings "0.10.0" < "0.9.0", which would hide an update.
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0)
    expect(compareVersions('0.1.2', '0.1.10')).toBeLessThan(0)
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0)
  })

  it('treats equal versions as equal, including differing lengths', () => {
    expect(compareVersions('0.1.2', '0.1.2')).toBe(0)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
  })

  it('ignores a prerelease suffix', () => {
    // This decides "is the user behind", and a suffix on either side would need
    // prerelease ordering that changes nothing the reader cares about.
    expect(compareVersions('0.1.2-rc.1', '0.1.2')).toBe(0)
    expect(compareVersions('0.1.3-beta', '0.1.2')).toBeGreaterThan(0)
  })

  it('does not crash on malformed input', () => {
    expect(() => compareVersions('', '')).not.toThrow()
    expect(compareVersions('abc', '0.0.0')).toBe(0)
  })
})

describe('parseLatestTag', () => {
  it('reads the newest version out of the tag list', () => {
    expect(parseLatestTag([{ name: 'v0.1.13' }, { name: 'v0.1.12' }, { name: 'v0.1.11' }])).toBe('0.1.13')
  })

  it('takes the maximum rather than trusting the order', () => {
    // GitHub documents the order as newest-first but does not promise it, and a
    // mis-ordered page would otherwise report an old version as the newest.
    expect(parseLatestTag([{ name: 'v0.1.9' }, { name: 'v0.1.13' }, { name: 'v0.1.10' }])).toBe('0.1.13')
  })

  it('skips tags that are not a dotted version', () => {
    expect(parseLatestTag([{ name: 'docs-snapshot' }, { name: 'v0.1.13' }, { name: 'nightly' }])).toBe('0.1.13')
  })

  it('rejects a body that is not a tag list', () => {
    expect(parseLatestTag(null)).toBeUndefined()
    expect(parseLatestTag({})).toBeUndefined()
    expect(parseLatestTag([{ name: 'no-version-here' }, { nope: true }, null])).toBeUndefined()
  })
})

describe('fetchLatestTag', () => {
  it('reads the newest tag', async () => {
    await expect(fetchLatestTag(respondWith([{ name: 'v0.2.0' }, { name: 'v0.1.13' }]))).resolves.toBe('0.2.0')
  })

  it('sends the headers GitHub requires, since this call carries no credential', async () => {
    const calls: { url: string, init?: RequestInit }[] = []
    const recording = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return { ok: true, json: async () => [{ name: 'v0.2.0' }] }
    }) as unknown as typeof fetch

    await fetchLatestTag(recording)

    expect(calls[0]?.url).toContain('/tags')
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers['user-agent']).toBe('dsh-opendesign-go')
    expect(headers.accept).toBe('application/vnd.github+json')
  })

  it('asks this fork, not the upstream repository', async () => {
    // The whole point of the fork: a tag pushed here has to be the one the page
    // offers, and an upstream tag is not installable as this maintainer's build.
    const calls: string[] = []
    const recording = (async (url: string) => {
      calls.push(url)
      return { ok: true, json: async () => [] }
    }) as unknown as typeof fetch

    await fetchLatestTag(recording)

    expect(calls[0]).toBe('https://api.github.com/repos/maiji1990/dsh-opendesign-go/tags?per_page=30')
  })

  it('stays quiet on a non-2xx response', async () => {
    // A rate-limited or missing repository says nothing about whether the plugin
    // works, so it must not surface as an error.
    await expect(fetchLatestTag(respondWith([], false))).resolves.toBeUndefined()
  })

  it('stays quiet when the request throws', async () => {
    const failing = (async () => { throw new Error('offline') }) as unknown as typeof fetch
    await expect(fetchLatestTag(failing)).resolves.toBeUndefined()
  })
})


describe('parseVersionLine', () => {
  const CURRENT = '0.1.16'
  /** Read one raw snapshot at a fixed local version. */
  const line = (raw: unknown, current = CURRENT) =>
    parseVersionLine(typeof raw === 'string' ? raw : JSON.stringify(raw), current)

  it('reads the tag and reports nothing to do when it is not ahead', () => {
    expect(line({ current: CURRENT, github: '0.1.16', checkedAt: '2026-11-08T09:00:00.000Z' }))
      .toEqual({
        current: CURRENT,
        github: '0.1.16',
        checkedAt: '2026-11-08T09:00:00.000Z',
        aheadOf: [],
        stale: false,
        writtenBy: undefined,
      })
  })

  it('names the repository only when its tag is strictly newer', () => {
    expect(line({ current: CURRENT, github: '0.1.17' }).aheadOf).toEqual(['github'])
    // Equal is not ahead: an installed copy must never be told to update to itself.
    expect(line({ current: CURRENT, github: CURRENT }).aheadOf).toEqual([])
  })

  it('keeps a check that did not answer as unknown instead of "no update"', () => {
    const nothing = line({ current: CURRENT })
    expect(nothing.github).toBeUndefined()
    expect(nothing.aheadOf).toEqual([])
  })

  it('ignores the registry number an older build of this plugin recorded', () => {
    // 0.1.25 and earlier also stored an npm release in the same field. This fork
    // publishes tags only, so a leftover npm number must not become a second,
    // uninstallable source — the one thing the reader cannot act on.
    const legacy = line({ current: CURRENT, npm: '0.1.99', github: '0.1.16' })
    expect(legacy.aheadOf).toEqual([])
    expect(legacy.github).toBe('0.1.16')
  })

  it('refuses remote numbers written by another build', () => {
    // The field persists across upgrades; last build's remote versions answer
    // last build's question, so showing them would state a fact about the wrong
    // question.
    expect(line({ current: '0.1.15', github: '0.1.18' }))
      .toEqual({
        current: CURRENT,
        github: undefined,
        checkedAt: undefined,
        aheadOf: [],
        stale: true,
        writtenBy: '0.1.15',
      })
  })

  it('treats unreadable input as "nothing known" rather than throwing', () => {
    const empty = {
      current: CURRENT,
      github: undefined,
      checkedAt: undefined,
      aheadOf: [],
      stale: false,
      writtenBy: undefined,
    }
    for (const raw of [undefined, '', '{', 'null', '[]', '42', '"x"']) {
      expect(() => parseVersionLine(raw, CURRENT)).not.toThrow()
    }
    expect(parseVersionLine(undefined, CURRENT)).toEqual(empty)
    expect(parseVersionLine('', CURRENT)).toEqual(empty)
    expect(parseVersionLine('{', CURRENT)).toEqual(empty)
    expect(parseVersionLine(JSON.stringify({ github: '0.1.17' }), CURRENT)).toEqual(empty)
  })
})

describe('versionStateOf', () => {
  const BASE = {
    current: '0.1.16',
    github: undefined,
    checkedAt: undefined,
    aheadOf: [],
    stale: false,
    writtenBy: undefined,
  } as const

  it('reports outdated as soon as the repository is ahead', () => {
    expect(versionStateOf({ ...BASE, aheadOf: ['github'] })).toBe('outdated')
    // Even a tag that answered below this build keeps the state honest.
    expect(versionStateOf({ ...BASE, github: '0.1.14', aheadOf: [] })).toBe('current')
  })

  it('reports current only when the tag answered and is not ahead', () => {
    expect(versionStateOf({ ...BASE, github: '0.1.16' })).toBe('current')
    expect(versionStateOf({ ...BASE, github: '0.1.15' })).toBe('current')
  })

  it('reports unknown when the check did not answer', () => {
    expect(versionStateOf(BASE)).toBe('unknown')
  })
})


describe('snapshotOf', () => {
  const AT = new Date('2026-11-08T09:00:00.000Z')
  /** Parse the JSON back so the assertion reads as a shape, not a string. */
  const shape = (json: string): unknown => JSON.parse(json)

  it('records the tag when it answered', () => {
    expect(shape(snapshotOf('0.1.18', AT, '0.1.16')))
      .toEqual({ current: '0.1.16', github: '0.1.18', checkedAt: '2026-11-08T09:00:00.000Z' })
  })

  it('omits a check that did not answer instead of writing null', () => {
    // Absent and null would both serialize, but only absent means "not checked".
    expect(shape(snapshotOf(undefined, AT, '0.1.16')))
      .toEqual({ current: '0.1.16', checkedAt: '2026-11-08T09:00:00.000Z' })
  })

  it('keeps a tag behind this build', () => {
    // The repository can trail the installed build; the number is still worth
    // showing so a missing button has a visible explanation.
    expect(shape(snapshotOf('0.1.14', AT, '0.1.16')))
      .toEqual({ current: '0.1.16', github: '0.1.14', checkedAt: '2026-11-08T09:00:00.000Z' })
  })
})
