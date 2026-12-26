export class StudyTeamError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'StudyTeamError'
    this.code = options.code ?? 'STUDY_TEAM_ERROR'
    this.kind = options.kind ?? 'error'
    this.childId = options.childId
    this.stopReason = options.stopReason
    this.diagnostic = options.diagnostic
    this.output = options.output
  }
}

export class HelperTimeoutError extends StudyTeamError {
  constructor(label, timeoutMs, options = {}) {
    super(`${label} exceeded ${timeoutMs} ms and was cancelled`, {
      ...options,
      code: 'HELPER_TIMEOUT',
      kind: 'timeout',
    })
    this.name = 'HelperTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

export class ChildResultError extends StudyTeamError {
  constructor(label, result, childId) {
    const stopReason = result?.stopReason ?? 'error'
    const diagnostic = result?.diagnostic
    super(
      `${label} did not complete successfully (${stopReason})${diagnostic ? `: ${diagnostic}` : ''}`,
      {
        code: 'CHILD_NOT_COMPLETED',
        kind: stopReason === 'aborted' ? 'abort' : 'error',
        stopReason,
        diagnostic,
        output: result?.output,
        childId,
      },
    )
    this.name = 'ChildResultError'
  }
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORTED' || error?.kind === 'abort'
}

export function isSessionUnavailableError(error) {
  const code = error?.code ?? ''
  return (
    code === 'AGENT_NAME_NOT_FOUND' ||
    code === 'SESSION_NOT_FOUND' ||
    code === 'SESSION_QUERY_SESSION_NOT_FOUND' ||
    code === 'SESSION_QUERY_CORRUPT_SESSION' ||
    code === 'NOT_RESUMABLE' ||
    code === 'NOT_CONTINUABLE' ||
    code === 'SUBAGENT_NOT_RESUMABLE' ||
    code === 'INPUT_CLOSED' ||
    code === 'subagent/not-resumable'
  )
}
