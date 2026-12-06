// Historical V3.0.7 timer; provenance and integration changes are recorded in SOURCE.md.
function createPage({ api, app }) {
  const wx = api;
  const getApp = () => app;
  const { createScreenBrightnessController } = require('./screenBrightness');
  const { isExplicitTimerExit } = require('./interruption');
  const { END_CUE_KEY, MAX_RECOVERY_ATTEMPTS, createPendingEndCue, validEndCue } = require('./endCue');
  const checkinManager = require('../../utils/checkin');
  const contentSec = require('../../utils/contentSec');
  const dailyCardImage = require('../../utils/dailyCardImage');
  const DEFAULT_DURATIONS = [7, 10, 15, 20, 30, 60];
  const DURATION_STORAGE_KEY = 'timerRecommendedDurations';
  const MAX_SESSION_SECONDS = 24 * 60 * 60;
  const INTERRUPTED_AUDIO_KEY = 'timerInterruptedAudio';

  function applySyncAlertDot() {
    const app = typeof getApp === 'function' ? getApp() : null;
    if (app && typeof app.applySyncAlertDot === 'function') app.applySyncAlertDot();
  }

  return {
    data: {
      // 计时器状态
      isRunning: false,
      isPaused: false,
      isCountdown: true,

      // 时间设置
      totalTime: DEFAULT_DURATIONS[0] * 60,
      elapsedTime: 0,
      remainingTime: DEFAULT_DURATIONS[0] * 60,

      // 时长选择
      duration: DEFAULT_DURATIONS[0],
      durationText: `${DEFAULT_DURATIONS[0]} 分钟`,
      showTimePicker: false,
      showCustomTimePicker: false,
      customTimeInput: "",
      timeOptions: DEFAULT_DURATIONS.map(value => ({ value, text: `${value} 分钟` })),
      editingDurations: false,
      customTimeTitle: '自定义时长',
      customTimeAction: 'select',
      editingDuration: null,
      isValidCustomTime: false,

      // 结束后可直接保存，也可附上一段感受。
      showCompletionDialog: false,
      completionDuration: 0,
      completionText: '',
      isSavingCompletion: false,
      isCompletionSaved: false,
      completionAction: '',
      completionDailyFailed: false,
      completionNotice: '',
      endCueStatus: 'idle',

      // 计时器控制
      timerInterval: null,

      // 进度显示
      progressAngleLeft: 0,
      progressAngleRight: 0,
      isProgressAnimating: false,
      displayTime: `${String(DEFAULT_DURATIONS[0]).padStart(2, '0')}:00`,

      // 按钮状态
      showStartButton: true,
      showPauseButton: false,
      showStopButton: false,
      showResetButton: false,

      // 使用矢量图标，避免高清屏放大小尺寸位图后模糊。
      startIcon: "/images/icons/timer-start.svg",
      pauseIcon: "/images/icons/timer-pause.svg",
      stopIcon: "/images/icons/timer-stop.svg",
      resetIcon: "/images/icons/timer-reset.svg",

      // 音频播放器
      audioPlayer: null,

      // 背景音乐相关
      showMusicPicker: false,
      backgroundMusic: 'none',
      musicText: '无音乐',
      musicOptions: [
        { value: 'default', text: '引导音频' },
        { value: 'none', text: '无音乐' }
      ],
      backgroundMusicPlayer: null,
      defaultMusicFileID: 'cloud://cloud1-2g2rbxbu2c126d4a.636c-cloud1-2g2rbxbu2c126d4a-1394807223/audio/万能引导片段.mp3',
      defaultMusicUrl: '',

      // 时间戳用于精确计时
      startTimestamp: 0,
      pauseTimestamp: 0,
      totalPausedTime: 0
    },

    onLoad(options) {
      this.brightnessTimer = null;
      this.screenBrightness = createScreenBrightnessController(wx);
      this.isPageVisible = false;
      this.isUnloaded = false;
      this.isOpeningDaily = false;
      this.didOpenDaily = false;
      this.sessionId = null;
      this.timerApp = getApp();
      this.timerApp._timerPage = this;
      this.isAppHidden = this.timerApp._timerForeground === false;
      this.audioSuspended = false;
      this.deferredSessionSound = null;
      this.currentSessionSound = null;
      this.startSoundTimer = null;
      this.startSoundRemaining = null;
      this.startSoundScheduledAt = 0;
      this.cueRequestRevision = 0;
      this.endCue = null;
      this._countupInterrupted = false;
      this.countdownSession = this.timerApp.getCountdownSession();
      this.pendingCompletion = wx.getStorageSync('timerPendingCompletion') || null;
      this.setData({ completionNotice: wx.getStorageSync('timerCompletionNotice') || '' });
      this.loadDurationOptions();

      this.updateDisplay();
      this.updateButtonStates();
      this.safeTimerEffect('create_cue', () => this.createAudioPlayer());
      this.safeTimerEffect('check_audio_file', () => this.checkCloudFileExists());
      this.safeTimerEffect('load_guide', () => this.getBackgroundMusicUrl());
      this.setupAppStateListeners();
      this.detachCountdown = this.countdownSession.attach((state, event) => this.onCountdownState(state, event));
      this.restoreTimerState();
      this.safeTimerEffect('restore_end_cue', () => this.restorePendingEndCue());
      this.safeTimerEffect('restore_interrupted_audio', () => this.restoreInterruptedAudio());
    },

    // 会话归应用持有；页面只投影状态，卸载不会丢掉仍在前台的倒计时。
    onCountdownState(state, event = {}) {
      if (this.isUnloaded) return;
      if (event.type === 'restore' || event.type === 'exit') {
        // 冷恢复可能在 attach 内才生成通知；以存储为准，已展示的通知不再重复。
        this.safeTimerEffect('restore_notice', () => this.setData({
          completionNotice: wx.getStorageSync('timerCompletionNotice') || ''
        }));
      }
      if (!state.sessionId) return;
      // 已结束的旧倒计时不能覆盖后续正计时尚未确认的感受草稿。
      if (this.pendingCompletion && this.pendingCompletion.sessionId !== state.sessionId) return;
      if (state.status === 'cancelled' && event.type === 'restore') return;
      // 新页面保留推荐时长；已结算且无草稿的旧会话仅用于防止重复入账。
      // 同一页面仍需接收终态，修正退出时可能未能渲染的运行/暂停状态。
      if (event.type === 'restore' && (state.status === 'completed' || state.status === 'exited')
        && !state.pendingCompletion && this.sessionId !== state.sessionId) return;
      if (!state.isRunning && !state.isPaused && this.sessionId !== state.sessionId
        && event.type !== 'restore' && event.type !== 'complete' && event.type !== 'exit') return;
      if (this.sessionId && this.sessionId !== state.sessionId && !this.data.isCountdown) return;
      this.sessionId = state.sessionId;
      const manual = state.status === 'completed' && state.terminalReason === 'manual';
      this.pendingCompletion = state.pendingCompletion || null;
      this.safeTimerEffect('render_countdown', () => {
        const animateProgress = event.type === 'tick' && this.data.isRunning
          && state.remainingTime < this.data.remainingTime;
        this.setData({
          isCountdown: true,
          totalTime: state.totalTime,
          duration: state.totalTime / 60,
          durationText: `${state.totalTime / 60} 分钟`,
          isRunning: state.isRunning,
          isPaused: state.isPaused,
          startTimestamp: state.startTimestamp,
          pauseTimestamp: state.pauseTimestamp,
          totalPausedTime: state.totalPausedTime,
          elapsedTime: manual ? 0 : state.elapsedTime,
          remainingTime: manual ? state.totalTime : state.remainingTime
        });
        this.updateDisplay({ animateProgress });
        this.updateButtonStates();
      });
      if (event.type === 'complete' || event.type === 'exit') {
        // 到时后的收坐不能被较早的起坐/引导中断快照覆盖。
        this.safeTimerEffect('clear_interrupted_audio', () => this.clearInterruptedAudio());
        this.safeTimerEffect('stop_brightness', () => this.stopBrightnessControl());
        this.safeTimerEffect('stop_guide', () => this.stopBackgroundMusic());
        this.safeTimerEffect('stop_cue', () => this.stopSessionSound());
        if (event.type === 'complete') {
          this.safeTimerEffect('end_cue', () => this.playSessionSound('end'));
          if (this.pendingCompletion) this.safeTimerEffect('show_completion', () => this.showCompletion());
          else if (this.isPageVisible) wx.showToast({ title: '不足1分钟，本次不会记录', icon: 'none', duration: 2500 });
        } else {
          this.safeTimerEffect('clear_interrupted_audio', () => this.clearInterruptedAudio());
        }
      }
    },

    safeTimerEffect(type, action) {
      try { return action(); }
      catch (error) {
        if (this.countdownSession) this.countdownSession.diagnose(`${type}_error`, { message: String(error && error.message || error).slice(0, 160) });
        console.warn('计时附属操作失败，保留会话状态:', type);
      }
    },

    onReady() {
      applySyncAlertDot();
    },

    onShow() {
      applySyncAlertDot();
      this.isPageVisible = true;
      // 路由动画期间保留完成弹窗，回到计时页时再清理，避免先闪回计时界面。
      if (this.didOpenDaily) this.closeCompletionDialog();
      const countdown = this.countdownSession && this.countdownSession.getSnapshot();
      if (countdown && (countdown.isRunning || countdown.isPaused
        || (this.data.isCountdown && countdown.sessionId && countdown.sessionId === this.sessionId))) {
        this.onCountdownState(countdown, { type: 'restore' });
      }
      this.safeTimerEffect('keep_screen_on', () => this.setKeepScreenOn());
      if (this.pendingCompletion) this.showCompletion();
      if (this.data.completionNotice) {
        wx.showToast({ title: this.data.completionNotice, icon: 'none', duration: 2500 });
        this.setData({ completionNotice: '' });
        wx.setStorageSync('timerCompletionNotice', '');
      }
      if (this.data.isRunning) {
        this.syncTimerTime();
        this.startBrightnessControl();
      }
      this.safeTimerEffect('resume_countup_checkpoint', () => this.resumeCountupCheckpoint());
      this.safeTimerEffect('resume_interrupted_audio', () => this.resumeInterruptedAudio());
    },

    onHide() {
      this.isPageVisible = false;
      this.safeTimerEffect('page_hide_screen', () => this.restoreScreenSettings());
      this.countdownSession.diagnose('page_hide');
    },

    // 设置应用状态监听
    setupAppStateListeners() {
      // 应用进入前台；屏幕亮度与前后台是不同状态。
      this.appShowHandler = () => {
        if (this.isUnloaded) return;
        this.isAppHidden = false;
        console.log('📱 应用进入前台，同步时间');
        if (this.data.isRunning) {
          this.syncTimerTime();
          if (!this.data.isCountdown) this.createForegroundTimer();
        }
        this.safeTimerEffect('resume_countup_checkpoint', () => this.resumeCountupCheckpoint());
        // 屏幕设置只由计时页 onShow 激活，其他页回前台时不修改。
        this.safeTimerEffect('resume_interrupted_audio', () => this.resumeInterruptedAudio());
      };

      // 应用进入后台（包括锁屏、切换应用等）。
      this.appHideHandler = (options = {}) => {
        if (this.isUnloaded) return;
        this.isPageVisible = false;
        this.isAppHidden = true;
        const explicit = isExplicitTimerExit(options);
        // App 通常已经先终结倒计时；重复通知幂等，不依赖页面清理成功。
        this.countdownSession.appHide(options);
        if (!this.data.isCountdown && (this.data.isRunning || this.data.isPaused)) {
          if (explicit) this.finishSession(this.calculateElapsedTime(), { silent: true, reason: 'app_hide' });
          else {
            this.safeTimerEffect('save_interrupted_state', () => this.saveTimerState({ interrupted: true }));
            this.cleanupTimers();
          }
        }
        this.safeTimerEffect('exit_screen', () => this.restoreScreenSettings());
        if (explicit) {
          if (this.currentSessionSound === 'end') this.persistEndCue('pending', { position: this.cuePosition() });
          this.safeTimerEffect('clear_interrupted_audio', () => this.clearInterruptedAudio());
          this.safeTimerEffect('exit_cue', () => this.destroyAudioPlayer());
          this.safeTimerEffect('exit_guide', () => this.stopBackgroundMusic());
        } else this.safeTimerEffect('interrupt_audio', () => this.suspendSessionAudio());
      };
      this.audioInterruptionBeginHandler = () => {
        if (this.isUnloaded) return;
        this.timerApp._timerAudioInterrupted = true;
        // 来电/闹钟也可能仅派发音频中断事件，不派发 AppHide。
        this.countdownSession.audioInterruptionBegin();
        if (!this.data.isCountdown && (this.data.isRunning || this.data.isPaused)) {
          this.safeTimerEffect('save_interrupted_state', () => this.saveTimerState({ interrupted: true }));
        }
        this.safeTimerEffect('interrupt_audio', () => this.suspendSessionAudio());
        this.safeTimerEffect('interrupt_screen', () => this.restoreScreenSettings());
      };
      this.audioInterruptionEndHandler = () => {
        if (this.isUnloaded) return;
        this.timerApp._timerAudioInterrupted = false;
        this.countdownSession.audioInterruptionEnd();
        if (this.data.isRunning) this.syncTimerTime();
        this.safeTimerEffect('resume_countup_checkpoint', () => this.resumeCountupCheckpoint());
        this.safeTimerEffect('resume_interrupted_audio', () => this.resumeInterruptedAudio());
        if (this.isPageVisible && this.data.isRunning) {
          this.safeTimerEffect('resume_keep_screen', () => this.setKeepScreenOn());
          this.safeTimerEffect('resume_brightness', () => this.startBrightnessControl());
        }
      };
      wx.onAppShow(this.appShowHandler);
      wx.onAppHide(this.appHideHandler);
      if (wx.onAudioInterruptionBegin) wx.onAudioInterruptionBegin(this.audioInterruptionBeginHandler);
      if (wx.onAudioInterruptionEnd) wx.onAudioInterruptionEnd(this.audioInterruptionEndHandler);
    },

    // 时间同步（屏幕重新打开时校正时间）
    syncTimerTime() {
      if (this.data.isCountdown) { this.countdownSession.tick(); return; }
      if (!this.data.isRunning || !this.data.startTimestamp) return;

      const currentTime = Date.now();
      const pausedTime = this.data.pauseTimestamp > 0 ?
        (currentTime - this.data.pauseTimestamp) : 0;
      const expectedElapsed = Math.floor(
        (currentTime - this.data.startTimestamp - this.data.totalPausedTime - pausedTime) / 1000
      );
      const actualElapsed = this.data.elapsedTime;

      // 如果时间差异较大（超过2秒），重新校正
      if (Math.abs(expectedElapsed - actualElapsed) > 2) {
        console.log('🔄 时间同步校正:', {
          预期: expectedElapsed + '秒',
          实际: actualElapsed + '秒',
          差异: (expectedElapsed - actualElapsed) + '秒'
        });

        this.setData({
          elapsedTime: expectedElapsed,
          remainingTime: Math.max(0, this.data.totalTime - expectedElapsed)
        });

        this.updateDisplay();
      }
      if (this.data.isCountdown && expectedElapsed >= this.data.totalTime) {
        this.handleTimerFinished();
      } else if (!this.data.isCountdown && expectedElapsed >= MAX_SESSION_SECONDS) {
        this.finishSession(expectedElapsed);
      }
    },

    // 开始计时器
    startTimer() {
      if (this.data.isRunning || this.pendingCompletion || this.data.isSavingCompletion || this.data.isCompletionSaved) return;
      const isResuming = this.data.isPaused;
      if (isResuming && this.audioSuspended) this.audioSuspendedAt = Date.now();
      if (!isResuming) {
        this._countupInterrupted = false;
        this.clearPendingEndCue();
        this.safeTimerEffect('clear_interrupted_audio', () => this.clearInterruptedAudio());
      }

      // 清理之前的计时器
      this.cleanupTimers();

      // 计算开始时间戳
      const now = Date.now();

      if (this.data.isCountdown) {
        const sessionId = isResuming ? this.sessionId : `timer_${now}_${Math.random().toString(36).slice(2)}`;
        if (isResuming) this.countdownSession.resume();
        else this.countdownSession.start({ sessionId, totalTime: this.data.totalTime, startTimestamp: now });
        const state = this.countdownSession.getSnapshot();
        this.onCountdownState(state, { type: 'restore' });
        // 暂停后可能已经真实退出；以控制器结果为准，不能由页面先置为运行中。
        if (!state.isRunning || state.sessionId !== sessionId) return;
      } else if (this.data.isPaused && this.data.pauseTimestamp > 0) {
        // 从暂停状态恢复，累计暂停时间
        const pausedDuration = now - this.data.pauseTimestamp;
        this.setData({
          totalPausedTime: this.data.totalPausedTime + pausedDuration,
          pauseTimestamp: 0
        });
      } else {
        // 一次静坐只有一个身份，完成、重试、重启恢复都复用。
        this.sessionId = `timer_${now}_${Math.random().toString(36).slice(2)}`;
        this.setData({
          elapsedTime: 0,
          remainingTime: this.data.totalTime,
          startTimestamp: now,
          totalPausedTime: 0,
          pauseTimestamp: 0
        });
      }

      if (!this.data.isCountdown) {
        this.setData({ isRunning: true, isPaused: false });
        this.createForegroundTimer();
      }
      this.safeTimerEffect('keep_screen_on', () => this.setKeepScreenOn());
      this.safeTimerEffect('start_audio', () => {
        if (!isResuming) {
          this.stopBackgroundMusic();
          this.stopSessionSound();
          this.scheduleStartSound();
        } else if (this.audioSuspended) {
          this.resumeInterruptedAudio();
        } else if (this.startSoundRemaining !== null) {
          this.scheduleStartSound(this.startSoundRemaining);
        } else if (this.currentSessionSound === 'start') {
          // 暂停后继续未播完的起坐音频，不从头重播。
          if (this.canPlaySessionAudio()) this.requestCuePlayback();
          else this.suspendSessionAudio();
        } else {
          this.playBackgroundMusic();
        }
      });
      // 屏幕和音频失败不会中止已经创建的会话。
      this.safeTimerEffect('start_brightness', () => this.startBrightnessControl());

      console.log('✅ 启动前台计时器（屏幕常亮模式）');

      this.updateButtonStates();
      this.updateDisplay();
      this.saveTimerState();
    },

    // 创建前台计时器
    createForegroundTimer() {
      this.cleanupTimers();
      this.data.timerInterval = setInterval(() => {
        this.updateForegroundTimer();
      }, 1000);
    },

    // 前台计时器更新（屏幕常亮模式）
    updateForegroundTimer() {
      if (this.data.isCountdown) { this.countdownSession.tick(); return; }
      if (!this.data.isRunning || this.isAppHidden) return;

      const elapsed = this.calculateElapsedTime();
      this.setData({
        elapsedTime: elapsed,
        remainingTime: Math.max(0, this.data.totalTime - elapsed)
      });

      this.updateDisplay();

      // 检查是否完成（仅倒计时模式：到达设定时长才自动结束）
      if (this.data.isCountdown && elapsed >= this.data.totalTime) {
        this.handleTimerFinished();
      } else if (!this.data.isCountdown && elapsed >= MAX_SESSION_SECONDS) {
        this.finishSession(elapsed);
      } else if (elapsed % 5 === 0) {
        // 若系统没有派发退出回调，最多恢复到最后一个前台检查点。
        this.saveTimerState();
      }
    },

    // 计算已用时间
    calculateElapsedTime() {
      if (this.data.isCountdown) {
        const state = this.countdownSession.getSnapshot();
        if (state.sessionId === this.sessionId) return state.elapsedTime;
      }
      if (!this.data.startTimestamp) return 0;

      const currentTime = Date.now();
      const pausedTime = this.data.pauseTimestamp > 0 ?
        (currentTime - this.data.pauseTimestamp) : 0;

      return Math.floor(
        (currentTime - this.data.startTimestamp - this.data.totalPausedTime - pausedTime) / 1000
      );
    },

    // 处理计时完成；以设定的结束时刻入账，不把后台延迟算入静坐。
    handleTimerFinished() {
      if (this.data.isCountdown) { this.countdownSession.finish('deadline'); return; }
      if (!this.data.isRunning && !this.data.isPaused) return;
      const endedAt = this.data.startTimestamp + this.data.totalPausedTime + this.data.totalTime * 1000;
      this.finishSession(this.data.totalTime, { endedAt });
    },

    finishSession(elapsedSeconds, { silent = false, endedAt = Date.now(), resetDisplay = false, reason = 'unknown' } = {}) {
      if (this.data.isCountdown) { this.countdownSession.finish(reason); return; }
      if (!this.data.isRunning && !this.data.isPaused) return;
      const modeName = this.data.isCountdown ? '倒计时' : '正计时';
      const sessionLimit = this.data.isCountdown ? Math.min(this.data.totalTime, MAX_SESSION_SECONDS) : MAX_SESSION_SECONDS;
      if (elapsedSeconds >= sessionLimit) {
        elapsedSeconds = sessionLimit;
        endedAt = Math.min(endedAt, this.data.startTimestamp + this.data.totalPausedTime + sessionLimit * 1000);
      }
      const duration = Math.floor(Math.max(0, elapsedSeconds) / 60);
      const sessionId = this.sessionId || `timer_${this.data.startTimestamp}_${Math.random().toString(36).slice(2)}`;
      if (duration >= 1) {
        this.pendingCompletion = { sessionId, duration, endedAt, text: '' };
        this.safeTimerEffect('persist_completion', () => wx.setStorageSync('timerPendingCompletion', this.pendingCompletion));
      }
      this.stopTimer({ playEndSound: !silent });
      // 手动结束保留 stopTimer 的初始显示，本次实际时长已存入完成记录。
      if (!resetDisplay) {
        this.setData({
          elapsedTime: Math.max(0, elapsedSeconds),
          remainingTime: Math.max(0, this.data.totalTime - elapsedSeconds)
        });
        this.updateDisplay();
      }
      if (duration < 1) {
        if (silent) {
          this.setCompletionNotice(`${modeName}已结束，不足1分钟未记录`);
        } else {
          wx.showToast({ title: '不足1分钟，本次不会记录', icon: 'none', duration: 2500 });
        }
        return;
      }
      if (silent) {
        // 本地写入同步完成，系统随后挂起小程序也不会延长本次记录。
        const saved = this.saveCompletedSession('');
        this.setCompletionNotice(saved ? `${modeName}已结束，${duration}分钟已存本机` : `${modeName}已结束，请确认保存记录`);
      } else {
        this.showCompletion();
      }
    },

    setCompletionNotice(notice) {
      if (!this.isUnloaded) this.setData({ completionNotice: notice });
      wx.setStorageSync('timerCompletionNotice', notice);
    },

    showCompletion() {
      if (!this.pendingCompletion) return;
      this.setData({
        showCompletionDialog: true,
        completionDuration: this.pendingCompletion.duration,
        completionText: this.pendingCompletion.text || ''
      });
      // 用户填写感受时就下载下一张日签，确认及跳转都不等待图片网络请求。
      dailyCardImage.prepareNextImage();
    },

    onCompletionInput(e) {
      const text = String(e.detail.value || '').slice(0, 2000);
      this.setData({ completionText: text });
      if (this.pendingCompletion) {
        this.pendingCompletion.text = text;
        if (this.countdownSession) this.countdownSession.updateCompletionText(this.pendingCompletion.sessionId, text);
        wx.setStorageSync('timerPendingCompletion', this.pendingCompletion);
      }
    },

    confirmCompletion() {
      return this.submitCompletion({ openDaily: false });
    },

    confirmCompletionAndViewDaily() {
      return this.submitCompletion({ openDaily: true });
    },

    async submitCompletion({ openDaily = false } = {}) {
      if ((!this.pendingCompletion && !this.data.isCompletionSaved) || this.data.isSavingCompletion) return;
      // 两个出口共用保存锁，先点的操作决定去向，重试日签不会重复保存记录。
      this.setData({ isSavingCompletion: true, completionAction: openDaily ? 'daily' : 'stay' });
      try {
        if (!this.data.isCompletionSaved) {
          const text = this.data.completionText.trim();
          if (text && !await contentSec.checkText(text, 2, { allowOffline: true, timeoutMs: 1500 })) return;
          if (!this.saveCompletedSession(text) || this.isUnloaded) return;
          this.setData({ isCompletionSaved: true });
        }
        if (openDaily) {
          // 后台完成保存后保留两个出口，回到前台也由同学主动选择是否看日签。
          if (!this.isUnloaded && this.isPageVisible) this.openCompletionDaily();
        } else {
          this.closeCompletionDialog();
        }
      } finally {
        if (!this.isUnloaded && !this.isOpeningDaily) {
          this.setData({ isSavingCompletion: false, completionAction: '' });
        }
      }
    },

    closeCompletionDialog() {
      this.isOpeningDaily = false;
      this.didOpenDaily = false;
      if (this.isPageVisible && !this.isUnloaded) {
        this.safeTimerEffect('hide_completion_keyboard', () => wx.hideKeyboard({ fail() {} }));
      }
      this.setData({
        showCompletionDialog: false,
        completionDuration: 0,
        completionText: '',
        isSavingCompletion: false,
        isCompletionSaved: false,
        completionAction: '',
        completionDailyFailed: false
      });
    },

    openCompletionDaily() {
      this.isOpeningDaily = true;
      this.setData({ completionDailyFailed: false });
      const onFailure = () => {
        this.isOpeningDaily = false;
        if (this.isUnloaded) return;
        this.setData({ isSavingCompletion: false, completionAction: '', completionDailyFailed: true });
        if (this.isPageVisible) {
          wx.showToast({ title: '记录已保存，日签打开失败，请重试', icon: 'none' });
        }
      };
      try {
        wx.hideKeyboard({ fail() {} });
        wx.navigateTo({
          url: '/pages/daily/daily1',
          success: () => { this.didOpenDaily = true; },
          fail: onFailure
        });
      } catch (error) {
        onFailure();
      }
    },

    saveCompletedSession(text) {
      const completion = this.pendingCompletion;
      if (!completion) return false;
      const experience = text ? [{
        text,
        timestamp: completion.endedAt,
        emotion: [],
        duration: `${completion.duration}分钟`,
        uniqueId: completion.sessionId
      }] : [];
      try {
        // 同步保存本机并启动后台上传，计时完成界面不等待或展示上传结果。
        const result = checkinManager.recordCheckin(
          completion.duration, [], experience, completion.endedAt, completion.sessionId
        );
        if (!result || !result.success) throw new Error('本地保存失败');
        if (this.timerApp.markCompletionSaved) this.timerApp.markCompletionSaved(completion.sessionId);
        wx.setStorageSync('timerPendingCompletion', null);
        if (this.countdownSession) this.countdownSession.markCompletionSaved(completion.sessionId);
        this.pendingCompletion = null;
        return result;
      } catch (error) {
        console.error('静坐保存失败，保留本次记录以便重试:', error);
        if (this.isPageVisible && !this.isUnloaded) {
          wx.showToast({ title: '保存失败，请重试', icon: 'none' });
        }
        return false;
      }
    },

    // 暂停计时器
    pauseTimer() {
      if (!this.data.isRunning) return;
      if (this.audioSuspended && this.startSoundRemaining !== null) {
        this.startSoundRemaining = Math.max(0, this.startSoundRemaining - Math.max(0, Date.now() - this.audioSuspendedAt));
        this.audioSuspendedAt = Date.now();
      }

      this.cleanupTimers();

      if (this.data.isCountdown && !this.countdownSession.pause().isPaused) return;
      // 同时取消尚未触发的调暗，恢复本次实际修改过的亮度。
      this.safeTimerEffect('pause_brightness', () => this.stopBrightnessControl());

      this.setData({
        isRunning: false,
        isPaused: true,
        pauseTimestamp: Date.now()
      });

      // 暂停背景音乐
      this.safeTimerEffect('pause_guide', () => this.pauseBackgroundMusic());
      if (this.startSoundTimer !== null) {
        clearTimeout(this.startSoundTimer);
        this.startSoundTimer = null;
        this.startSoundRemaining = Math.max(0,
          this.startSoundRemaining - (Date.now() - this.startSoundScheduledAt));
      }
      if (this.currentSessionSound === 'start' && this.audioPlayer) {
        this.cancelCuePlaybackWait();
        this.safeTimerEffect('pause_cue', () => this.audioPlayer.pause());
      }

      this.updateButtonStates();
      this.saveTimerState();
      this.safeTimerEffect('save_interrupted_audio', () => this.saveInterruptedAudio());
      console.log('⏸️ 计时器已暂停');
    },

    // 停止计时器
    stopTimer({ playEndSound = true, reason = 'cancel' } = {}) {
      const wasActive = this.data.isRunning || this.data.isPaused;
      if (!playEndSound) this.clearPendingEndCue();
      if (this.data.isCountdown) this.countdownSession.cancel(reason);
      this.cleanupTimers();

      // 停止亮度控制并恢复亮度
      this.safeTimerEffect('stop_brightness', () => this.stopBrightnessControl());

      this.setData({
        elapsedTime: 0,
        remainingTime: this.data.totalTime,
        isRunning: false,
        isPaused: false,
        startTimestamp: 0,
        pauseTimestamp: 0,
        totalPausedTime: 0
      });

      // 停止背景音乐
      this.safeTimerEffect('stop_guide', () => this.stopBackgroundMusic());
      this.safeTimerEffect('stop_cue', () => this.stopSessionSound());
      this.safeTimerEffect('clear_interrupted_audio', () => this.clearInterruptedAudio());

      // 运行中或暂停后结束，均播放收坐音频。
      if (wasActive && playEndSound) {
        this.safeTimerEffect('end_cue', () => this.playSessionSound('end'));
      }

      this.updateDisplay();
      this.updateButtonStates();
      this.sessionId = null;
      this.saveTimerState();
      console.log('⏹️ 计时器已停止');
    },

    // 用户结束时按实际已用分钟保存，暂停时间不计入。
    handleStop() {
      this.finishSession(this.calculateElapsedTime(), { resetDisplay: true, reason: 'manual' });
    },

    // 停止所有计时器
    cleanupTimers() {
      if (this.data.timerInterval) {
        clearInterval(this.data.timerInterval);
        this.setData({ timerInterval: null });
      }
    },

    // 更新按钮显示状态
    updateButtonStates() {
      const isRunning = this.data.isRunning;
      const isActive = isRunning || this.data.isPaused;

      this.setData({
        showStartButton: !isRunning,
        showPauseButton: isRunning,
        showStopButton: isActive,
        showResetButton: isActive
      });
    },

    // 更新显示时间和进度
    updateDisplay({ animateProgress = false } = {}) {
      const isActive = this.data.isRunning || this.data.isPaused;
      // 待开始时倒计时显示当前设定时长，正计时显示零；实际用时保留供记录使用。
      const displaySeconds = isActive
        ? (this.data.isCountdown ? this.data.remainingTime : this.data.elapsedTime)
        : (this.data.isCountdown ? this.data.totalTime : 0);
      const minutes = Math.floor(displaySeconds / 60);
      const seconds = displaySeconds % 60;
      const displayTime = `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;

      // 仅运行或暂停中的倒计时显示剩余进度；结束后恢复默认满环。
      // 实际用时仍保留在会话和完成记录中，不随圆环重置。
      const remainingRatio = this.data.totalTime > 0
        ? Math.min(1, Math.max(0, this.data.remainingTime / this.data.totalTime))
        : 0;
      const progressAngle = this.data.isCountdown && isActive ? remainingRatio * 360 : 360;

      this.setData({
        displayTime: displayTime,
        // 开始、恢复和重置直接定位，只有计时递减时启用过渡。
        isProgressAnimating: animateProgress && this.data.isCountdown && this.data.isRunning,
        // 每个半圆从 -180°（隐藏）转到 0°（完整显示）。
        progressAngleLeft: Math.max(0, progressAngle - 180) - 180,
        progressAngleRight: Math.min(180, progressAngle) - 180
      });
    },

    // 保存运行检查点。停止状态不保留可恢复的时间戳。
    resumeCountupCheckpoint() {
      if (this.data.isCountdown || this.isAppHidden || this.timerApp._timerForeground === false
        || this.timerApp._timerAudioInterrupted || !(this.data.isRunning || this.data.isPaused)) return;
      if (!this._countupInterrupted) return;
      this._countupInterrupted = false;
      this.saveTimerState();
    },

    saveTimerState({ interrupted = false } = {}) {
      if (this.data.isCountdown) return;
      if (!this.data.isRunning && !this.data.isPaused) {
        wx.setStorageSync('timerState', null);
        return;
      }
      if (interrupted || this.timerApp._timerAudioInterrupted) this._countupInterrupted = true;
      const state = {
        isCountdown: this.data.isCountdown,
        sessionId: this.sessionId,
        elapsedTime: this.calculateElapsedTime(),
        totalTime: this.data.totalTime,
        isRunning: this.data.isRunning,
        isPaused: this.data.isPaused,
        startTimestamp: this.data.startTimestamp,
        pauseTimestamp: this.data.pauseTimestamp,
        totalPausedTime: this.data.totalPausedTime,
        saveTime: Date.now(),
        ...(this._countupInterrupted ? { interrupted: true } : {})
      };
      this._lastCountupState = state;
      wx.setStorageSync('timerState', state);
      return state;
    },

    restoreTimerState() {
      const handed = this.timerApp.getDetachedCountupState && this.timerApp.getDetachedCountupState();
      const state = handed || wx.getStorageSync('timerState');
      if (state && state.isCountdown === true) return;
      const exited = this.timerApp.getDetachedCountupExit && this.timerApp.getDetachedCountupExit();
      if (exited && (!state || state.sessionId === exited.sessionId)
        && (!this.pendingCompletion || this.pendingCompletion.sessionId === exited.sessionId)) {
        this.pendingCompletion = exited.completion || null;
        this.setData({ isCountdown: false, completionNotice: exited.notice || '' });
        return;
      }
      let embeddedDraftDurable = true;
      const embedded = state && !state.isRunning && !state.isPaused && state.pendingCompletion;
      if (!this.pendingCompletion && embedded && embedded.sessionId === state.sessionId
        && typeof embedded.sessionId === 'string' && embedded.sessionId.length > 0
        && Number.isInteger(embedded.duration) && embedded.duration >= 1 && embedded.duration <= 1440
        && Number.isFinite(embedded.endedAt) && embedded.endedAt > 0) {
        this.pendingCompletion = { ...embedded, text: String(embedded.text || '').slice(0, 2000) };
        embeddedDraftDurable = this.safeTimerEffect('restore_completion_draft', () => {
          wx.setStorageSync('timerPendingCompletion', this.pendingCompletion);
          return true;
        }) === true;
      }
      if (this.pendingCompletion) {
        // 若独立草稿仍写不进去，终态内嵌草稿是唯一磁盘副本，不能清除。
        if (embeddedDraftDurable) wx.setStorageSync('timerState', null);
        return;
      }
      if (!state || (!state.isRunning && !state.isPaused)) return;
      // 旧缓存未保存模式或会话身份，不能据此累加关闭后的时间。
      if (typeof state.isCountdown !== 'boolean' || !state.sessionId) {
        wx.setStorageSync('timerState', null);
        return;
      }
      if (state.interrupted === true) {
        const valid = state.isCountdown === false && typeof state.isRunning === 'boolean'
          && typeof state.isPaused === 'boolean' && state.isRunning !== state.isPaused
          && Number.isInteger(state.totalTime) && state.totalTime > 0 && state.totalTime <= MAX_SESSION_SECONDS
          && Number.isFinite(state.startTimestamp) && state.startTimestamp > 0
          && Number.isFinite(state.saveTime) && state.saveTime >= state.startTimestamp
          && Number.isFinite(state.elapsedTime) && state.elapsedTime >= 0 && state.elapsedTime <= MAX_SESSION_SECONDS
          && Number.isFinite(state.totalPausedTime) && state.totalPausedTime >= 0
          && (!state.isPaused || Number.isFinite(state.pauseTimestamp) && state.pauseTimestamp >= state.startTimestamp);
        if (!valid) {
          wx.setStorageSync('timerState', null);
          if (this.timerApp.claimCountup) this.timerApp.claimCountup(state.sessionId);
          this.countdownSession.diagnose('invalid_interrupted_countup');
          return;
        }
      }
      this.sessionId = state.sessionId;
      this.setData({
        isCountdown: state.isCountdown,
        totalTime: state.totalTime,
        duration: state.totalTime / 60,
        durationText: `${state.totalTime / 60} 分钟`,
        isRunning: state.isRunning,
        isPaused: state.isPaused,
        startTimestamp: state.startTimestamp,
        pauseTimestamp: state.pauseTimestamp,
        totalPausedTime: state.totalPausedTime || 0,
        elapsedTime: state.elapsedTime,
        remainingTime: Math.max(0, state.totalTime - state.elapsedTime)
      });
      if (state.interrupted === true) {
        this._countupInterrupted = this.isAppHidden || this.timerApp._timerForeground === false
          || this.timerApp._timerAudioInterrupted;
        if (this.timerApp.claimCountup) this.timerApp.claimCountup(state.sessionId);
        const elapsed = Math.max(state.elapsedTime || 0, this.calculateElapsedTime());
        if (elapsed >= MAX_SESSION_SECONDS) {
          this.finishSession(elapsed, { silent: !this.isPageVisible, reason: 'limit' });
          return;
        }
        this.setData({ elapsedTime: elapsed, remainingTime: Math.max(0, state.totalTime - elapsed) });
        if (this.data.isRunning && !this.isAppHidden) this.createForegroundTimer();
        this.updateDisplay();
        this.updateButtonStates();
        this.saveTimerState();
        return;
      }
      // 普通冷启动保留旧版规则；只有已确认的被动中断才延续同一会话。
      this.finishSession(state.elapsedTime, { silent: true, endedAt: state.saveTime });
    },

    // 设置屏幕常亮
    setKeepScreenOn() {
      if (!this.isPageVisible || this.isUnloaded) return;
      wx.setKeepScreenOn({
        keepScreenOn: true,
        success: () => {
          console.log('✅ 屏幕常亮设置成功');
        },
        fail: (err) => {
          this.countdownSession.diagnose('keep_screen_failed', { message: err.errMsg });
          console.warn('⚠️ 屏幕常亮设置失败:', err);
        }
      });
    },

    // 设置最低亮度
    setMinBrightness() {
      if (!this.isPageVisible || this.isUnloaded || !this.data.isRunning) return;
      this.safeTimerEffect('dim_screen', () => this.screenBrightness.dim());
    },

    // 开始、继续或返回运行中的计时页后，留出 10 秒再调暗。
    startBrightnessControl(delay = 10000) {
      if (this.brightnessTimer !== null) {
        clearTimeout(this.brightnessTimer);
        this.brightnessTimer = null;
      }
      if (!this.isPageVisible || this.isUnloaded || !this.data.isRunning) return;

      this.brightnessTimer = setTimeout(() => {
        this.brightnessTimer = null;
        this.setMinBrightness();
      }, delay);
    },

    // 停止亮度控制
    stopBrightnessControl() {
      if (this.brightnessTimer !== null) {
        clearTimeout(this.brightnessTimer);
        this.brightnessTimer = null;
      }

      this.screenBrightness.restore();
    },

    // 恢复屏幕设置
    restoreScreenSettings() {
      // 停止亮度控制
      this.stopBrightnessControl();

      // 常亮仅限计时页可见期间；重复关闭也允许上次失败后重试。
      wx.setKeepScreenOn({
        keepScreenOn: false,
        success: () => {
          console.log('✅ 屏幕常亮已关闭');
        },
        fail: (err) => {
          console.warn('⚠️ 关闭屏幕常亮失败:', err);
        }
      });
    },

    onUnload() {
      if (this.isUnloaded) return;
      if (this.currentSessionSound === 'end') this.persistEndCue('pending', { position: this.cuePosition() });
      const passive = !isExplicitTimerExit(this.timerApp._timerHideOptions)
        && (this.isAppHidden || this.timerApp._timerForeground === false || this.timerApp._timerAudioInterrupted);
      const handedCountup = passive && !this.data.isCountdown && (this.data.isRunning || this.data.isPaused);
      if (handedCountup) {
        this.safeTimerEffect('save_interrupted_state', () => this.saveTimerState({ interrupted: true }));
        if (this._lastCountupState && this.timerApp.handOffCountup) this.timerApp.handOffCountup(this._lastCountupState);
      } else if (!this.data.isCountdown && (this.data.isRunning || this.data.isPaused)) {
        this.finishSession(this.calculateElapsedTime(), { silent: true, reason: 'page_unload' });
      }
      if (passive) this.safeTimerEffect('interrupt_audio', () => this.suspendSessionAudio());
      else this.safeTimerEffect('clear_interrupted_audio', () => this.clearInterruptedAudio());
      if (this.detachCountdown) this.detachCountdown();
      this.countdownSession.diagnose('page_unload');
      this.isUnloaded = true;
      this.isPageVisible = false;
      if (this.timerApp._timerPage === this) this.timerApp._timerPage = null;
      if (handedCountup && this.timerApp.finishDetachedCountup) {
        this.timerApp.finishDetachedCountup(this.timerApp._timerHideOptions);
      }
      wx.offAppShow(this.appShowHandler);
      wx.offAppHide(this.appHideHandler);
      if (wx.offAudioInterruptionBegin) wx.offAudioInterruptionBegin(this.audioInterruptionBeginHandler);
      if (wx.offAudioInterruptionEnd) wx.offAudioInterruptionEnd(this.audioInterruptionEndHandler);
      this.cleanupTimers();
      this.safeTimerEffect('unload_guide', () => this.stopBackgroundMusic());
      this.safeTimerEffect('unload_cue', () => this.destroyAudioPlayer());
      if (!handedCountup) this.saveTimerState();
      this.safeTimerEffect('unload_screen', () => this.restoreScreenSettings());

      console.log('📱 页面卸载，资源清理完成');
    },

    // 模式与时长设置
    toggleMode(e) {
      this.stopTimer({ playEndSound: false, reason: 'mode_change' });
      this.setData({ isCountdown: e.detail.value });
      this.updateDisplay();
      this.updateButtonStates();
    },

    resetTimer() {
      this.stopTimer({ playEndSound: false, reason: 'reset' });
      this.updateDisplay();
      this.updateButtonStates();
    },

    loadDurationOptions() {
      const stored = wx.getStorageSync(DURATION_STORAGE_KEY);
      const values = Array.isArray(stored)
        ? [...new Set(stored.map(Number).filter(value => Number.isInteger(value) && value >= 1 && value <= 180))]
        : DEFAULT_DURATIONS;
      const minutes = values[0] || DEFAULT_DURATIONS[0];
      this.setData({
        timeOptions: values.map(value => ({ value, text: `${value} 分钟` })),
        duration: minutes,
        durationText: `${minutes} 分钟`,
        totalTime: minutes * 60,
        remainingTime: minutes * 60
      });
    },

    saveDurationOptions(values) {
      const durations = [...new Set(values)];
      const removedSelection = this.data.timeOptions.some(item => item.value === this.data.duration)
        && !durations.includes(this.data.duration);
      wx.setStorageSync(DURATION_STORAGE_KEY, durations);
      this.setData({ timeOptions: durations.map(value => ({ value, text: `${value} 分钟` })) });
      if (removedSelection && !this.data.isRunning && !this.data.isPaused
        && !this.data.elapsedTime && !this.pendingCompletion) {
        const minutes = durations[0] || DEFAULT_DURATIONS[0];
        this.setData({
          duration: minutes,
          durationText: `${minutes} 分钟`,
          totalTime: minutes * 60,
          remainingTime: minutes * 60
        });
        this.updateDisplay();
      }
    },

    showTimePicker() { this.setData({ showTimePicker: true, editingDurations: false }); },
    hideTimePicker() { this.setData({ showTimePicker: false }); },
    hideCustomTimePicker() { this.setData({ showCustomTimePicker: false }); },
    toggleDurationEditing() { this.setData({ editingDurations: !this.data.editingDurations }); },

    openCustomTime(action, value = null) {
      this.setData({
        showTimePicker: false,
        showCustomTimePicker: true,
        customTimeAction: action,
        editingDuration: value,
        customTimeTitle: action === 'edit' ? '编辑推荐时长' : action === 'add' ? '添加推荐时长' : '自定义时长',
        customTimeInput: value === null ? '' : String(value),
        isValidCustomTime: value !== null
      });
    },

    addRecommendedDuration() { this.openCustomTime('add'); },
    chooseCustomDuration() { this.openCustomTime('select'); },
    editRecommendedDuration(e) { this.openCustomTime('edit', Number(e.currentTarget.dataset.value)); },
    removeRecommendedDuration(e) {
      const value = Number(e.currentTarget.dataset.value);
      this.saveDurationOptions(this.data.timeOptions.map(item => item.value).filter(item => item !== value));
    },

    moveRecommendedDuration(e) {
      if (!this.data.editingDurations) return;
      const value = Number(e.currentTarget.dataset.value);
      const offset = Number(e.currentTarget.dataset.offset);
      if (offset !== -1 && offset !== 1) return;
      const values = this.data.timeOptions.map(item => item.value);
      const index = values.indexOf(value);
      const nextIndex = index + offset;
      if (index < 0 || nextIndex < 0 || nextIndex >= values.length) return;
      [values[index], values[nextIndex]] = [values[nextIndex], values[index]];
      this.saveDurationOptions(values);
    },

    onCustomTimeInput(e) {
      const value = e.detail.value;
      const minutes = Number(value);
      this.setData({
        customTimeInput: value,
        isValidCustomTime: /^\d+$/.test(value) && Number.isInteger(minutes) && minutes >= 1 && minutes <= 180
      });
    },

    confirmCustomTime() {
      const minutes = Number(this.data.customTimeInput);
      if (!this.data.isValidCustomTime || !Number.isInteger(minutes) || minutes < 1 || minutes > 180) return;
      const action = this.data.customTimeAction;
      if (action === 'add' || action === 'edit') {
        const values = this.data.timeOptions.map(item => item.value);
        const nextValues = action === 'edit'
          ? values.filter(value => value === this.data.editingDuration || value !== minutes)
            .map(value => value === this.data.editingDuration ? minutes : value)
          : [...values, minutes];
        this.saveDurationOptions(nextValues);
        this.setData({ showCustomTimePicker: false, showTimePicker: true, customTimeInput: '' });
        return;
      }
      this.applyDuration(minutes);
    },

    applyDuration(minutes) {
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) return;
      this.stopTimer({ playEndSound: false, reason: 'duration_change' });
      this.setData({
        duration: minutes,
        durationText: `${minutes} 分钟`,
        totalTime: minutes * 60,
        remainingTime: minutes * 60,
        showTimePicker: false,
        showCustomTimePicker: false,
        customTimeInput: ''
      });
      this.updateDisplay();
    },

    selectDuration(e) {
      const value = e.currentTarget.dataset.value;
      if (value === 'custom') return this.chooseCustomDuration();
      if (this.data.editingDurations) return this.editRecommendedDuration(e);
      this.applyDuration(Number(value));
    },

    diagnoseCue(type, details = {}) {
      const cue = details.cue || this.currentSessionSound;
      this.countdownSession.diagnose(type, {
        sessionId: this.endCue && cue === 'end' ? this.endCue.sessionId
          : this.sessionId || this.pendingCompletion && this.pendingCompletion.sessionId,
        cue, ...details
      });
    },

    cuePosition(player = this.audioPlayer) {
      try {
        const position = Math.max(0, Number(player && player.currentTime) || 0,
          Number(player && player.startTime) || 0);
        return Number.isFinite(position) ? Math.min(60, position) : 0;
      } catch (_) { return 0; }
    },

    persistEndCue(status, changes = {}) {
      if (!this.endCue) return;
      this.endCue = { ...this.endCue, ...changes, status, updatedAt: Date.now() };
      const pending = status === 'played' ? null : { ...this.endCue };
      this.timerApp._pendingEndCue = pending;
      if (status === 'played') this.timerApp._endCueAcknowledgedSessionId = this.endCue.sessionId;
      else if (this.timerApp._endCueAcknowledgedSessionId === this.endCue.sessionId) {
        this.timerApp._endCueAcknowledgedSessionId = null;
      }
      this.safeTimerEffect('persist_end_cue', () => wx.setStorageSync(END_CUE_KEY, pending));
      this.safeTimerEffect('render_end_cue', () => this.setData({ endCueStatus: status }));
    },

    clearPendingEndCue() {
      if (this.endCue) this.timerApp._endCueAcknowledgedSessionId = this.endCue.sessionId;
      this.endCue = null;
      this.timerApp._pendingEndCue = null;
      this.safeTimerEffect('clear_end_cue', () => wx.setStorageSync(END_CUE_KEY, null));
      this.safeTimerEffect('render_end_cue', () => this.setData({ endCueStatus: 'idle' }));
    },

    ensurePendingEndCue() {
      const sessionId = this.sessionId || this.pendingCompletion && this.pendingCompletion.sessionId
        || this.endCue && this.endCue.sessionId;
      if (!sessionId) return;
      if (!this.endCue || this.endCue.sessionId !== sessionId || this.endCue.status === 'played') {
        const stored = this.safeTimerEffect('read_end_cue', () => wx.getStorageSync(END_CUE_KEY));
        this.endCue = validEndCue(stored, Date.now()) && stored.sessionId === sessionId
          ? { ...stored } : createPendingEndCue(sessionId, Date.now());
      }
      this.persistEndCue('pending');
    },

    restorePendingEndCue() {
      if (this.endCue) {
        // Retry a previously failed checkpoint/acknowledgment write on foreground return.
        this.persistEndCue(this.endCue.status);
        return;
      }
      // The app-level countdown can enqueue a reminder while there is no Page.
      // A null page cache must not conceal that new persisted intent.
      const stored = wx.getStorageSync(END_CUE_KEY);
      const memory = this.timerApp._pendingEndCue;
      const saved = memory && (!stored || memory.updatedAt >= stored.updatedAt) ? memory : stored;
      if (!saved) return;
      if (saved.sessionId === this.timerApp._endCueAcknowledgedSessionId) {
        wx.setStorageSync(END_CUE_KEY, null);
        return;
      }
      if (!validEndCue(saved, Date.now())) { this.clearPendingEndCue(); return; }
      const state = wx.getStorageSync('timerState');
      if (this.pendingCompletion && this.pendingCompletion.sessionId !== saved.sessionId
        || this.data.isRunning || this.data.isPaused
        || state && (state.isRunning || state.isPaused || state.sessionId !== saved.sessionId)) {
        this.clearPendingEndCue();
        return;
      }
      this.endCue = { ...saved };
      // A process/page disappearing during playback never acknowledged delivery.
      this.persistEndCue(saved.status === 'playing' ? 'pending' : saved.status);
    },

    resumePendingEndCue() {
      const cue = this.endCue;
      if (!cue || cue.status === 'played' || this.data.isRunning || this.data.isPaused) return false;
      if (!this.canPlaySessionAudio()) return true;
      if (this.currentSessionSound === 'end' && !this.audioSuspended) return true;
      if (cue.status === 'failed') {
        if (cue.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) return true;
        this.persistEndCue('pending', { recoveryAttempts: cue.recoveryAttempts + 1 });
      }
      this.playSessionSound('end', { position: cue.position });
      return true;
    },

    replayEndCue() {
      if (this.isUnloaded || this.data.isRunning || this.data.isPaused
        || this.currentSessionSound === 'end' && !this.audioSuspended) return;
      const sessionId = this.endCue && this.endCue.sessionId
        || this.pendingCompletion && this.pendingCompletion.sessionId;
      if (!sessionId) return;
      this.endCue = createPendingEndCue(sessionId, Date.now());
      this.persistEndCue('pending');
      this.playSessionSound('end');
    },

    observeCueProgress(player) {
      if (!this.isCurrentCuePlayable(player) || !this.cueOutputReady || this.currentSessionSound !== 'end') return;
      const position = this.cuePosition(player);
      if (position <= this.cueLastPosition + 0.01) return;
      // Some clients deliver progress without Play; real progress also proves startup.
      if (!this.cueStarted) {
        this.cueStarted = true;
        clearTimeout(this.cueStartTimer);
        this.cueStartTimer = null;
      }
      this.cueLastPosition = position;
      this.cueLastProgressAt = Date.now();
      if (!this.cueProgressReported || Date.now() - this.cueCheckpointAt >= 5000) {
        this.diagnoseCue(this.cueProgressReported ? 'cue_progress' : 'cue_first_progress', { position });
        this.cueProgressReported = true;
        this.cueCheckpointAt = Date.now();
        this.persistEndCue('playing', { position });
      }
    },

    watchCueProgress(player, revision) {
      if (this.currentSessionSound !== 'end' || this.cueProgressTimer) return;
      // Use native position as well as optional events on iOS, Android and HarmonyOS.
      const check = () => {
        this.cueProgressTimer = null;
        if (revision !== this.cueRequestRevision || !this.isCurrentCuePlayable(player)) return;
        this.observeCueProgress(player);
        if (this.cueStarted && Date.now() - this.cueLastProgressAt >= 8000) {
          this.handleSessionSoundFailure(player, { errMsg: 'playback progress stalled' });
          return;
        }
        this.cueProgressTimer = setTimeout(check, 1000);
      };
      this.cueProgressTimer = setTimeout(check, 1000);
    },

    createAudioPlayer() {
      if (this.audioPlayer || this.isUnloaded) return;
      const player = wx.createInnerAudioContext();
      this.audioPlayer = player;
      player.loop = false;
      player.obeyMuteSwitch = false;
      player.volume = 1;

      player.onPlay(() => {
        if (!this.isCurrentCuePlayable(player) || !this.cueOutputReady) return;
        if (!this.cueStarted) this.cueLastProgressAt = Date.now();
        this.cueStarted = true;
        clearTimeout(this.cueStartTimer);
        this.cueStartTimer = null;
        this.diagnoseCue('cue_play', { position: this.cuePosition(player) });
        if (this.currentSessionSound === 'end') this.persistEndCue('playing');
        this.watchCueProgress(player, this.cueRequestRevision);
        console.log('🔔 打坐提示音开始播放:', this.currentSessionSound);
      });

      player.onEnded(() => {
        if (!this.isCurrentCuePlayable(player)) return;
        if (!this.cueStarted) {
          this.handleSessionSoundFailure(player, { errMsg: 'ended before playback started' });
          return;
        }
        this.handleSessionSoundEnded();
      });
      player.onError((err) => {
        this.handleSessionSoundFailure(player, err);
      });
      // Optional native callbacks supplement polling; older clients may omit or reject them.
      for (const [name, callback] of [
        ['onTimeUpdate', () => this.observeCueProgress(player)],
        ['onWaiting', () => {
          if (this.isCurrentCuePlayable(player)) this.diagnoseCue('cue_waiting');
        }],
        ['onPause', () => this.handleSessionSoundFailure(player, { errMsg: 'unexpected native pause' })],
        ['onStop', () => this.handleSessionSoundFailure(player, { errMsg: 'unexpected native stop' })]
      ]) {
        if (typeof player[name] === 'function') this.safeTimerEffect('cue_event', () => player[name](callback));
      }
      if (typeof player.onCanplay === 'function') this.safeTimerEffect('cue_event', () => player.onCanplay(() => {
        // 某些真机会吞掉解码完成前的第一次 play；就绪后最多补一次。
        if (!this.isCurrentCuePlayable(player) || !this.cueOutputReady
          || this.cueStarted || this.cueCanplayRetried) return;
        this.cueCanplayRetried = true;
        try { player.play(); }
        catch (error) { this.handleSessionSoundFailure(player, error); }
      }));
    },

    isCurrentCuePlayable(player) {
      return this.audioPlayer === player && !!this.currentSessionSound
        && !this.audioSuspended && this.canPlaySessionAudio()
        && (!this.data.isPaused || this.currentSessionSound === 'end');
    },

    cancelCuePlaybackWait() {
      this.cueRequestRevision += 1;
      clearTimeout(this.cueOptionsTimer);
      clearTimeout(this.cueStartTimer);
      clearTimeout(this.cueProgressTimer);
      this.cueOptionsTimer = null;
      this.cueStartTimer = null;
      this.cueProgressTimer = null;
      this.cueOutputReady = false;
    },

    requestCuePlayback() {
      const player = this.audioPlayer;
      this.cancelCuePlaybackWait();
      const revision = this.cueRequestRevision;
      this.cueStarted = false;
      this.cueCanplayRetried = false;
      let settled = false;
      const play = (status) => {
        if (settled) return;
        settled = true;
        if (revision !== this.cueRequestRevision || !this.isCurrentCuePlayable(player)) return;
        clearTimeout(this.cueOptionsTimer);
        this.cueOptionsTimer = null;
        this.diagnoseCue('cue_audio_options', { status });
        this.cueOutputReady = true;
        this.cueLastPosition = this.cuePosition(player);
        this.cueLastProgressAt = Date.now();
        this.cueProgressReported = false;
        this.cueCheckpointAt = Date.now();
        // 只检查是否启动，不用短超时截断完整铃声；失败最多重建一次。
        this.cueStartTimer = setTimeout(() => {
          this.cueStartTimer = null;
          if (revision === this.cueRequestRevision && !this.cueStarted) {
            this.handleSessionSoundFailure(player, { errMsg: 'playback start timeout' });
          }
        }, 10000);
        this.diagnoseCue('cue_play_request', { position: this.cueLastPosition });
        this.watchCueProgress(player, revision);
        try { player.play(); }
        catch (error) { this.handleSessionSoundFailure(player, error); }
      };
      // 新基础库忽略实例上的 obeyMuteSwitch；长时间静坐和系统中断后重设全局选项。
      if (typeof wx.setInnerAudioOption !== 'function') { play('unsupported'); return; }
      this.cueOptionsTimer = setTimeout(() => play('timeout'), 1000);
      try {
        wx.setInnerAudioOption({
          obeyMuteSwitch: false, speakerOn: true,
          success: () => play('ready'), fail: () => play('failed')
        });
      } catch (error) { play('failed'); }
    },

    handleSessionSoundFailure(player, error = {}) {
      if (!this.isCurrentCuePlayable(player)) return;
      error = error || {};
      const type = this.currentSessionSound;
      const retry = this.cueRetry || 0;
      this.diagnoseCue('cue_error', {
        cue: type, retry, code: error.errCode,
        message: String(error.errMsg || error.message || error).slice(0, 160)
      });
      let position = this.cuePosition(player);
      // An exhausted/invalid resume offset must not turn a retry into an empty clip.
      try {
        const duration = Number(player && player.duration);
        if (Number.isFinite(duration) && duration > 0 && position >= duration - 0.2) position = 0;
      } catch (_) { /* Native properties may be unavailable during failure. */ }
      if (type === 'end') this.persistEndCue('pending', { position });
      if (retry < 1) {
        this.playSessionSound(type, { position, retry: retry + 1 });
        return;
      }
      // 先撤销当前铃声，防止 stop() 同步派发 Error 时再次进入失败处理。
      if (type === 'end') {
        this.cancelCuePlaybackWait();
        this.currentSessionSound = null;
        this.deferredSessionSound = null;
        this.safeTimerEffect('clear_interrupted_audio', () => this.clearInterruptedAudio());
        this.persistEndCue('failed', { position });
      } else this.handleSessionSoundEnded();
      this.safeTimerEffect('failed_cue_stop', () => { if (player) player.stop(); });
      this.safeTimerEffect('cue_failure_notice', () => wx.showToast({
        title: type === 'end' ? '静坐已结束，铃声播放失败' : '起坐铃声播放失败，计时继续', icon: 'none'
      }));
      if (type === 'end') {
        const fallback = () => {
          if (typeof wx.vibrateLong === 'function') this.safeTimerEffect('cue_failure_vibrate', () => wx.vibrateLong({ fail() {} }));
        };
        try {
          if (typeof wx.vibrateShort === 'function') wx.vibrateShort({ type: 'heavy', fail: fallback });
          else fallback();
        }
        catch (_) { fallback(); }
      }
    },

    canPlaySessionAudio() {
      // 保留旧版站内跳转时铃声继续播完的行为；只有系统抢占/退后台暂停。
      return !this.isUnloaded && !this.isAppHidden
        && this.timerApp._timerForeground !== false && !this.timerApp._timerAudioInterrupted;
    },

    // 仍使用旧版播放器。系统抢占只暂停声音，不改变静坐时间戳。
    suspendSessionAudio() {
      if (this.isUnloaded) return;
      if (!this.audioSuspended) {
        if (this.startSoundTimer !== null) {
          clearTimeout(this.startSoundTimer);
          this.startSoundTimer = null;
          this.startSoundRemaining = Math.max(0,
            this.startSoundRemaining - Math.max(0, Date.now() - this.startSoundScheduledAt));
        }
        this.audioSuspendedAt = Date.now();
      }
      this.audioSuspended = true;
      this.cancelCuePlaybackWait();
      if (this.currentSessionSound === 'end') this.persistEndCue('pending', { position: this.cuePosition() });
      this._interruptionTracked = true;
      this._resumeGuide = this._resumeGuide || this._guidePlaying === true;
      if (this.audioPlayer && this.currentSessionSound) this.audioPlayer.pause();
      this.pauseBackgroundMusic();
      this.saveInterruptedAudio();
    },

    saveInterruptedAudio() {
      if (!this._interruptionTracked) return;
      const sessionId = this.sessionId || this.pendingCompletion && this.pendingCompletion.sessionId;
      if (!sessionId) return;
      const position = player => Math.max(0, Number(player && player.currentTime) || 0,
        Number(player && player.startTime) || 0);
      const state = {
        sessionId, backgroundMusic: this.data.backgroundMusic,
        startSoundRemaining: this.startSoundRemaining,
        sound: this.deferredSessionSound || this.currentSessionSound,
        soundPosition: this.deferredSessionSound ? this._resumeCuePosition || 0 : position(this.audioPlayer),
        guidePosition: position(this.backgroundMusicPlayer),
        resumeGuide: !!this._resumeGuide || this._guidePlaying === true,
        capturedAt: this.audioSuspended ? this.audioSuspendedAt : Date.now(),
        isPaused: !!this.data.isPaused
      };
      this.timerApp._interruptedAudio = state;
      wx.setStorageSync(INTERRUPTED_AUDIO_KEY, state);
    },

    restoreInterruptedAudio() {
      const saved = this.timerApp._interruptedAudio || wx.getStorageSync(INTERRUPTED_AUDIO_KEY);
      const sessionId = this.sessionId || this.pendingCompletion && this.pendingCompletion.sessionId;
      if (!saved || saved.sessionId !== sessionId) return;
      // A durable end reminder supersedes a stale opening/guide interruption snapshot.
      if (this.endCue && saved.sound !== 'end') return;
      if (![null, 'start', 'end'].includes(saved.sound) || !Number.isFinite(saved.capturedAt)
        || !Number.isFinite(saved.soundPosition) || saved.soundPosition < 0
        || !Number.isFinite(saved.guidePosition) || saved.guidePosition < 0
        || saved.startSoundRemaining !== null && (!Number.isFinite(saved.startSoundRemaining)
          || saved.startSoundRemaining < 0 || saved.startSoundRemaining > 5000)) return;
      this._interruptionTracked = true;
      this.audioSuspended = true;
      this.audioSuspendedAt = saved.capturedAt;
      this.startSoundRemaining = saved.startSoundRemaining;
      this.deferredSessionSound = saved.sound;
      this._resumeCuePosition = saved.soundPosition;
      this._guideResumePosition = saved.guidePosition;
      this._resumeGuide = saved.resumeGuide === true;
      if (['none', 'default'].includes(saved.backgroundMusic)) {
        this.setData({ backgroundMusic: saved.backgroundMusic,
          musicText: saved.backgroundMusic === 'default' ? '引导音频' : '无音乐' });
      }
    },

    clearInterruptedAudio() {
      this._interruptionTracked = false;
      this.audioSuspended = false;
      this.deferredSessionSound = null;
      this._resumeCuePosition = 0;
      this._guideResumePosition = 0;
      this._resumeGuide = false;
      this.timerApp._interruptedAudio = null;
      wx.setStorageSync(INTERRUPTED_AUDIO_KEY, null);
    },

    resumeInterruptedAudio() {
      this.safeTimerEffect('restore_end_cue', () => this.restorePendingEndCue());
      if (this.resumePendingEndCue()) return;
      if (!this.canPlaySessionAudio() || !this.audioSuspended) return;
      // 手动暂停保持暂停；自然到时的收坐提示不受运行标志影响。
      if (this.data.isPaused && this.deferredSessionSound !== 'end') return;
      if (this.startSoundRemaining !== null && !this.data.isPaused) {
        this.startSoundRemaining = Math.max(0,
          this.startSoundRemaining - Math.max(0, Date.now() - this.audioSuspendedAt));
      }
      this.audioSuspended = false;
      if (this.deferredSessionSound) {
        const sound = this.deferredSessionSound;
        const position = this._resumeCuePosition || 0;
        this.deferredSessionSound = null;
        this._resumeCuePosition = 0;
        this.playSessionSound(sound, { position });
      } else if (this.currentSessionSound && this.audioPlayer) {
        this.requestCuePlayback();
      } else if (this.startSoundRemaining !== null && this.data.isRunning) {
        this.scheduleStartSound(this.startSoundRemaining);
      } else if (this._resumeGuide && this.data.isRunning) {
        this.playBackgroundMusic();
      }
      this.saveInterruptedAudio();
    },

    destroyAudioPlayer() {
      this.stopSessionSound();
      const player = this.audioPlayer;
      this.audioPlayer = null;
      if (player) player.destroy();
    },

    // 开始后留出 5 秒准备时间；暂停时保留剩余等待时间。
    scheduleStartSound(delay = 5000) {
      this.startSoundRemaining = delay;
      this.startSoundScheduledAt = Date.now();
      if (!this.canPlaySessionAudio()) {
        this.audioSuspended = true;
        this.audioSuspendedAt = Date.now();
        this._interruptionTracked = true;
        this.saveInterruptedAudio();
        return;
      }
      this.audioSuspended = false;
      this.startSoundTimer = setTimeout(() => {
        this.startSoundTimer = null;
        this.startSoundRemaining = null;
        if (this.data.isRunning && !this.isUnloaded) {
          this.safeTimerEffect('start_cue', () => this.playSessionSound('start'));
        }
      }, delay);
    },

    playSessionSound(type, { position = 0, retry = 0 } = {}) {
      if (this.isUnloaded) return;
      if (type === 'end') this.ensurePendingEndCue();
      this.stopSessionSound();
      if (!this.canPlaySessionAudio()) {
        this.deferredSessionSound = type;
        this.audioSuspended = true;
        this.audioSuspendedAt = Date.now();
        this._resumeCuePosition = position;
        this._interruptionTracked = true;
        if (type === 'end') this.persistEndCue('pending', { position });
        this.diagnoseCue('cue_deferred', { cue: type, appHidden: this.isAppHidden,
          foreground: this.timerApp._timerForeground, interrupted: this.timerApp._timerAudioInterrupted });
        this.saveInterruptedAudio();
        return;
      }
      this.audioSuspended = false;
      this.deferredSessionSound = null;
      this.currentSessionSound = type;
      this.cueRetry = retry;
      this.cueStarted = false;
      // 每段铃声独占实例，旧音源的迟到回调不能清掉收坐状态。
      if (this.audioPlayer && (this.audioPlayer.src || retry > 0)) {
        const oldPlayer = this.audioPlayer;
        this.audioPlayer = null;
        this.safeTimerEffect('release_cue', () => oldPlayer.destroy());
      }
      try {
        if (!this.audioPlayer) this.createAudioPlayer();
        const player = this.audioPlayer;
        player.startTime = position;
        player.src = type === 'start' ? '/modules/timer/audio/起坐.mp3' : '/modules/timer/audio/收坐.mp3';
        // 设置音源也可能同步触发 Error 并重建；旧调用不能再次播放新实例。
        if (this.audioPlayer === player && this.currentSessionSound === type) this.requestCuePlayback();
      } catch (error) { this.handleSessionSoundFailure(this.audioPlayer, error); }
      this.saveInterruptedAudio();
    },

    stopSessionSound() {
      this.cancelCuePlaybackWait();
      if (this.startSoundTimer !== null) {
        clearTimeout(this.startSoundTimer);
        this.startSoundTimer = null;
      }
      this.startSoundRemaining = null;
      this.currentSessionSound = null;
      this.deferredSessionSound = null;
      if (this.audioPlayer) this.safeTimerEffect('stop_native_cue', () => this.audioPlayer.stop());
    },

    handleSessionSoundEnded() {
      this.cancelCuePlaybackWait();
      const wasStartSound = this.currentSessionSound === 'start';
      if (this.currentSessionSound === 'end') {
        this.diagnoseCue('cue_ended', { position: this.cuePosition() });
        this.persistEndCue('played', { position: this.cuePosition() });
      }
      this.currentSessionSound = null;
      // 起坐播完后才接着播放引导，避免两段音频同时播放。
      if (wasStartSound && this.data.isRunning && !this.isUnloaded) {
        this.safeTimerEffect('start_guide', () => this.playBackgroundMusic());
      }
      this.safeTimerEffect('save_interrupted_audio', () => this.saveInterruptedAudio());
    },

    showMusicPicker() { this.setData({ showMusicPicker: true }); },
    hideMusicPicker() { this.setData({ showMusicPicker: false }); },

    selectMusic(e) {
      const value = e.currentTarget.dataset.value;
      const option = this.data.musicOptions.find(opt => opt.value === value);
      if (option) {
        this.setData({
          backgroundMusic: value,
          musicText: option.text,
          showMusicPicker: false
        });
      }
    },

    playBackgroundMusic() {
      if (this.startSoundRemaining !== null || this.currentSessionSound === 'start') return;
      if (!this.canPlaySessionAudio()) {
        this._resumeGuide = true;
        this.audioSuspended = true;
        this.audioSuspendedAt = Date.now();
        this._interruptionTracked = true;
        this.saveInterruptedAudio();
        return;
      }
      if (this.data.backgroundMusic === 'default' && this.data.defaultMusicUrl) {
        console.log('🎵 开始播放背景音乐，URL:', this.data.defaultMusicUrl);

        if (!this.backgroundMusicPlayer) {
          this.backgroundMusicPlayer = wx.createInnerAudioContext();
          this.backgroundMusicPlayer.startTime = this._guideResumePosition || 0;
          this._guideResumePosition = 0;
          this.backgroundMusicPlayer.src = this.data.defaultMusicUrl;
          this.backgroundMusicPlayer.loop = false; // 引导音频不循环播放
          this.backgroundMusicPlayer.obeyMuteSwitch = false;

          // 添加后台音频播放支持
          this.backgroundMusicPlayer.onPlay(() => {
            this._guidePlaying = true;
            console.log('✅ 背景音乐开始播放（支持后台）');
          });
          this.backgroundMusicPlayer.onEnded(() => {
            this._guidePlaying = false;
            this._resumeGuide = false;
            this.safeTimerEffect('save_interrupted_audio', () => this.saveInterruptedAudio());
          });
          this.backgroundMusicPlayer.onError((err) => {
            this.countdownSession.diagnose('guide_error', { code: err.errCode });
            console.error('❌ 背景音乐播放失败:', err);
            console.error('错误详情:', {
              errCode: err.errCode,
              errMsg: err.errMsg
            });
          });
          this.backgroundMusicPlayer.onWaiting(() => {
            console.log('⏳ 背景音乐正在缓冲');
          });
          this.backgroundMusicPlayer.onCanplay(() => {
            console.log('🎶 背景音乐可以播放了');
          });
        }

        // 确保音频播放器存在再尝试播放
        if (this.backgroundMusicPlayer) {
          this.audioSuspended = false;
          this._resumeGuide = false;
          this._guidePlaying = true;
          this.backgroundMusicPlayer.play();
          console.log('🎵 已调用play()方法（支持后台）');
        } else {
          console.error('❌ 背景音乐播放器未创建');
        }
      } else {
        console.log('🎵 背景音乐设置:', {
          backgroundMusic: this.data.backgroundMusic,
          defaultMusicUrl: this.data.defaultMusicUrl ? '已设置' : '未设置'
        });
      }
    },

    pauseBackgroundMusic() {
      if (this.backgroundMusicPlayer) {
        this.backgroundMusicPlayer.pause();
      }
      this._guidePlaying = false;
    },

    stopBackgroundMusic() {
      if (this.backgroundMusicPlayer) {
        this.backgroundMusicPlayer.stop();
      }
      this._guidePlaying = false;
      this._resumeGuide = false;
    },

    // 原有的云存储音频获取功能（保持原样）
    getBackgroundMusicUrl() {
      wx.cloud.init({ env: 'cloud1-2g2rbxbu2c126d4a' });
      wx.cloud.getTempFileURL({
        fileList: [{ fileID: this.data.defaultMusicFileID }],
        success: urlRes => {
          if (urlRes.fileList && urlRes.fileList[0] && urlRes.fileList[0].tempFileURL) {
            this.setData({ defaultMusicUrl: urlRes.fileList[0].tempFileURL });
            console.log('✅ 获取背景音乐URL成功');
          } else {
            console.warn('❌ 临时URL为空，使用备选方案');
            this.useFallbackAudio();
          }
        },
        fail: err => {
          console.error('❌ 获取背景音乐URL失败:', err);
          this.useFallbackAudio();
        }
      });
    },

    useFallbackAudio() {
      this.setData({ defaultMusicUrl: '/audio/30mins.MP3' });
    },

    checkCloudFileExists() {
      wx.cloud.init({ env: 'cloud1-2g2rbxbu2c126d4a' });
      wx.cloud.getTempFileURL({
        fileList: [{ fileID: this.data.defaultMusicFileID }],
        success: (res) => {
          console.log('云存储文件检查结果:', res);
        },
        fail: (err) => {
          console.error('❌ 云存储文件检查失败:', err);
        }
      });
    },

    onShareAppMessage() {
      return {};
    }
  };
}

module.exports = { createPage };
