function openBindingForm() {
  const app = getApp();
  const account = wx.getStorageSync('userOpenId');
  app.studentBindingEntryAccount = account;
  wx.switchTab({
    url: '/pages/me/me',
    fail() {
      if (app.studentBindingEntryAccount === account) delete app.studentBindingEntryAccount;
      wx.showToast({ title: '绑定页面打开失败，请重试', icon: 'none' });
    }
  });
}

module.exports = { openBindingForm };
