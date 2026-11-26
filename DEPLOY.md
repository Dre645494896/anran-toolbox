# Anran Toolbox 外网部署

GitHub Pages 只发布静态网页。Render 验证团队访问密码，然后通过 HTTPS SSE 调用 Muze AI。仓库、网页和 GitHub Actions 均不需要 Muze AI 密钥或访问密码。

1. 在你的 GitHub 账号下建 `anran-toolbox` 仓库，推送项目到 `main`。免费 GitHub Pages 一般需要公开仓库；公开前确认可以公开源码（包括内置术语）。不要上传 `.env`。
2. 在 [Render Dashboard](https://dashboard.render.com/) 登录，选择 **New → Blueprint**，授权 Render 访问该仓库。使用仓库里的 `render.yaml`，保留 Free 实例。输入 `PAGES_ORIGIN`（例如 `https://your-account.github.io`，不带仓库名或末尾斜杠）和 `MUZE_API_KEY`。`ACCESS_PASSWORD` 由 Render 生成，在服务的 Environment 里查看并通过安全渠道分享。如果需要轮换，在 Render 重新设置一个 20–128 位的随机可打印 ASCII 密码（不含空格）；无需重发前端。
3. 在 GitHub 仓库 **Settings → Secrets and variables → Actions → Variables** 新增 `ANRAN_API_ORIGIN`，值为完整的 `https://你的服务名.onrender.com`（没有末尾斜杠）。这是公开的后端地址，不是密钥。
4. 在仓库 **Settings → Pages → Source** 选 **GitHub Actions**，然后在 **Actions** 手动运行 **Publish Anran Toolbox**。发布后打开 `https://你的账号.github.io/anran-toolbox/`。
5. 确认 Render `/api/health` 返回 200；再实际验证错误密码无法翻译、正确密码能显示首段并正常完成。请让一位大陆同事用实际网络检查网页和翻译，无法仅凭部署成功保证大陆访问稳定。Render 免费实例可能休眠，首次访问需要等待；不需要让 Windows 一直开机。模型依然按 Muze AI 的账单计费。

上线后，团队可以打开页面，但翻译接口只接受正确密码。密码不会被应用存进浏览器存储。服务限制每实例同时最多 3 个翻译请求、每分钟配额 20 个（固定窗口），不是账单硬上限；建议同时给 Muze AI 令牌设置消费上限。需要完全私有的源码时，不要为了免费 Pages 将仓库公开，可以改用其他静态托管方式或符合条件的 GitHub 套餐。
