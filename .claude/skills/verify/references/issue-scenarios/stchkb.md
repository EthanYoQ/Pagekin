## stchkb-scenarios.mjs 的场景（单章定稿后自动检查后续蓝图状态冲突、预检联动与外观开关，#1346）

场景在 `scripts/redesign/stchkb-scenarios.mjs`。`real-*` 为真实模型场景，运行时带 `--real-model`。

| 名称 | 检查 | 截图停在 | 对应 |
|---|---|---|---|
| `stchkb-state-check` | 第 3 章写明父亲的海图烧毁并定稿，后台自动触发 `blueprint-state-check`：第 4 章蓝图展示「和第 3 章定稿后的状态对不上」与原文依据（`stchkb-blueprint`），点「写第 4 章」在写作前预检弹层同步展示该冲突（`stchkb-preflight`），点「这是有意安排」隐藏提醒并可「撤销」恢复；最后在「设置 → 外观」核对「定稿后自动检查后面的蓝图」开关默认开启并可关闭（`stchkb-settings`） | 设置的外观页 | #1346 |
| `real-stchkb-check` | 真实模型下定稿第 3 章（林岚右腿骨折卧床），等待后台 `blueprint-state-check` 落库后打开第 4 章蓝图，核对检出第 4 章翻越礁石追击的状态冲突提示与耗时 | 第 4 章蓝图 | #1346 |
| `real-stchkb-trunc`、`real-stchkb-length` | 真实模型下分别以常规思考预算与 128 tokens 紧输出上限运行定稿后 `blueprint-state-check`，核对截断或上限不足时不弹报错提示、尝试收据与调用日志完整落库 | 第 4 章蓝图 | #1346 |
