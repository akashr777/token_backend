import { NextResponse } from 'next/server'

export { mapDatabaseError, type PostgresErrorLike } from './db-errors.ts'

export function jsonOk<T>(data: T, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

export function jsonError(
  status: number,
  message: string,
  errors?: Record<string, string>
) {
  return NextResponse.json(
    errors ? { error: message, errors } : { error: message },
    {
      status,
      headers: { 'Cache-Control': 'private, no-store' },
    }
  )
}

export function jsonRateLimited(message: string, retryAfterSeconds: number) {
  return NextResponse.json(
    { error: message },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSeconds),
        'Cache-Control': 'private, no-store',
      },
    }
  )
}
