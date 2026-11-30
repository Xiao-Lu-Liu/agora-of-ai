# AI集市广场 · Agora of AI (`shiko-ai/agora-of-ai`)

Shiko 生态独立开源社区市场仓库，与官方内置资源仓（`market-of-ai`）及底座运行时（`vortex-of-ai`）分离。

- **本仓库负责**：社区开源配置与扩展资源的本体托管、不可变版本历史、PR 规范与防密钥校验、审核治理、自动生成根目录索引 `manifest.json` 与 `owners.json`。
- **目录分类与 Shiko 组织保持完全对齐**。

## 目录结构

```text
.
├── taxonomy.json           # 官方分类标签（officialCategories）与开源协议白名单
├── manifest.json           # 【自动生成，禁止手改】不可变版本与全量资源索引
├── owners.json             # 【自动生成，禁止手改】资源创建者 Owner 映射
├── channels/               # 外部聊天渠道
├── harness-adapters/       # Harness 适配器
├── provider-presets/       # 模型网关供应商预设（严禁包含 API Key）
├── group-templates/        # 项目组模板
├── identity-templates/     # AI 身份模板
├── secretary-templates/    # 秘书模板
├── skills/                 # Skill 装备
└── mcps/                   # MCP 服务
```

## 审核人（Reviewers）

当前仓库仅配置以下 **2 位审核管理员**（见 `.github/CODEOWNERS` 与默认 `MARKET_ADMINS`）：

- `@Xiao-Lu-Liu`
- `@liuxiaolu-working`

## 提交流程（PR 规则）

1. Fork 本仓库，在对应分类目录下新建 `<slug>/`，至少包含 `manifest.json` 与 `readme.md`；
2. 严禁手工修改根目录 `manifest.json` 和 `owners.json`，严禁包含任何 API Key / Token / 私钥；
3. 可执行装备（`skills`、`mcps`、`channels`、`harness-adapters`）须在 `manifest.json` 中声明 `permissions`；
4. 提交 PR 后将自动运行 `market/pr-validate` 校验：
   - **新增资源**：校验通过 + 审核管理员（`@Xiao-Lu-Liu` 或 `@liuxiaolu-working`，且不能是 PR 提交人本人）批准后方可合入，合入后你的 GitHub 账号自动登记为唯一 `owner`；
   - **修改已有社区资源**：校验通过 + **原创建者（Owner）与一名独立审核管理员双方共同 Approve** 才可合入（Owner 本人提交即视为本人确认）；
   - **修改官方资源（`owner_github: official`）或仓库规则**：需另一位审核管理员批准（两人互审）。
5. 内容投稿与仓库规则维护（`.github/`、`scripts/`）须分开提 PR；审批仅对当前 PR 的 HEAD 生效，可在 PR 评论 `/market-recheck` 触发重查。
6. 合入 `main` 后，流水线自动校验并重建不可变索引 `manifest.json` 与 `owners.json`（如配置了 Webhook 则通知下游刷新）。

## 资源版本、依赖与回退

- 每个资源独立使用 [SemVer 2.0](https://semver.org/lang/zh-CN/) 版本号（省略 `v` 前缀与 `+build` 元数据），新版本必须高于该资源历史最高版本。
- 已发布版本的内容哈希、路径、文件模式与 `dependency_lock` 不可覆盖；下架后历史版本仍保留在 `releases` 中以供溯源。
- 如需回退到已发布旧版，在同一个 PR 中将该资源目录恢复至旧版原样，并在根目录 `rollbacks.json` 声明 `from_version`、`to_version` 与 `reason`。

## 本地校验与测试

零外部依赖，直接使用 Node.js >= 20 运行：

```bash
node scripts/validate.mjs --all
node scripts/build-manifest.mjs
node --test scripts/*.test.mjs
```
