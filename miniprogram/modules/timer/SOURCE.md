# 历史实现来源

> 当前应用使用 `../timer-v307/` 与 `pages/timer/` 中恢复的 V3.0.7 计时实现。本目录保留原有代码及工作中修改，未接入当前计时页面；以下内容描述本目录的历史实现。


基线提交：`85fc7c50a21bf0398303d5ed0d8c122ed2ca3956`（V3.0.7），为 V3.0.8 提交的直接父提交。以版本边界为准。

| 当前文件 | 历史来源 |
| --- | --- |
| `definition.js` | `miniprogram/pages/timer/timer.js`，改为注入 API 和运行时的页面工厂 |
| `view.wxml / view.wxss` | `miniprogram/pages/timer/timer.wxml / timer.wxss` |
| `countdownSession.js` | `miniprogram/utils/countdownSession.js` |
| `screenBrightness.js` | `miniprogram/utils/screenBrightness.js` |
| `audio/起坐.mp3`、`audio/收坐.mp3` | `miniprogram/audio/` 同名文件，字节未变 |

模块化适配包括引用路径、普通页面安全区以及应用生命周期转发。系统中断适配包括中断状态持久化、同一计时恢复、离页正计时交接、音频暂停和恢复，以及相应的事件顺序/重入保护。无多实现切换或新式提醒设置。

2026-11-08 根据「开始后未调暗、倒计时结束无铃声」反馈修复：调暗延时由历史基线的 60 秒改回现行预期的 10 秒；亮度 API 同步异常释放忙碌状态；每段铃声使用独立实例，播放前重设全局音频选项，增加启动检测及一次失败重建。保留原固定音频资源，具体行为与测试见 [README.md](README.md)。

2026-11-09 加固三端结束音：新增 `endCue.js` 保存独立待提醒状态；结束音增加进度停滞检测、有限前台补播、冷恢复和主动重播入口。记录保存不再等同于声音交付，播完才确认；保留原音频字节与单一计时模块，使用微信原生接口的能力检测适配 iOS、Android、HarmonyOS。具体恢复预算、有效期和真机验收边界见 [README.md](README.md)。

资源 SHA-256：

- 起坐：`990157e813e1ac6601770a37e0a583fc524731386411a8787100c3fa27493d0d`
- 收坐：`ef69dc857819f081cf636ff309a4d13edf64f216b8d2da05613d0c6e2d33c289`

原版保留的规则：开始后 5 秒起坐，起坐播放结束才接引导；手动暂停排除暂停时长；不足 1 分钟不记录；普通冷启动在最后检查点结算；完成记录先存本机，心得审核和日签出口共用保存锁；最长静坐 24 小时。
