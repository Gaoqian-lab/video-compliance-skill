# 保姆级使用说明（8GB 电脑 / 电商运营与开发者通用）

> 📅 **当前规则库核验更新时间**：`2026-12-21`（规则库永久免费，每月同步更新）  
> ⚠️ **免责声明**：本工具及规则库基于中国大陆公开法律法规与主流平台公开规则整理，仅作投前合规参考建议，不构成法律意见或过审保证；实际判定请以执法机构认定、平台治理与公众舆论为准。本技能默认按法规严格审核，使用初期可能出现平台有弹性但技能判不合规/灰色，请结合实测加入本地白名单，后续同类问题即自动放行。

---

## 一、 先选适合你的档位

| 你的电脑配置 | 推荐档位 | 特点 |
| :--- | :--- | :--- |
| **8GB 内存普通办公本（大多数运营）** | **Lite 轻量档（默认）** | 本机不跑大模型，峰值内存 < 150MB，接云端 API，审一条片子约几分钱，丝滑不卡顿 |
| **16GB / 32GB+ 高配电脑或 Mac Studio** | **Strict 本地严苛档** | 本地跑 Ollama + `whisper-cli`，零 API 费用、视频与文字完全不出内网 |

---

## 二、 准备基础环境（只需 2 个免费软件）

### 1. 安装 Node.js（18 及以上版本）
* **Windows / macOS**：前往官网 [nodejs.org](https://nodejs.org/) 下载 **LTS 长期支持版**，一路点击「下一步」安装完成。
* 验证：打开终端（Windows 打开 PowerShell / 命令提示符，macOS 打开「终端」），输入：
  ```bash
  node -v
  ```
  看到 `v18.x`、`v20.x` 或 `v22.x` 即成功。

### 2. 安装 ffmpeg（用于视频抽帧与静音检测）
* **macOS**（终端执行）：
  ```bash
  brew install ffmpeg
  ```
* **Windows**（PowerShell 执行）：
  ```powershell
  winget install Gyan.FFmpeg
  ```
  安装后重开一个终端窗口，输入 `ffmpeg -version` 有输出即成功。

---

## 三、 获取技能包并配置 API Key（Lite 档）

### 1. 下载技能包并初始化
```bash
git clone https://github.com/Gaoqian-lab/video-compliance-skill.git
cd video-compliance-skill
node src/cli.mjs init --mode lite
```

### 2. 填入你的 API Key
在 `video-compliance-skill` 文件夹里新建一个名为 `.env` 的文件（注意前面有个点），写入你的 Key：
```env
# 文本盲审法官（推荐 DeepSeek，便宜且中文规则理解强）
DEEPSEEK_API_KEY=你的DeepSeekKey

# 画面文字提取与可选画面红线（推荐阿里云通义千问 Qwen-VL）
DASHSCOPE_API_KEY=你的DashScopeKey

# 口播语音转写（推荐硅基流动 SenseVoiceSmall，或留空改用本地 whisper-cli）
SILICONFLOW_API_KEY=你的SiliconFlowKey
```
> 🔒 **隐私说明**：`.env` 已被 `.gitignore` 忽略，永远不会被上传到 GitHub；你也可以把上述模型替换成任何 OpenAI 兼容接口（修改 `compliance.config.json` 即可）。

### 3. 一键环境体检
```bash
node src/cli.mjs doctor
```
看到 `ffmpeg / ffprobe: ✅ 可用`、API Key 已配置、规则库更新时间正常，就说明环境 100% 就绪。

---

## 四、 两种使用方法（对话式 / 命令行）

### 方式 A：在 AI 客户端里对话式使用（最适合运营小白）
支持 **WorkBuddy / DSH / Claude Code / Codex / Antigravity / Cursor**：
1. **导入技能**：
   * **WorkBuddy**：把本项目文件夹打成 `.zip`（确保顶层直接有 `SKILL.md`），在客户端「专家·技能·连接器 → 上传技能」导入；
   * **DSH / Claude Code / Codex / Antigravity**：把文件夹放进对应的 `skills/` 目录即可。
2. **开始审核**：
   * **单条急审**：直接把视频拖进对话框，说：**“帮我用合规技能审一下这条片子”**。
   * **批量审核**：在桌面新建一个 `待审视频` 文件夹，把要审的片子放进去，对 AI 说：**“帮我预审桌面 `待审视频` 文件夹里的所有视频”**。
3. **自然语言加白**：
   * 初期如果遇到某句你们投放实测从没被罚过的话术被判灰/违规，直接说：**“把‘柔软亲肤不掉屑’加入安全话术白名单，以后这类说法直接放行”**。

### 方式 B：命令行直接使用
```bash
# 1. 预审单条视频或整个文件夹（默认只读，绝不动原视频）
node src/cli.mjs audit "./待审视频" --output "./output"

# 2. 如需额外检查纯画面红线（未成年人/医疗诊室/国旗国徽/低俗画面）
node src/cli.mjs audit "./待审视频" --with-vision --output "./output"

# 3. 强制重审已审过的视频
node src/cli.mjs audit "./待审视频" --force --output "./output"
```

---

## 五、 怎么看结果？怎么用交互审片台？

### 1. 看单文件静态 HTML 报告（适合发群/发剪辑师）
审完后打开 `./output/compliance-report.html`（直接双击用浏览器打开，不用起服务）：
* 🟢 **通过（PASS）**：未命中当前规则，可按业务流程投放。如果看到 **🔇 成品无声音** 标签，说明片子没音轨或静音，请务必先补音轨再投。
* 🟡 **灰色待复核（GRAY）**：触发了防误杀机械护栏或边界话术，请运营花 5 秒看一下截图与原话拍板。
* 🔴 **高风险违规（VIOLATION）**：列出命中规则、逐字原话证据和一句话修改建议，可直接发给剪辑师按条修改。

### 2. 用本地可视化交互审片台（播片 + 点按钮改判/加白/隔离）
运行下面这行命令，浏览器打开 `http://127.0.0.1:8911`：
```bash
node src/cli.mjs review --output "./output"
```
在网页里你可以直接播放视频，并一键操作：
* **✅ 改判通过**：仅本次放行并同步写入台账；
* **🛡️ 通过并加白文件**：加入 `~/.video-compliance-guard/safelist.txt`，下次扫描零成本秒过；
* **💬 把此引文加入安全话术白名单**：加入 `~/.video-compliance-guard/safe-phrases.tsv`，以后所有视频说到这句话都自动放行；
* **🚫 确认违规并安全隔离**：核对字节数后移入当前视频目录的 `违规不可用/` 子文件夹（重名自动加 `-v2`，绝不覆盖旧文件）。

### 3. 命令行批量安全隔离
```bash
# 第一步：干跑预览，看哪些文件会被移动（不动任何文件）
node src/cli.mjs isolate --output "./output"

# 第二步：确认无误后执行移动
node src/cli.mjs isolate --output "./output" --apply
```

---

## 六、 个人私库存放位置（与技能包完全隔离）

你的个性化规则、白名单文件、安全话术全部存放在你本机用户目录的独立文件夹中，**绝不存放在技能包目录里**：
* **macOS / Linux**：`~/.video-compliance-guard/`
* **Windows**：`C:\Users\<你的用户名>\.video-compliance-guard\`

包含以下文件（按需自动创建）：
* `safelist.txt`：已确认合规的视频绝对路径白名单；
* `safe-phrases.tsv`：平台已验证可放行的安全话术白名单；
* `custom-rules.json`：你的自定义红线词或要关闭的默认规则 ID。

---

## 七、 常见问题（FAQ）

1. **为什么明明平台没管的话术，工具却判了违规/灰色？**  
   工具默认按《广告法》与平台明文规则严格把关，而平台实际执行存在弹性。这在初期很常见，在审片台点一下「把此引文加入安全话术白名单」即可，越用越贴合你的真实业务。
2. **中途断网或电脑休眠了怎么办？**  
   直接重新运行 `audit` 命令即可，工具会自动读取 `audit-ledger.tsv` 跳过已审完的视频，断点续跑。
3. **会扫描我电脑上的其他文件夹吗？**  
   绝对不会。工具仅读取你明确传入的单个文件或单个文件夹，且默认只读不删改原文件。
4. **如何更新最新规则库？**  
   我们每月采集核验后更新到 GitHub 仓库，只需在仓库目录执行 `git pull` 即可免费同步最新规则库（你的个人白名单在 `~/.video-compliance-guard/`，不会被覆盖）。
