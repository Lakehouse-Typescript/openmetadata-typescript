import type { Quality } from './model.js'

interface Instant {
  timestamp: number
  remainder: string
}

export function lineageTime(text: string): Instant {
  const digits = /\.(\d+)(?:[zZ]|[+-]\d\d:?\d\d)$/.exec(text)?.[1] ?? ''
  // Let Date.parse handle the offset, but pass it at most three fractional digits.
  const bounded = digits.length > 3 ? text.replace('.' + digits, '.' + digits.slice(0, 3)) : text
  return { timestamp: Date.parse(bounded), remainder: digits.slice(3) }
}

export function compareTime(a: Instant, b: Instant): number {
  if (a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp
  }
  const width = Math.max(a.remainder.length, b.remainder.length)
  const left = a.remainder.padEnd(width, '0')
  const right = b.remainder.padEnd(width, '0')
  if (left === right) {
    return 0
  }
  return left > right ? 1 : -1
}

function sourceTime(result: Quality) {
  const values = result.testResultValue
  const text = values.find((item) => item.name === 'openLineageEventTime')?.value
  if (text && values.some((item) => item.name === 'runId' && item.value)) {
    const instant = lineageTime(text)
    if (instant.timestamp === result.timestamp) {
      return instant
    }
  }
}

export function newerResult(next: Quality, prior: Quality): boolean {
  if (next.timestamp !== prior.timestamp) {
    return next.timestamp > prior.timestamp
  }
  const a = sourceTime(next)
  const b = sourceTime(prior)
  return !!a && !!b && compareTime(a, b) > 0
}
