import type { NextRequest } from 'next/server'

interface RateBucket {
  timestamps: number[]
}

const rateBuckets = new Map<string, RateBucket>()

export interface RateLimitOptions {
  maxRequests: number
  windowMs: number
  nowMs?: number
}

export type RateLimitResult =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSeconds: number }

export function checkRateLimit(
  key: string,
  options: RateLimitOptions
): RateLimitResult {
  const now = options.nowMs ?? Date.now()
  const cutoff = now - options.windowMs
  const existing = rateBuckets.get(key)
  const fresh = existing
    ? existing.timestamps.filter((ts) => ts > cutoff)
    : []

  if (fresh.length >= options.maxRequests) {
    const oldest = fresh[0] ?? now
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + options.windowMs - now) / 1000)
    )
    rateBuckets.set(key, { timestamps: fresh })
    return { allowed: false, retryAfterSeconds }
  }

  fresh.push(now)
  rateBuckets.set(key, { timestamps: fresh })

  // Bound map growth in long-running dev/server processes
  if (rateBuckets.size > 5000) {
    for (const [bucketKey, bucket] of rateBuckets.entries()) {
      if (bucket.timestamps.every((ts) => ts <= cutoff)) {
        rateBuckets.delete(bucketKey)
      }
    }
  }

  return { allowed: true, remaining: options.maxRequests - fresh.length }
}

export function resetRateLimiterForTests(): void {
  rateBuckets.clear()
}

export function extractClientIp(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim()
    if (first) return first
  }
  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp) return realIp
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  if (cfIp) return cfIp
  return 'unknown-ip'
}
