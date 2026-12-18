# WeduBoard 单文件 HTML 试用

基于 WeduBoard v0.2.8 的单人试用版。白板界面、脚本、样式和公式字体都包含在 `web/dist-html/index.html` 里。老师用浏览器打开该文件，就可以圈选板书或题图、生成和审核题卡、组卷并导出两版 PDF。插图和板书保存在与试用文件配对的工作区。

## 准备试用后台

在后台机器的工作树运行以下命令。环境示例使用本机已经启动的 OpenAI 兼容模型，模型名称和接口地址应与实际服务一致。`local-trial` 是免密本机模型的占位值。托管模型的密钥通过后台环境注入。

```sh
npm ci
npm run build -w server
export WEDUBOARD_HTML_TRIAL_CODE="$(openssl rand -hex 24)"
WEDUBOARD_HTML_API_URL=http://127.0.0.1:18789 npm run build:html

WEDUBOARD_HTML_PREVIEW=1 HOST=127.0.0.1 PORT=18789 \
  WEDUBOARD_ACCESS_CODES="$WEDUBOARD_HTML_TRIAL_CODE" \
  WEDUBOARD_HTML_PREVIEW_DATA_DIR="$PWD/data/html-preview" \
  WEDUBOARD_AI_BASE_URL=http://127.0.0.1:11435/v1 \
  WEDUBOARD_AI_API_KEY=local-trial \
  WEDUBOARD_AI_MODEL=qwen3-vl:2b-instruct npm start
```

随后用 Chrome 双击打开生成的 `index.html`。看到白板下方「单文件试用 · AI 已接入」即可导入题图。选择「套索圈选」，圈住样题后按提示出题。核对题卡并加入试卷，再从「组卷」导出。

本机示例的 HTML 指向打开它的那台电脑。给另一台电脑试用时，部署单人后台到可访问的 HTTPS 地址，以该地址重新打包。试用后台监听回环地址，可由 HTTPS 反向代理保留请求来源并转发流式响应。每份文件包含试用码，同一试用码使用同一个工作区，应单独交给该试用者。多人共同使用的销售版需进一步实现用户隔离和订单额度。

服务端验收可运行 `npm run check:html-preview`。普通 Web 和桌面端继续使用原有构建命令。
