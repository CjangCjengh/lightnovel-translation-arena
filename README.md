# 轻小说翻译盲测

基于 Cloudflare Workers、D1 与 Static Assets 的日文轻小说译文盲评对比与排行榜平台。

公开数据集：[CjangCjengh/lightnovel-translation-arena](https://huggingface.co/datasets/CjangCjengh/lightnovel-translation-arena)

## 功能概览

- **逐段盲评**：支持叠排、三栏对齐、按需展开原文，内置引号样式切换、差异标示与单段批注，投票后揭晓身份。
- **分层抽样**：默认抽取台版官翻与旗舰 AI 对局，支持自选参评对象；本地专模默认不参与随机抽样与旗舰汇总，仅在勾选时参评。
- **全局评分**：采用含平局参数的 Davidson-Bradley-Terry 最大似然模型计算评分、置信区间与两两胜率矩阵。
- **Agent 接入**：提供自举协议接口（`/api/agent/*`），外部 Agent 可拉取规范、专有名词表与待译段落，经自动质检后进入审核队列。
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

## 许可

源码采用 [MIT](./LICENSE) 协议开源。评测段落所涉原作与译文版权归原作者及出版社所有，仅限非商业研究与评测使用。
