## kbrebuild-scenarios.mjs 的场景（检索向量索引后台重建进度、限流等待、停止与续建，#1312）

场景在 `scripts/redesign/kbrebuild-scenarios.mjs`，用夹具模型。

| 名称 | 检查 | 截图停在 | 对应 |
|---|---|---|---|
| `kbrebuild-zh`、`kbrebuild-en`、`kbrebuild-ja` | 换检索模型后在「设置 → 检索模型」点「检查并重建向量索引」显示已完成段数与剩余时间（`kbrebuild-*-settings`），回作品显示顶栏重建胶囊与 429 限额等待（`kbrebuild-*-capsule`、`kbrebuild-*-waiting`），同时写第 5 章时运行侧页并列两张运行卡并可单独停止重建（`kbrebuild-*-sheet`、`kbrebuild-*-stopped`），回设置点「继续重建」只补剩余未建向量段，且 1280/1200/1100/1024 窄视口下胶囊不溢出 | 恢复 1440 视口后的检索模型页 | #1312 |
| `kbrebuild-killed` | 重建向量索引中途补入新资料并在落盘部分进度后强杀进程：重开应用不自动偷跑请求，回「设置 → 检索模型」显示「继续重建」（`kbrebuild-killed-resume`），点击后只请求剩余未建段直至 `vectorlessCount` 归零 | 重建完成后的检索模型页 | #1312 |
