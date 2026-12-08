export interface PostgresErrorLike {
  code?: string | null
  message?: string | null
  details?: string | null
  hint?: string | null
}

export function mapDatabaseError(error: PostgresErrorLike | null | undefined): {
  status: number
  message: string
} {
  if (!error) {
    return { status: 500, message: 'Unexpected database error.' }
  }

  const code = error.code ?? ''

  if (code === '42501') {
    return { status: 403, message: 'You do not have permission to perform this action.' }
  }
  if (code === '23505') {
    return {
      status: 409,
      message: 'A conflicting record already exists (duplicate value).',
    }
  }
  if (code === '23503') {
    return {
      status: 400,
      message: 'Referenced record does not exist.',
    }
  }
  if (code === '23514' || code === '22P02' || code === '23502' || code === '22023') {
    return {
      status: 400,
      message: error.message || 'Invalid database input.',
    }
  }
  if (code === 'PGRST116' || code === 'P0002') {
    return { status: 404, message: error.message || 'Record not found.' }
  }
  if (code === 'P0001') {
    return {
      status: 409,
      message: error.message || 'Operation cannot be completed in the current state.',
    }
  }

  return {
    status: 500,
    message: error.message || 'Database request failed.',
  }
}
