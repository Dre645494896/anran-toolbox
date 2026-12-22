# 安然工具箱 · Agent 上手与协作

先读 [项目规则](AGENTS.md) 和 [项目说明](README.md)。安然工具箱是面向安然团队的内部工作工具集合；本机预览不代表正式站发布状态。

## 1. 确认工作目录并启动

本机的共享开发入口：`/Users/dr/Desktop/本机 AI 文件/AI 项目/安然工具箱`。DSH 和 Codex 的旧副本不作为新任务的开发入口。切换会话后先检查 `pwd`、`git worktree list` 和 `git status --short --branch`，不要覆盖或回退现有未提交改动。

```sh
cd '/Users/dr/Desktop/本机 AI 文件/AI 项目/安然工具箱'
git status --short --branch
# 首次安装、换机器或 lockfile 变更时执行：
npm ci --ignore-scripts --include=optional
# 不需要密钥即可打开首页和运行无需模型的功能：
PORT=3002 DEPLOY_MODE=local node server.mjs
```

需要 Node.js ≥ 22.13。预览地址为 <http://127.0.0.1:3002/>，仅本机可访问。如果要使用已配置并获授权的本机模型或私有审核标准，将上面的启动命令改为 `PORT=3002 DEPLOY_MODE=local SITE_ORIGIN=http://127.0.0.1:3002 node --env-file=.env server.mjs`。空配置模板见 [.env.example](.env.example)。私有配置不进 Git，不把密钥、正式密码、私有审核规则或客户样件放进聊天、提交或交接文档。不要用真实业务物料做联调样件。PDF 压缩依赖 qpdf；审核和部署的额外依赖见 [部署说明](DEPLOY.md)。

## 2. 按模块分工

| 工作面 | 首读入口 | 默认边界 |
| --- | --- | --- |
| 公共界面与导航 | [index.html](index.html)、[app.mjs](app.mjs)、[style.css](style.css) | 单一集成负责人协调；先桌面再移动端，桌面待确认时保持移动端不变 |
| AI 助手 | [assistant-ui.mjs](assistant-ui.mjs)、[assistant-api.mjs](assistant-api.mjs)、[assistant-history.mjs](assistant-history.mjs) | 对话、检索与生图；不要把本机页面可打开当作真实服务通过验收 |
| 内容审核 | [review-ui.mjs](review-ui.mjs)、[review-api.mjs](review-api.mjs)、[review-video.mjs](review-video.mjs) | 附件、审核标准、视频处理；区分真实取证、未覆盖项与人工复核 |
| 文件压缩 | [compress-ui.mjs](compress-ui.mjs)、[compress-api.mjs](compress-api.mjs)、[compress-engine.mjs](compress-engine.mjs) | 估算、压缩与下载；无法达到目标时如实显示实际大小 |
| 翻译 | [english-prompt.mjs](english-prompt.mjs)、[prompt.mjs](prompt.mjs) | 中英和中蒙术语分别维护，不把翻译默认规则带给其他工具 |
| 服务、鉴权与发布 | [server.mjs](server.mjs)、[site-auth.mjs](site-auth.mjs)、[DEPLOY.md](DEPLOY.md) | 公共接口和鉴权先协调；本机验收不等于授权发布 |

## 3. 并行方式与交接

1. 开工前，在共享任务渠道认领，写明**任务、负责人、基线、可写文件、验收标准**。共享入口有未提交改动时，先由集成负责人确认这些改动如何进入共同基线；新建 worktree 默认只带已提交内容，不要误以为会带上未提交文件。
2. 独立任务尽量用不同分支和 worktree；同一文件只安排一位写入负责人。跨模块改动先约定接口与集成顺序，不在共享工作树并行运行会写文件的格式化或生成命令。新工具优先隔离自身状态和业务逻辑。
3. 交接写清**分支或补丁、改动文件、已跑测试及结果、Demo 链接、剩余风险**。集成负责人审查最终 diff，运行 `node --test`，验证 Demo 可打开，再按授权范围决定是否发布。不要代替其他 Agent 重置、清理或覆盖其工作。

项目决定与已核验进度进入用户指定的 Obsidian 共享记忆；本机记忆库、工具缓存和原始会话不进入 Git。正式站状态以实际部署和线上验证为准。
