# 轻小说翻译盲测

基于 Cloudflare Workers、D1 与 Static Assets 的日文轻小说译文盲评对比与排行榜平台。

公开数据集：[CjangCjengh/lightnovel-translation-arena](https://huggingface.co/datasets/CjangCjengh/lightnovel-translation-arena)  
姊妹项目（中译越网文盲测）：[CjangCjengh/webnovel-vi-translation-arena](https://github.com/CjangCjengh/webnovel-vi-translation-arena)

## 功能概览

- **逐段盲评**：默认三行叠排（支持桌面端三栏对齐与隐去原文模式），直接点击 A/B 译文框或行间 `=` 徽章逐句评判，底栏自动汇总胜平负并实时保存；内置引号样式切换、差异标示、背景说明与术语芯片，切换下一题后揭晓身份并支持一键作废。
- **分层抽样**：默认以各 50% 的概率抽取台版官翻对旗舰 AI、旗舰 AI 互评。支持自选熟悉作品与自选模型/译者（可叠加生效）；本地专模仅在勾选时参评，不计入旗舰汇总。
- **配对权重**：优先抽取历史票数较少的组合，并降低本轮最近 4 次抽到的模型和组合的权重。跳过的题只影响本轮近期权重，不计入票数。
- **新书提名**：内置 1,108 部平行语料书目检索与投票，同时支持直接填写书名或粘贴作品链接（BookWalker、小说家吧等）提名书单外作品。
- **全局评分**：采用含平局参数的 Davidson-Bradley-Terry 最大似然模型计算评分、置信区间与两两胜率矩阵；仅汇总台版官翻与旗舰 AI 阵营分，本地专模与个人译者在榜单单独计分。
- **译文投递**：提供外部 Agent 自举协议接口（`/api/agent/*`），同时支持个人译者自荐新书（浏览器本地提取 `.txt` / `.epub` 纯文本并剥离图片与注音后分片投递审核）。
- **数据同步**：支持恢复码跨设备找回标注身份，并通过 Cron 定时将评测数据同步至 Hugging Face 数据集。

## 目录结构

```text
migrations/   D1 数据库表结构迁移
public/       无构建依赖的前端静态页面
src/          Worker 路由、抽样、BT 评分、质检与 HF 同步逻辑
scripts/      种子 SQL 生成、Sakura 推理与本地测试脚本
```

## 本地开发与部署

```bash
# 1. 安装依赖
npm install

# 2. 创建 D1 数据库并将返回的 database_id 填入 wrangler.jsonc
npx wrangler d1 create ln-trans-arena-db
npm run db:migrate:local
npm run db:migrate:remote

# 3. 配置环境变量
cp .dev.vars.example .dev.vars
# 生产环境写入密钥：
# npx wrangler secret put ADMIN_TOKEN
# npx wrangler secret put HF_TOKEN

# 4. 导入种子数据（需先准备 data/ 下的题库与译文 JSON）
python scripts/build_d1_seed.py
npx wrangler d1 execute ln-trans-arena-db --local --file=data/seed.sql
npx wrangler d1 execute ln-trans-arena-db --remote --file=data/seed.sql

# 5. 本地预览与部署
npm run dev
npm run deploy
```

## 抽样测试

在 Node.js 24 下运行 `node --test scripts/test_sampling.mjs`。测试使用内存数据库，无需连接 Cloudflare。

## 许可

源码采用 [MIT](./LICENSE) 协议开源。评测段落所涉原作与译文版权归原作者及出版社所有，仅限非商业研究与评测使用。
