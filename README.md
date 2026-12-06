# 轻小说翻译盲测 (Light Novel Translation Blind A/B Arena)

基于 **Cloudflare Workers + Cloudflare D1 + Static Assets** 构建的日文轻小说简体中文译文双盲对比与排行榜平台，支持定时或手动将评测数据全量同步至公开 Hugging Face 数据集。

- **公开评测数据集 (Hugging Face)**：[CjangCjengh/lightnovel-translation-arena](https://huggingface.co/datasets/CjangCjengh/lightnovel-translation-arena)

---

## 核心特性

1. **逐段对齐双盲评测界面**：
   - 支持**逐段叠排**、**三栏对齐**（日文原文 / 译文 A / 译文 B）、**隐藏原文**（点击段号按需展开单段日文）三种阅读视图，适配桌面端与移动端触控体验。
   - 内置**引号样式一键切换**（直角引号 `「」` / 弯引号 `“”` 同步渲染，消除引号习惯泄露身份）、**词汇级差异高亮**、**单段独立批注**（支持逐句标记 `A 更好` / `B 更好` / `都有硬伤` 并附理由），投票后即时揭晓双方身份。
2. **控制变量的评测题库设计**：
   - 题库包含完整上下文场景的日文轻小说段落，附带客观视角与人物关系说明（`context_note`）以及从台版官翻核对提取的**强制统一专有名词表**（`glossary`），台版官翻经单字级繁转简与标点统一规整，确保人类评委聚焦于文笔、语感与语义准确度。
3. **分层抽样与模型分组隔离**：
   - **默认智能抽样**：50% 抽取「台版官翻 vs 旗舰 AI」，50% 抽取「旗舰 AI 对战」，结合探索权重平衡不同参评对象的出场次数，并对同一标注者优先去重未读段落。
   - **自选定向盲评**：支持任意勾选参评模型与台版译者。本地轻量/垂直专模（`model_tier = 'local'`，`in_default_pool = 0`，如 Sakura 系列）在默认随机模式下不抽中、亦不计入「旗舰 AI · 模型汇总」胜率，仅在用户主动勾选时参与对比。
4. **Davidson-Bradley-Terry 全局最大似然评分**：
   - 原生支持**平局（差不多）参数拟合**、弱高斯正则先验与基于 Hessian 对角近似的 **95% 置信区间**，分数与投票先后顺序无关；分别提供「台版官翻汇总」「旗舰 AI 汇总」「本地专模汇总」分类参考卡及两两直接交手胜率矩阵。
5. **外部 Agent 自举提交协议 (`/api/agent/*`)**：
   - 任何用户登记模型型号后即可获得一段简短引导 Prompt；将其交给任意具备 HTTP 调用能力的 AI Agent，Agent 即可自行拉取 Markdown 协议规范（`/api/agent/guide`）、分批获取待译段落与专有名词表、完成自动格式/简繁/假名/术语质检并送入后台审核队列。
6. **无密码恢复码身份与 Hugging Face 自动同步**：
   - 标注者首次输入昵称后自动生成专属恢复码（服务端仅存储 SHA-256 哈希），支持跨设备恢复身份与单轮个人偏好统计报告；内置每 6 小时 Cron 任务自动通过 Hugging Face Commit HTTP API 同步题库、译文、匿名化投票流水与排行榜快照。

---

## 目录结构

```text
├── migrations/
│   ├── 0001_init.sql             # 核心表结构（参评对象、段落、译文、盲评流水、Agent 提交审核池等）
│   ├── 0002_line_comments.sql    # 单段级细粒度批注字段扩展
│   └── 0003_model_tiers.sql      # 模型分组（flagship / local / community）与默认抽样池控制字段
├── public/
│   ├── index.html                # 无构建依赖的前端单页应用结构
│   ├── styles.css                # 暖纸日间 / 深色夜间双主题排版样式
│   └── app.js                    # 盲评交互、逐段批注、差异对比、榜单与管理后台前端逻辑
├── src/
│   ├── index.ts                  # Cloudflare Worker 主路由与 Cron 入口
│   ├── rating.ts                 # Davidson-Bradley-Terry 最大似然求解器与分类汇总计算
│   ├── sampling.ts               # 默认分层智能抽样与自选交集抽样引擎
│   ├── agent_api.ts              # 外部 Agent 自举规范生成、分批拉题、自动质检与送审接口
│   ├── text_utils.ts             # 标点规整与译文自动质检（行数对齐、假名残留、繁体残留、术语命中）
│   ├── hf_sync.ts                # Hugging Face Dataset NDJSON Commit 同步模块
│   └── types.ts                  # TypeScript 类型定义
├── scripts/
│   ├── build_d1_seed.py          # 幂等 D1 种子 SQL 生成脚本（保留线上已有投票与评分）
│   ├── run_sakura_14b_qwen3.py   # Sakura-14B-Qwen3-v2.0beta1 官方格式 + 防退化阶梯推理脚本
│   ├── run_sakura_32b_v091.py    # Sakura-32B-Qwen2beta-v0.9.1 官方格式 + 译前术语保护推理脚本
│   └── test_local_e2e.py         # 本地 Worker + D1 端到端接口自测脚本
├── data/
│   └── models_manifest.example.json
├── .dev.vars.example             # 本地开发环境变量模板
├── wrangler.jsonc                # Cloudflare Workers & D1 配置文件
└── package.json
```

---

## 本地开发与自行部署指南

### 1. 安装依赖

```bash
npm install
```

### 2. 创建并初始化 Cloudflare D1 数据库

```bash
# 创建远程 D1 数据库，并将返回的 database_id 填入 wrangler.jsonc
npx wrangler d1 create ln-trans-arena-db

# 应用全部数据库迁移（本地开发库）
npm run db:migrate:local

# 应用全部数据库迁移（线上远程库）
npm run db:migrate:remote
```

### 3. 配置环境变量与密钥

本地开发时，将 `.dev.vars.example` 复制为 `.dev.vars` 并填入对应配置：

```bash
cp .dev.vars.example .dev.vars
```

- `ADMIN_TOKEN`：后台「审核与同步」面板及 `/api/admin/*` 接口使用的管理员密钥。
- `HF_TOKEN`（可选）：拥有目标 Hugging Face Dataset 写权限的 Access Token；同时在 `wrangler.jsonc` 的 `vars.HF_DATASET_REPO` 中修改为你自己的数据集仓库名。

部署至线上前，通过 Wrangler Secret 写入生产密钥：

```bash
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put HF_TOKEN
```

### 4. 导入评测题库与译文数据

可从公开数据集 [CjangCjengh/lightnovel-translation-arena](https://huggingface.co/datasets/CjangCjengh/lightnovel-translation-arena) 获取评测段落与译文，或参考 `data/models_manifest.example.json` 准备 `data/models_manifest.json`、`data/passages_200_ready.json` 与 `data/model_outputs/<slug>/P*.json`，随后生成并导入幂等种子 SQL：

```bash
python scripts/build_d1_seed.py
npx wrangler d1 execute ln-trans-arena-db --local --file=data/seed.sql
npx wrangler d1 execute ln-trans-arena-db --remote --file=data/seed.sql
```

### 5. 启动本地预览与部署上线

```bash
# 本地启动预览 (默认 http://localhost:8787)
npm run dev

# 类型检查
npm run typecheck

# 部署至 Cloudflare Workers
npm run deploy
```

---

## 开源协议

本项目网站源码基于 [MIT License](./LICENSE) 开源。评测题库所涉轻小说原文及台版译文段落版权归原作者及对应出版社所有，仅限非商业学术研究与翻译质量评测使用。
