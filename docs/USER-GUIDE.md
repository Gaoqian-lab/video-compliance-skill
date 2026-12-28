# 【保姆级】使用说明与三档模式切换指南（8GB 电脑通用）

> 📅 **当前规则库核验更新时间**：`2026-12-21`（规则库永久免费，不定期同步更新）  
> 🧪 **实战沉淀**：经过 **2,100+ 条真实电商素材实测打磨，近 4,000 次审核与人工复核迭代**  
> 💡 **一句话上手**：安装后默认即为 **`native` 原生免配模式**——**不用配任何 API Key**，在 WorkBuddy 中选一个支持看图（多模态）的模型，拖视频进对话框 10 秒直接开审！（完整免责声明见文末第八节）

---

## 一、 三档模式对比与自由切换说明（v0.2.0 核心）

本技能支持 **3 种审核模式**，随时自由切换、互不冲突：

| 模式 | 适合人群与电脑配置 | 是否需要 API Key | 实际调用的模型与费用 |
| :--- | :--- | :--- | :--- |
| **🟢 `native` 原生免配模式（默认推荐）** | **8GB 电脑 / 电商运营小白**，1–20 条日常审片，想 10 秒直接开用 | **不需要（零配置）** | 直接调用你当前在 **WorkBuddy / AI 客户端里选中的多模态模型**，消耗当前客户端积分 |
| **🔵 `lite` 云端 API 批量模式** | **8GB 电脑 / 批量审 20–500 条**，想省客户端积分 | 需在 `.env` 配置你自己的 API Key | 调用你在 `compliance.config.json` 配置的 DeepSeek / 通义千问等 OpenAI 兼容接口（约几分钱/条） |
| **🔴 `strict` 本地离线严苛模式** | **16GB–32GB+ 电脑 / 公司内网**，要求零费用、素材不出本机 | **不需要** | 100% 调用本机 `Ollama` + `whisper-cli`，零外部请求、零 API 费用 |

> 💡 **原生免配模式温馨提示**：使用 `native` 模式时，请在 WorkBuddy（或其他 AI 客户端）输入框下方选择**支持看图（多模态）的模型**，这样才能准确读取抽出的视频关键帧画面与字幕。

### 实测验证模型清单
* **✅ 云端模型实测验证**：`DeepSeek V4.1Flash`。
* **✅ 本地离线栈大批量实片验证（2,100+ 条真实电商素材，近 4,000 次审核复核）**：
  * 本地 Ollama `qwen4-35b-a3b`（文本盲审法官，实测稳定输出 JSON）
  * 本地 Ollama `qwen3-vl:32b`（画面红线视觉检查；注意勿用它跑纯文本判罚，会返回空内容）
  * 本地 `whisper-cli` + `ggml-medium.bin`（中文口播转写准确度显著高于 `ggml-small.bin`）

### 如何自由切换模式？（3 种方式任选）

1. **方式 1：对话里一句话切换（最简单）**
   直接在 WorkBuddy / AI 聊天框里说：
   * *“帮我切换到原生免配模式”*（不配 API Key，直接消耗当前客户端积分）
   * *“帮我切换到云端 API 批量模式”*（走 `.env` 里的自有 API Key）
   * *“帮我切换到本地离线模式”*（走本机 Ollama + whisper-cli）
2. **方式 2：在本地交互审片台网页里点鼠标切换**
   启动审片台（`node src/cli.mjs review --output "./output"`）并打开浏览器链接，点击右上角 **「⚙️ 切换审核模式」**，页面会直观展示 3 档模式的环境就绪状态（✅/⚠️），**点一下卡片即可切换并自动保存**（网页绝不读取或明文存储你的 API Key）。
3. **方式 3：命令行一键切换**
   ```bash
   node src/cli.mjs mode           # 查看当前默认模式
   node src/cli.mjs mode native    # 切换为原生免配模式（默认）
   node src/cli.mjs mode lite      # 切换为云端 API 批量模式
   node src/cli.mjs mode strict    # 切换为本地离线严苛模式
   ```
   单次临时指定模式（不改默认配置）：在 `audit` 后直接加 `--mode lite` 或 `--mode strict` 即可。

### 严审弹性与初期加白说明（使用必看）
本技能默认按照法规与平台明文规则**严格审核**，而各平台在实际治理过程中往往存在一定弹性，可能导致“平台不管但技能判不合规/灰色”。**此现象在使用初期会频繁出现**，属于正常预期——请结合实际投放，通过审片台一键点击「永久加白这句」或在聊天框里自然语言加白，后续同类问题即可自动放行。

---

## 二、 抽帧工具、三系统方案与开发测试环境

### 1. 使用什么工具抽帧？
本技能统一使用 **`ffmpeg` + `ffprobe`** 完成视频时长读取、密集抽帧（默认每秒 4 帧，每 4 秒拼成一张带秒数的 4×4 拼图）、16kHz 单声道音频提取与静音坏片电平检测。

### 2. 彻底零依赖 · 不同操作系统方案
你**不需要提前手动折腾安装 `ffmpeg`**！只需电脑装有 **Node.js 18+**（[nodejs.org](https://nodejs.org/) 下载 LTS 版一路下一步即可）：
* **macOS (Apple Silicon / Intel)**：优先复用系统已装 `ffmpeg`；未安装时首次运行自动下载静态单文件版到 `~/.video-compliance-guard/bin/`（也支持手动 `brew install ffmpeg`）。
* **Windows (x64)**：优先复用系统 `ffmpeg.exe`；未安装时首次运行自动下载静态单文件版到 `%USERPROFILE%\.video-compliance-guard\bin\`（也支持手动 `winget install Gyan.FFmpeg`）。
* **Linux (x64 / arm64)**：优先复用系统 `ffmpeg`；未安装时首次运行自动下载静态单文件版到 `~/.video-compliance-guard/bin/`（也支持手动 `apt/yum install ffmpeg`）。
* 也可随时手动执行 `node src/cli.mjs setup-ffmpeg` 提前完成静态版补齐。

### 3. 开发与测试系统声明
* 本项目全部开发、15+ 项自动化回归测试以及 **2,100+ 条真实电商素材批量实测（近 4,000 次审核与人工复核迭代）**均在 **macOS（Apple Silicon arm64，Mac Studio）+ Node.js + FFmpeg** 环境下完成；
* Windows 与 Linux 的路径兼容、子进程调用及静态 `ffmpeg` 自动下载均已按跨平台标准实现与适配。

---

## 三、 获取技能包与可选配置

### 1. 下载技能包并初始化（默认即 `native` 免配模式）
```bash
git clone https://github.com/baozi-skills/video-compliance-skill.git
cd video-compliance-skill
node src/cli.mjs init --mode native
```
* **如果你只用 `native` 原生免配模式**：到这里已经配完了！直接跳到「第四节」把视频拖进 WorkBuddy 就能审，**不用建 `.env`，不用填任何 API Key**。

### 2. （仅 `lite` 云端批量模式需要）填入你的 API Key
如果你要切到 `lite` 模式跑几十上百条全自动批处理，再在目录里新建 `.env` 文件填入 Key：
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
   * 初期如果遇到某句你们投放实测从没被罚过的话术被判灰/违规，直接说：**“把‘湿水依旧柔韧’加入安全话术白名单，以后这句话直接放行”**。

### 方式 B：命令行直接使用
```bash
# 1. 预审单条视频或整个文件夹（默认只读，绝不动原视频）
node src/cli.mjs audit "./待审视频" --output "./output"

# 2. 画面红线（未成年人/医疗诊室/国旗国徽/低俗画面）默认就会检查；想省钱可跳过，但整片最高只能判灰色
node src/cli.mjs audit "./待审视频" --no-vision --output "./output"

# 3. 强制重审已审过的视频
node src/cli.mjs audit "./待审视频" --force --output "./output"

# 4. 带上自己的违禁词表（forbidden_words_registry.json 格式）
node src/cli.mjs audit "./待审视频" --forbidden-words "./forbidden_words_registry.json" --output "./output"

# 5. 还没拍视频，先审台词（支持 .json / .srt / .txt）
node src/cli.mjs audit-script "./台词.json" --output "./output"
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
* **▶ 秒数按钮**：直接跳到违规的那一秒；
* **✅ 只放行这一条**：只放行这条视频里的这一处，不进白名单，其他问题照常保留；
* **💬 永久加白这句**：加入 `~/.video-compliance-guard/safe-phrases.tsv`，以后所有视频里的这句话都放行，但同片其他问题照常判；
* **✅ 整条视频改判通过**：人工确认整片没问题，并同步写入台账；
* **🛡️ 通过并加白文件**：加入 `~/.video-compliance-guard/safelist.txt`，下次扫描零成本秒过；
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
* `forbidden_words_registry.json`：你的外部违禁词表（放在这里会自动加载）；
* `custom-rules.json`：你的自定义红线词或要关闭的默认规则 ID。

---

## 七、 常见问题（FAQ）

1. **为什么明明平台没管的话术，工具却判了违规/灰色？**  
   工具默认按《广告法》与平台明文规则严格把关，而平台实际执行存在弹性。这在初期很常见，在审片台点一下「永久加白这句」即可，越用越贴合你的真实业务。
2. **中途断网或电脑休眠了怎么办？**  
   直接重新运行 `audit` 命令即可，工具会自动读取 `audit-ledger.tsv` 跳过已审完的视频，断点续跑。
3. **会扫描我电脑上的其他文件夹吗？**  
   绝对不会。工具仅读取你明确传入的单个文件或单个文件夹，且默认只读不删改原文件。
4. **如何更新最新规则库？**  
   我们会不定期采集核验并更新到 GitHub 仓库，只需在仓库目录执行 `git pull` 即可免费同步最新规则库（你的个人白名单在 `~/.video-compliance-guard/`，不会被覆盖）。

---

## 八、 免责声明

本工具及内置规则库基于公开的中国大陆相关法律法规（《中华人民共和国广告法》《反不正当竞争法》《互联网广告管理办法》《明码标价和禁止价格欺诈规定》《直播电商监督管理办法》等）与主流平台公开规则整理，输出结论**仅作为投前合规参考建议，不构成任何法律意见或平台过审保证**。具体实际判定请一律以**监管执法机构认定、各平台最新治理规则及社会公众舆论**为准。
