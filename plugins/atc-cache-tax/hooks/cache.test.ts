import { expect, test } from 'claude-code/testing'

import { contextOf, costOf, formatDuration, formatTokens, formatUsd, isPingDue, parseWindow, rewriteCost, stateOf, stopReason, ttlOf, writeCost, writtenTtlOf } from './cache'

const MINUTE = 60_000
const usage = (reads: number, writes: number) => ({ input_tokens: 10, output_tokens: 100, cache_read_input_tokens: reads, cache_creation_input_tokens: writes })

test('keep-warm times parse, up to 12 hours', async () => {
  expect(parseWindow('90m')).toBe(90 * MINUTE)
  expect(parseWindow('2h')).toBe(120 * MINUTE)
  expect(parseWindow('2h30m')).toBe(150 * MINUTE)
  expect(parseWindow('always')).toBeNull()
  expect(parseWindow('12h')).toBe(720 * MINUTE)
  for (const bad of ['13h', '0m', 'soon', '', '5']) expect(parseWindow(bad)).toBeUndefined()
})

test("the lifetime follows Claude Code's order", async () => {
  expect(ttlOf({ force5m: '1', envTtl: '1h', enable1h: '1', isSubscription: true }).ttl).toBe('5m')
  expect(ttlOf({ envTtl: '1h', settingTtl: '5m' })).toEqual({ ttl: '1h', why: 'CLAUDE_CODE_PROMPT_CACHE_TTL' })
  expect(ttlOf({ settingTtl: '5m', isSubscription: true }).ttl).toBe('5m')
  expect(ttlOf({ enable1h: 'true' }).ttl).toBe('1h')
  expect(ttlOf({ enable1h: '0', isSubscription: false }).ttl).toBe('5m')
  expect(ttlOf({ isSubscription: true }).ttl).toBe('1h')
  expect(ttlOf({ configured: '1h', force5m: '1' }).ttl).toBe('1h')
  expect(ttlOf({ configured: 'auto', isSeenOverFiveMinutes: true, force5m: '1' }).ttl).toBe('1h')
  expect(ttlOf({}).why).toMatch(/^not known until the first answer/)
})

test('the lifetime the last cache write was made for comes right after the mod’s own setting', async () => {
  expect(ttlOf({ observed: '5m', isSeenOverFiveMinutes: true, isSubscription: true })).toEqual({ ttl: '5m', why: 'seen in the last request’s cache writes' })
  expect(ttlOf({ configured: 'auto', observed: '1h', settingTtl: '5m' }).ttl).toBe('1h')
  expect(ttlOf({ configured: '1h', observed: '5m' }).ttl).toBe('1h')
})

test('a request’s cache writes name their lifetime when the response splits them', async () => {
  const split = (m5: number, h1: number) => ({ ...usage(0, m5 + h1), ephemeral_5m_input_tokens: m5, ephemeral_1h_input_tokens: h1 })
  expect(writtenTtlOf(split(0, 120_000))).toBe('1h')
  expect(writtenTtlOf(split(500, 120_000))).toBe('1h')
  expect(writtenTtlOf(split(120_000, 0))).toBe('5m')
  expect(writtenTtlOf(split(0, 0))).toBeUndefined()
  expect(writtenTtlOf(usage(0, 120_000))).toBeUndefined()
})

test('cache writes are priced by the lifetime the response names, else by the one assumed', async () => {
  const split = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 400_000, ephemeral_1h_input_tokens: 600_000 }
  // 600k at 2x and 400k at 1.25x of $4, whatever was assumed.
  expect(costOf('claude-opus-5-5', split, '5m').toFixed(4)).toBe('6.8000')
  expect(writeCost('claude-opus-5-5', split, '1h').toFixed(4)).toBe('6.8000')
  expect(costOf('claude-opus-5-5', usage(0, 1_000_000), '5m').toFixed(4)).toBe('5.0020')
  expect(writeCost('claude-opus-5-5', usage(0, 1_000_000), '1h')).toBe(8)
})

test('the cache is warm until its lifetime has passed, and a ping is due within the margin', async () => {
  expect(stateOf(100 * MINUTE, undefined, '1h')).toBe('unknown')
  expect(stateOf(100 * MINUTE, 41 * MINUTE, '1h')).toBe('warm')
  expect(stateOf(100 * MINUTE, 40 * MINUTE, '1h')).toBe('cold')
  expect(isPingDue(49 * MINUTE, 0, '1h')).toBe(false)
  expect(isPingDue(50 * MINUTE, 0, '1h')).toBe(true)
  expect(isPingDue(4 * MINUTE, 0, '5m')).toBe(true)
})

test('a ping that read nothing, or wrote much, stops keep-warm', async () => {
  expect(stopReason(usage(120_000, 40))).toBeUndefined()
  expect(stopReason(usage(0, 120_000))).toBe('the cache had already expired')
  expect(stopReason(usage(100_000, 20_000))).toBe('a ping had to write 20k tokens to the cache, so pings cost more than they save')
})

test('costs follow the model and the lifetime', async () => {
  expect(rewriteCost('claude-opus-5-5', 1_000_000, '1h')).toBe(8)
  expect(rewriteCost('claude-opus-5-5', 1_000_000, '5m')).toBe(5)
  expect(rewriteCost('claude-sonnet-4-5', 1_000_000, '5m')).toBe(3.75)
  expect(rewriteCost('some-other-model', 1_000_000, '1h')).toBe(0)
  expect(rewriteCost('', 1_000_000, '1h')).toBe(0)
  expect(contextOf(usage(1000, 200))).toBe(1310)
})

test('each Fable, Mythos and Sonnet version has its own price', async () => {
  const read = (model: string) => costOf(model, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 }, '1h')
  expect(rewriteCost('claude-fable-5-2', 1_000_000, '1h')).toBe(16)
  expect(rewriteCost('claude-mythos-5-2', 1_000_000, '5m')).toBe(10)
  expect(read('claude-fable-5-2').toFixed(4)).toBe('0.2000')
  expect(rewriteCost('claude-fable-5-1', 1_000_000, '1h')).toBe(20)
  expect(read('claude-fable-5-1').toFixed(4)).toBe('0.2500')
  expect(read('claude-fable-5').toFixed(4)).toBe('1.0000')
  expect(rewriteCost('claude-fable-9-9', 1_000_000, '1h')).toBe(16)
  expect(rewriteCost('claude-sonnet-5', 1_000_000, '5m')).toBe(2.5)
  expect(read('claude-sonnet-5').toFixed(4)).toBe('0.2000')
  expect(read('claude-sonnet-5-5').toFixed(4)).toBe('0.1000')
  expect(rewriteCost('claude-sonnet-4-6', 1_000_000, '5m')).toBe(3.75)
  expect(rewriteCost('claude-sonnet-9-9', 1_000_000, '5m')).toBe(2.5)
  expect(read('claude-sonnet-9-9').toFixed(4)).toBe('0.1000')
})

test('Opus 4 and 4.1 cost three times later Opus, and Haiku 3.5 has its own price', async () => {
  const out = (model: string) => costOf(model, { input_tokens: 0, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, '5m')
  expect(rewriteCost('claude-opus-4-1-20250805', 1_000_000, '5m')).toBe(18.75)
  expect(out('claude-opus-4-1-20250805')).toBe(75)
  expect(rewriteCost('claude-opus-4-20250514', 1_000_000, '5m')).toBe(18.75)
  expect(out('claude-opus-4-20250514')).toBe(75)
  expect(rewriteCost('claude-opus-4-5-20251101', 1_000_000, '5m')).toBe(6.25)
  expect(rewriteCost('claude-opus-4-6', 1_000_000, '5m')).toBe(6.25)
  expect(rewriteCost('claude-3-5-haiku-20241022', 1_000_000, '5m')).toBe(1)
})

test('a Claude model the list doesn’t know is priced as the current Sonnet', async () => {
  const read = (model: string) => costOf(model, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 }, '1h')
  expect(rewriteCost('claude-nova-1', 1_000_000, '1h')).toBe(4)
  expect(read('claude-nova-1').toFixed(4)).toBe('0.1000')
  expect(rewriteCost('us.anthropic.claude-nova-1-v1:0', 1_000_000, '5m')).toBe(2.5)
})

test('figures are short', async () => {
  expect(formatTokens(950)).toBe('950')
  expect(formatTokens(151_234)).toBe('151k')
  expect(formatTokens(1_250_000)).toBe('1.3M')
  expect(formatUsd(0.004)).toBe('<$0.01')
  expect(formatUsd(1.456)).toBe('$1.46')
  expect(formatDuration(42 * MINUTE)).toBe('42m')
  expect(formatDuration(120 * MINUTE)).toBe('2h')
  expect(formatDuration(150 * MINUTE)).toBe('2h30m')
})
