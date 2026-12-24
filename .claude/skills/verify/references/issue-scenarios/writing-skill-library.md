## writing-skill-library-scenarios.mjs 的场景（写作 Skill 拖拽上传、双作用域安装、全文查看与在线派生编辑器，#1447 / #1408 / #1398）

场景在 `scripts/redesign/writing-skill-library-scenarios.mjs`。

| 名称 | 检查 | 截图停在 | 对应 |
|---|---|---|---|
| `writing-skill-library` | 打开「设置 → 写作 Skills」核对 8 个内置 Skill（含 `AI 写作痕迹审阅` 与 `自然语言润色` v1.1.0）；真实跨隔离世界拖入中文单文件 Skill 并切换至「当前作品」作用域（`writing-skill-library-upload`），确认安装并绑定阶段；打开 `AI 写作痕迹审阅` 只读全文查看弹窗核对大小与 8 类规则正文（`writing-skill-library-viewer`）；点「复制并编辑…」进入在线编辑器核对派生名称与实时 UTF-8 字节计数（`writing-skill-library-editor`），保存至全局库并校验 683 窄宽无溢出与双主题对比度 | 阶段绑定与 10 项 Skill 库列表 | #1447、#1408、#1398 |
