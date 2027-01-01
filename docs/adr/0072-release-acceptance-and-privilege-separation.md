# ADR-0072 发布独立验收、权限隔离与非技术发布决策卡（已废止）

日期：2026-12-31（2027-01-01 废止），关联 `#1639`。

## 废止说明（2027-01-01）

该决定已按维护者“提升开发质量、绝不给用户增加手工负担”原则正式废止并拆除：

1. **发版死锁与负担过大**：原方案在 `cross-platform-runtime-artifact-promotion.yml` 强制要求传入 `acceptance_run_id` / `acceptance_artifact_id`，并在 `publish` 作业与本机钩子中叠加 `environment: production` 人工审批与本地命令拦截，导致正常的桌面端版本推送、云端资格构建与发布流程被卡死，反而迫使维护者手工执行命令行操作。
2. **替代方案**：
   - 恢复 `cross-platform-runtime-artifact-promotion.yml`、`append-linux-release.yml` 与三平台资格构建工作流（`windows-cloud-build-test.yml`、`macos-arm64-cloud-build.yml`、`macos-x64-cloud-build.yml`）至无死锁可正常触发的既定版本；移除 `.github/workflows/release-acceptance.yml`、`.release/acceptance-policy.json` 与 `.release/scripts/verify-pagekin-acceptance*.mjs`。
   - 质量保障全部由零用户负担的后台自动机制承担：产品行为契约（`contracts/product/`）、改动规模自动拆分检查（`scripts/quality/check-change-scope.mjs`）、统一构建与实机证据校验（`scripts/evidence/`）、CI 自动化测试、跨模型代码审查与完工/发版前零上下文独立核查。
   - 共享推广脚本 `.release/scripts/github-desktop-promotion.mjs` 维持原样，继续负责三平台冻结 SHA 与安装包一致性核验。

---

## 原决定存档（已废止）

此前桌面端正式发布流程虽然已通过共享脚本 `.release/scripts/github-desktop-promotion.mjs` 校验三平台资格产物与读回状态，但仍存在三处结构性边界缺口：

1. 正式推广工作流 `cross-platform-runtime-artifact-promotion.yml` 与附加 Linux 安装包工作流 `append-linux-release.yml` 的 `publish` 作业尚未绑定受保护的 GitHub `production` 环境审批门禁，任何可触发工作流的开发身份一旦传入参数即可直接写入 GitHub Release。
2. 独立发布验收与三平台资格推广之间缺少机器强制的 SHA 绑定、验收裁决核验与安装包摘要二次复核，存在更换冻结提交或替换安装包后复用旧验收结论的风险。
3. 维护者定位为非技术产品决策者与最终发布授权人，审批发布时不应面对技术日志或源码细节，而应只看统一结构的六字段非技术发布决策卡。

## 决定

### 1. 划清四层权限边界（开发 / 普通 CI / 独立验收 / 受保护发布）

- **资格构建工作流**（`windows-cloud-build-test.yml`、`macos-arm64-cloud-build.yml`、`macos-x64-cloud-build.yml`、`linux-x64-cloud-build.yml`）一律维持最小只读权限（`contents: read`），严禁持有 `contents: write`、访问生产密钥或写入 GitHub Release。
- **独立发布验收工作流**（`.github/workflows/release-acceptance.yml`）支持 `workflow_dispatch` 与 `workflow_call`，仅持有只读权限（`contents: read`、`actions: read`），对冻结提交运行产品行为契约、统一证据校验测试、书童验收适配测试与证据包核验，产出与目标 SHA 强绑定的 `release-acceptance-<sha>` 产物及六字段中文决策卡，绝不修改任何分支或 Release。
- **受保护发布作业**（`cross-platform-runtime-artifact-promotion.yml` 与 `append-linux-release.yml` 的 `publish` 作业）一律声明 `environment: production` 与显式 `contents: write`，顶层工作流保持 `permissions: {}`，并且仅从默认分支检出受信任发布代码（校验 `GITHUB_REF == refs/heads/$DEFAULT_BRANCH`），严禁在 `publish` 中重新构建安装包或执行任意候选分支脚本。

### 2. 保持共享推广脚本无项目定制，通过书童独立适配器承接业务验收

- 公共基础设施 `.release/scripts/github-desktop-promotion.mjs` 保持 100% 原样，不混入书童专属验收规则。
- 新增声明式策略 `.release/acceptance-policy.json` 与独立适配器 `.release/scripts/verify-pagekin-acceptance.mjs`，按 `0 = PASS`、`1 = FAIL`、`2 = UNVERIFIED` 的 fail-closed 退出码强制校验：
  - 目标冻结 SHA 与独立验收记录、推广计划及全部三平台（`windows`、`macos-arm64`、`macos-x64`）资格运行一致；
  - 独立验收裁决严格为 `PASS`（`FAIL`、`UNVERIFIED` 或缺失均阻断）；
  - 未解决发布阻断 / P0 故障数为 0，`forcedClose === 0`、`residualProcesses === 0`、`externalWrites === 0`，且 `externalRequests` 仅允许 `CLEAR`（`DETECTED` 或 `UNKNOWN` 一律阻断）；
  - 全部待推广资产的 SHA-256 摘要非空且与磁盘实测字节、验收记录完全一致，拒绝一切绕过参数。
- `cross-platform-runtime-artifact-promotion.yml` 在 `plan-and-verify` 阶段调用 `.release/scripts/verify-pagekin-acceptance.mjs` 校验独立验收产物与待推广字节并输出决策卡，在等待 `production` 审批后的 `publish` 阶段再次调用同一可信脚本复核冻结 SHA、验收记录与安装包字节摘要，确认无篡改后才调用共享推广脚本发布。

### 3. 统一六字段非技术发布决策卡

- 所有发布前向维护者呈现的审批材料统一采用六字段中文非技术决策卡：要决定什么、用户之前能做什么、用户以后会得到或失去什么、有哪些选择（最多三项）、能否恢复、不回复会怎样。
- 禁止使用“批准架构升级”“同意大规模重构”等技术方案审批标题；技术细节（SHA、运行编号、资产摘要、错误码）仅折叠在附录中；非 `PASS` 状态下禁止展示“检查通过”。

## 后果

- 即使普通开发代理错误宣称任务完成，也无法绕过 `release-acceptance.yml`、三平台资格核验与 `environment: production` 人工审批直接向真实用户发布或追加安装包。
- 更换冻结提交或替换任一安装包字节都会在发布前自动触发 `SHA_MISMATCH` 或 `ARTIFACT_DIGEST_MISMATCH` 阻断。
- 后续扩展新的受保护发布入口时，必须同样挂接 `environment: production` 门禁并在 `.release/scripts/verify-pagekin-acceptance.test.mjs` 的静态契约测试中登记。
