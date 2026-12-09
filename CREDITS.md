# 来源与致谢

本项目是若干上游 MIT 项目的再构建。所有上游的许可证与出处如下，原始版权声明保留在各自目录里。

| 组件 | 上游 | 许可证 | 说明 |
| --- | --- | --- | --- |
| `core/`（服务本体）、`packages/dsh-free-model-local/` | [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model)（经 Fish-under-sea fork 恢复 CodeBuddy 渠道） | MIT（见 `core/LICENSE`） | 假接口转发、多渠道适配、调度、DSH 插件半身。本项目在此之上整体拆除 EAC 协付渠道、公告推送、自更新、局域网中继，并重写了上下文折叠与压缩闸门。 |
| `core/vendor/channel-pack/` | [dsh-codearts-auth](https://gitee.com/iJetLi/deepseek-harness-codearts)（提交 `345f0a07b22713c0ae189ca7d8b97ec4f64626c6`） | MIT（见 `core/vendor/channel-pack/LICENSE`） | 十三个账号渠道的登录、账号池、积分领取、模型黑名单与本地 OpenAI 网关，目录与标识符统一改为 `channel-pack`。 |
| `packages/dsh-free-model-local/vendor/{schemastery,cosmokit}` | DeepSeek Harness 生态 | MIT | 打包进插件，避免依赖宿主 node_modules 的具体布局。 |

## 声明

- 本项目**不包含**任何账号凭据、Token 或积分数据。`data/` 目录被 `.gitignore` 排除，首次运行由服务自己生成。
- 各免费渠道的额度和可用性由对应厂商决定，随时可能变化；本项目只做本地聚合与转发，不绕过各家的登录与授权流程。
- 上游代码里内置过一份 Google OAuth client（Cloud Code 客户端）。公开仓库里已**移除**：
  GitHub 的 push protection 会把它判为泄露的 OAuth Secret 而拒绝推送。Gemini 渠道改为自带凭据，
  通过环境变量 `CMDC_PAK_GOOGLE_CLIENT_ID` / `CMDC_PAK_GOOGLE_CLIENT_SECRET` 提供，
  未配置时该渠道在发起授权时会给出明确报错，不影响其它渠道。
- 使用前请确认你遵守各渠道的用户协议。
