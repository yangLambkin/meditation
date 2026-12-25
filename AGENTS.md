# AGENTS.md

本文件供在本仓库工作的编码助手参考。项目简介、目录与文档索引见 [README](README.md)，更细的开发约定见 [CODEBUDDY.md](CODEBUDDY.md)。

## 分支与提交

- 所有修改都直接在主干 `main` 上进行，不要新建功能分支、`codex/*` 分支或 worktree。
- 开始修改前先 `git fetch` 并确认 `main` 与 `origin/main` 同步；如有落后，先 `git pull --rebase`。
- 完成修改并通过相关测试后，直接提交到 `main` 并 `git push origin main`。
- 提交信息沿用现有风格：`feat: …`、`fix: …`、`chore: …`、`docs: …`。
- 不要提交 `node_modules/`、`.DS_Store`、`/sourcemap.zip` 等已忽略产物。

## 项目概览

- 「静坐觉察」微信原生小程序，CommonJS；后端为微信云函数与 bijing-data OpenAPI。
- 小程序入口 `miniprogram/`，云函数 `cloudfunctions/`（每个目录独立部署，不能依赖部署目录外文件）。
- `shared/` 为云函数共用逻辑源文件，部署目录保留副本；`shared/maintenanceAuth.js`、`shared/syncCoverage.js` 修改后须同步到各云函数副本，一致性由测试检查。
- 小程序 npm 依赖统一放在根 `package.json`（目前为 `lunar-javascript`），依赖变更后需在开发者工具「构建 npm」；云函数各自管理依赖。

## 命令

```sh
npm ci                     # 安装依赖
npm test                   # 运行全部 tests/*.test.js
npm run test:timer         # 计时
npm run test:home-checkin  # 首页静坐记录
npm run test:team          # 团队
npm run test:bijing-sync   # bijing 同步
npm run test:admin         # 管理与运维授权
```

其他专项测试见 `package.json`。本地测试通过不代表已部署或完成真机、真实云环境验收；界面、音频与后台中断行为需微信开发者工具和真机验证。

## 代码风格

- 沿用各文件已有的缩进与分号风格，不做无关的格式化改动。
- 用户可见文案使用简体中文。
- 数据库集合字段沿用现有命名，勿批量统一 camelCase/snake_case。
- 修改行为时同步补充或更新 `tests/` 中的回归测试。

## 关键约束（摘要，详见 CODEBUDDY.md）

- **非必要不改云函数**：优先在小程序端或复用现有接口实现需求，非必要不修改 `cloudfunctions/` 及其共用逻辑，避免额外云端部署与线上兼容风险；确需修改时先说明原因。
- 静坐记录先成功保存本机，再异步上传；持久化失败不得报成功或触发上传。待上传、已忽略和仅本机记录不能当作可删除缓存。
- `localUserId` 是本机存储命名空间，微信 `openid` 是云端身份；异步结果提交前核对当前 revision 和账号，避免跨账号覆盖。
- 云端确认真实 `recordId` 后才标记已上传；超时不代表云端没有写入。
- `getAllRecords` 成功结果是完整快照，不能用分页或增量替代。
- 静坐业务日按北京时间 02:00 划分（`utils/dateUtil.js`）；功课分日由 `utils/practiceDay.js` 处理。
- 不能把 `wx.cloud.callFunction` 的 success 回调当作业务成功，须检查业务结果。
- 冥想云接口优先使用 `utils/cloudApi.js`；团队通过 `teamGateway.js` 路由；功课、data 团队和热力图使用 OpenAPI。
- 计时按时间戳计算时长，不按定时回调次数累计；倒计时会话由 `app.js` 持有。

## 运维与安全

- 运维脚本默认只读或预览，需显式目标与环境；`MAINTENANCE_INVOKER` 是经过验证的调用适配器，开发者工具 CLI 登录不等于运维授权。
- 未经用户明确授权，不要执行清理、迁移、云函数部署或任何生产环境远端写入。详见 [maintenance-access.md](docs/maintenance-access.md)。
