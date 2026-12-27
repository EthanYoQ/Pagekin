## kbuse-scenarios.mjs 的场景（写章分道查知识库创作资料、预算裁剪与查资料失败降级，#1312）

场景在 `scripts/redesign/kbuse-scenarios.mjs`。`real-*` 为真实模型场景，运行时带 `--real-model`。

| 名称 | 检查 | 截图停在 | 对应 |
|---|---|---|---|
| `kbuse-tight`、`kbuse-tight-whole` | 小上下文窗口（9500 tokens）写第 9 章：材料预算塞不下全部定稿与无关资料时，相关的创作资料《雾钟来历.txt》仍进入提示词与材料收据 `included`，超额项以 `budget` 记入 `omitted` | 运行侧页 | #1312 |
| `real-kbuse-tight` | 真实模型小上下文窗口（10700 tokens）写第 13 章，要设环境变量 `EDITOR_CONTEXT_BOOK` 指向本机 12 章定稿夹具书 JSON：核对相关创作资料入选材料收据且写出的正文不混入 10 份无关资料词条 | 第 13 章正文 | #1312 |
| `real-kbuse-whole`、`real-kbuse-origin` | 真实模型写第 4 章，混入《雾钟来历.txt》与 10 份跨题材无关资料：核对正文不泄漏无关资料特征词，蓝图点名钟舌来历时正文采用船钉设定 | 第 4 章正文 | #1312 |
| `kbuse-a-short`、`kbuse-a-long`、`kbuse-c-short`、`kbuse-c-long`、`kbuse-words-crowd`、`kbuse-whole`、`kbuse-vector-crowd` | 假模型在第 5 章或第 9 章、短/长关键事件、20 份同题材街巷干扰或 10 份跨题材干扰、字词检索与嵌入向量检索下写章：核对目标创作资料均进入写章提示词 | 运行侧页 | #1312 |
| `kbuse-import-midway` | 写第 5 章请求卡在假模型门上期间向知识库新导入《修炼体系.txt》：当次写章完成且原命中的《雾隐渡设定.txt》在提示词中 | 运行侧页 | #1312 |
| `kbuse-unavailable` | 写坏 `.ai-novel/vectors.json` 后写第 5 章：写章照常完成，运行侧页步骤备注在中、英、日三语下显示「这次没查成资料，照常继续」（`kbuse-unavailable-*`） | 日文运行侧页 | #1312 |
