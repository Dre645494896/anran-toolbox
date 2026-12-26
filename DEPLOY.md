# Anran Toolbox 外网部署

Render 同源托管密码页、工具页面和接口。部署时配置 `SITE_ORIGIN`（完整 HTTPS 源，无路径）、`ACCESS_PASSWORD`、`SITE_SESSION_SECRET` 和 `MUZE_API_KEY`。密码及签名密钥留在 Render 私有环境；不要放进 GitHub Pages、仓库或日志。生产 Cookie 启用 Secure、HttpOnly、SameSite=Strict；签名密钥或密码轮换需管理员重新登录。

1. 准备 Render 预发布 Web Service，按仓库配置构建并设置上述私有参数。先验收未认证只能看到密码页、正确登录、退出，以及翻译与审核。
2. 用团队真实网络检查上传边界与慢速传输：单文件 100 MiB、每次 5 个，平台代理能力须单独验证。审核处理限制与上传大小不同。
3. 验收并经确认后，在 GitHub 仓库 Actions Variables 设置公开的 `ANRAN_SITE_ORIGIN`，运行 Pages 发布工作流，仅发布跳转页。换域名后旧站的 IndexedDB 审核历史不会自动迁移。原 GitHub 仓库的可见性不受网站登录影响。

Render 免费实例可能空闲休眠，访问密码页会发起唤醒。成功鉴权后后台用短样例预热 Muze，不阻塞使用；预热效果和真实翻译仍受上游排队和生成影响。翻译仍限并发 3、每分钟 20（仅应用级限额）。

## 正式站日常发布

正式域名 [anrantoolbox.cn](https://anrantoolbox.cn/) 由 Render 服务 `anran-toolbox-review`（`srv-dc6o69dg1s2s73d7rl2g`）提供，跟踪 `release/anran-review`。在 [正式服务设置](https://dashboard.render.com/web/srv-dc6o69dg1s2s73d7rl2g/settings) 的 **Deploy → Auto-Deploy** 选择 **On Commit**，保存后刷新设置页确认该值已生效。

1. 在 `main` 开发并完成本地验证。
2. 提交 PR，将已验收的变更合入 `release/anran-review`，记录合并提交 SHA。
3. **On Commit** 生效后，合并会触发 Render 自动构建并部署。在 [正式服务部署列表](https://dashboard.render.com/web/srv-dc6o69dg1s2s73d7rl2g/deploys) 核对部署记录的 **Source** 与合并提交 SHA 一致，并等待状态变为 **Live**。
4. 检查 [正式站](https://anrantoolbox.cn/) 上的具体改动，并确认 [健康接口](https://anrantoolbox.cn/api/health) 返回 HTTP 200 和 `{"message":"ok"}`。

## 安然纳米产品价格表

价格表在 `/product-prices/` 免登录访问，桌面入口位于「推荐直达」首位。正式站从现有 GitHub Pages 读取公开价格 JSON，日常更新无需触发 Render 部署。GitHub Pages 同时保留原来的工具箱跳转页。

默认分支的 Pages 工作流每天北京时间 07:15 同步商城。同步和校验都通过后才发布，失败时 Pages 保留上次成功版本。GitHub 调度可能延迟，并会暂停闲置满 60 天的公开仓库计划。正式站在数据源暂时不可用时优先返回进程内最近一次成功快照，新进程使用随镜像发布的快照。

价格表只展示能对应商城商品并核实价格的记录。未匹配、核验未完成或已下架的记录不发布到价格快照。仍在商城上架的缺货商品保留，商城禁售或库存为零的规格在展开后标记缺货。

首次发布后验证价格页、首页密码及线上核验时间。价格快照可用 `node price-sync/refresh.mjs /tmp/price-snapshot.json` 在临时目录生成。需要 Node.js 22、Python 3.11 和到商城的 HTTPS 访问。

## Render 文件压缩与视频审核

正式服务使用仓库根目录的 `Dockerfile`。首次切换时，在[正式服务设置](https://dashboard.render.com/web/srv-dc6o69dg1s2s73d7rl2g/settings)打开 **Build → Source → Edit**，保留原仓库与 `release/anran-review` 分支，将 **Runtime** 选为 **Docker**。Dockerfile Path 使用 `./Dockerfile`，Docker Context 使用仓库根目录，Docker Command 留空。保留现有实例规格、正式域名、环境变量和私有审核标准文件。保存发布后，在部署列表确认来源提交与 Live 状态。`render.yaml` 是 `anran-toolbox` 的 Blueprint 模板，正式服务 `anran-toolbox-review` 使用上面的服务设置。

镜像提供 qpdf、FFmpeg、FFprobe 和中英文 Tesseract，并在构建时运行完整 Node 测试。正式版压缩及视频上传的单文件上限为 50 MiB。视频接受最长 10 分钟的 MP4 或 MOV，依赖审核标准和 `REVIEW_DIRECT_PDF=1`。默认提供画面及画面文字审核，口播由人工复核。若在验证过资源配置的镜像中安装了 `whisper-cli`，可将 `REVIEW_VIDEO_WHISPER_MODEL` 指向镜像内受信任的多语言 tiny/base GGML 模型绝对路径启用中文转写。

发布后，核对健康接口的 `X-Anran-Revision` 与合并提交一致。用团队密码登录，在桌面完成一次 PDF 或 PNG 的估算与下载，以及一段非敏感 MP4 的画面审核，确认报告包含取证时间和未审核范围。

## AI 助手配置

- 在本机 `.env` 配置 `ASSISTANT_MODEL`，填写供应商已确认对应 GPT‑6.2 且支持流式工具调用的模型标识。助手可通过 `ASSISTANT_MUZE_API_KEY` 单独配置密钥，未设置时读取 `MUZE_API_KEY`。两项齐备后重启服务。
- Muze 公共清单列有 `gpt-6.2-sol` 和 `gpt-6.2-astra`。启用前，用已授权该模型的密钥验证流式工具调用。现有 `gpt-6-luna` 翻译配置独立使用。
- 配置私有 `BRAVE_SEARCH_API_KEY` 启用联网。联网时只将模型提取的检索词发送给 Brave，检索摘要与来源随后交给 GPT‑6.2，用于生成带引用的回答。
- 聊天消息和会话可用图片的标识传给主模型。参考图只在调用图生图工具时转发给生图供应商。图片 API 待接入，未配置时会在对话中明确提示。工具箱服务端不持久保存消息和图片。

## 审核助理可选配置

审核独立于翻译。未配置时，翻译仍可使用，审核入口显示尚未启用。正式材料不要提交进公开仓库，也不要放进 Pages 构建目录。

1. 把已确认的规则存成私有 UTF-8 JSON。下面只是格式示例，不是安然的正式标准。`required: true` 会使该条纳入每轮；`source` 填足以复核的资料名和页码或章节；`excerpt` 可以是空字符串。所有必查规则必须能放进审核上下文预算。

   ```json
   {
     "version": "example-1",
     "notes": "仅用于非敏感样例测试",
     "rules": [
       {
         "id": "DRAFT-DATE",
         "text": "示例活动海报必须标注完整的年份、月份、日期。",
         "appliesTo": "活动海报",
         "required": true,
         "source": "虚构测试指南 · 第 1 节",
         "excerpt": "活动日期要包含年、月、日。"
       }
     ]
   }
   ```

2. 本地通过 `REVIEW_STANDARDS_FILE` 指向仓库外绝对路径。Render 在 Environment → Secret Files 添加 `review-standards.json`，设置 `REVIEW_STANDARDS_FILE=/etc/secrets/review-standards.json`。审核复用全站登录会话，不再要求独立密码。勿将标准或密码设为 GitHub Pages 变量。
3. 先用非敏感纯图 PDF 验证目标 Muze `gpt-6-luna` 端点，再设置 `REVIEW_DIRECT_PDF=1`。此模式将 PDF 分批直接交模型查看，PNG/JPEG/WebP 由服务端封装为 PDF，不使用较不可靠的 `image_url` 路径。每份附件上限 100 MiB，每轮最多五份；超出请分拆。Word、Excel、PPT 仍走文字提取，不声称检查其版式或内嵌图片。保留 macOS 本机 OCR 作为视觉整批不可用时的兜底。
4. 审核每实例单独限制为同时 1 个、每分钟 6 个请求，与翻译共享 Muze 账号额度。先用非敏感物料测试访问控制、依据定位、文件失败提示和浏览器历史；再交给团队使用。审查解析的资源限制适用实际托管实例，特别是大型或复杂文档。调试不要记录原文、附件或密码。
5. 更新时赋予新 `version`，保留前一版私有原件，替换 Secret File 并重启/部署；启动会校验格式并整包启用。用样例检查新版本后再交付，失败时恢复旧版重启。旧浏览器报告仍标注原来的版本；继续审核使用当前版本。需要暂停时撤下审核标准路径再重启，翻译不受影响。
