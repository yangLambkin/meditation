const KEY = 'pendingTeamInvitation';

function getPendingInvitation() {
  const invitation = wx.getStorageSync(KEY);
  const account = wx.getStorageSync('userOpenId') || '';
  if (!invitation || typeof invitation.teamId !== 'string' || !invitation.teamId ||
      typeof invitation.inviteId !== 'string' || !invitation.inviteId ||
      !Number.isFinite(invitation.expiresAt) || invitation.expiresAt <= Date.now() ||
      invitation.account && invitation.account !== account) return null;
  return invitation;
}

function savePendingInvitation(invitation) {
  wx.setStorageSync(KEY, invitation);
}

function clearPendingInvitation(invitation) {
  const pending = getPendingInvitation();
  if (pending && pending.teamId === invitation.teamId && pending.inviteId === invitation.inviteId) wx.removeStorageSync(KEY);
}

module.exports = { getPendingInvitation, savePendingInvitation, clearPendingInvitation };
