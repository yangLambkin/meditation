// Sound delivery is independent of saving a sitting record (including sits < 1 minute).
const END_CUE_KEY = 'timerPendingEndCue';
const MAX_RECOVERY_ATTEMPTS = 1;

function createPendingEndCue(sessionId, now) {
  return { sessionId, status: 'pending', position: 0, recoveryAttempts: 0,
    createdAt: now, updatedAt: now };
}

function validEndCue(value, now) {
  return !!value && typeof value.sessionId === 'string' && value.sessionId.length > 0
    && value.sessionId.length <= 256 && ['pending', 'playing', 'failed'].includes(value.status)
    && Number.isFinite(value.position) && value.position >= 0 && value.position <= 60
    && Number.isInteger(value.recoveryAttempts) && value.recoveryAttempts >= 0
    && value.recoveryAttempts <= MAX_RECOVERY_ATTEMPTS
    && Number.isFinite(value.createdAt) && value.createdAt > 0
    && Number.isFinite(value.updatedAt) && value.updatedAt >= value.createdAt
    && now >= value.createdAt && now - value.createdAt <= 24 * 60 * 60 * 1000;
}

module.exports = { END_CUE_KEY, MAX_RECOVERY_ATTEMPTS, createPendingEndCue, validEndCue };
