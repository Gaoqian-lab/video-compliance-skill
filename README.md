# Video Compliance Guard · 电商短视频多模态合规预审技能

> **经过 2,100+ 条真实电商素材实测打磨，近 4,000 次审核与人工复核迭代**  
> **专为 8GB 内存普通运营电脑优化 · 三档模式自由切换（支持免配 API Key）· 100% MIT 开源（含本地可视化交互审片台）**  
> 兼容 **WorkBuddy (SkillHub) / GitHub / DSH / Claude Code / Codex / Antigravity / Cursor**

📅 **当前内置规则库核验更新时间：`2026-12-21`**（规则库永久免费，不定期同步更新）  
📖 [**【必看】保姆级使用说明与模式切换指南**](./docs/USER-GUIDE.md) ｜ [English README](./README_EN.md) ｜ [PRD 与架构设计](./docs/PRD-and-Architecture.md) ｜ [企业免费官方登记](./COMMERCIAL-AUTH.md)

---

## 🚀 【醒目】使用说明 · 彻底零依赖 10 秒上手与三档模式切换

> **💡 彻底零依赖 · 免装 ffmpeg · 免配 API Key！**  
> 1. **抽帧工具与自动补齐**：本技能统一使用 **`ffmpeg` + `ffprobe`** 进行视频抽帧、音频提取与静音坏片检测。**首次运行若未检测到系统已装 `ffmpeg`，脚本将自动下载对应系统的单文件静态版到用户独立目录**（macOS/Linux：`~/.video-compliance-guard/bin/`，Windows：`%USERPROFILE%\.video-compliance-guard\bin\`），无需手动安装，用户几乎零感知！  
> 2. **默认零 API Key**：安装后默认处于 **`native` 原生免配模式**——在 WorkBuddy 中选一个支持看图（多模态）的模型，直接把视频拖进对话框就能审核！

### 各操作系统抽帧适配方案与开发测试环境
* **macOS (Apple Silicon / Intel)**：优先复用系统 `ffmpeg` → 缺失时自动拉取静态单文件版到 `~/.video-compliance-guard/bin/`（亦可手动 `brew install ffmpeg`）。
* **Windows (x64)**：优先复用系统 `ffmpeg.exe` → 缺失时自动拉取静态单文件版到 `%USERPROFILE%\.video-compliance-guard\bin\`（亦可手动 `winget install Gyan.FFmpeg`）。
* **Linux (x64 / arm64)**：优先复用系统 `ffmpeg` → 缺失时自动拉取静态单文件版到 `~/.video-compliance-guard/bin/`（亦可手动 `apt/yum install ffmpeg`）。
* **开发与实测系统声明**：本项目全部开发、自动化测试与 **2,100+ 条真实电商素材批量实测**均在 **macOS（Apple Silicon arm64，Mac Studio）+ Node.js + FFmpeg** 环境下完成；Windows 与 Linux 的路径处理、命令调用及静态 `ffmpeg` 自动补齐已按跨平台标准适配。

### 1. 三档模式自由切换（跨 macOS / Windows / Linux）

| 模式 | 适合人群与电脑配置 | 是否需要 API Key | 实际模型与成本 |
| :--- | :--- | :--- | :--- |
| **🟢 `native` 原生免配模式（默认推荐）** | **8GB 电脑 / 电商运营小白**，日常 1–20 条快审 | **不需要（零配置）** | 直接调用你在 **WorkBuddy / AI 客户端里当前选中的多模态模型**（消耗当前客户端积分） |
| **🔵 `lite` 云端 API 批量模式** | **8GB 电脑 / 批量审 20–500 条**，想省客户端积分 | 自备 OpenAI 兼容 API Key | 调用自配 DeepSeek / 通义千问等云端接口（约几分钱/条） |
| **🔴 `strict` 本地离线严苛模式** | **16GB–32GB+ 电脑 / 公司内网**，零费用不出内网 | **不需要（100% 离线）** | 本机 Ollama + `whisper-cli`，零 API 费用、数据不出本机 |

### 2. 三种极简切换方式
* **方式 A（对话里一句话切换）**：直接跟 AI 说*“切换到原生免配模式 / 切换到云端 API 批量模式 / 切换到本地离线模式”*；
* **方式 B（审片台网页点鼠标切换）**：打开本地审片台，点击右上角 **「⚙️ 切换审核模式」** 卡片一键切换并保存；
* **方式 C（命令行一键切换）**：
  ```bash
  node src/cli.mjs mode native   # 原生免配模式（默认）
  node src/cli.mjs mode lite     # 云端 API 批量模式
  node src/cli.mjs mode strict   # 本地离线严苛模式
  ```

### 3. “标准规则库+自定义规则库”越用越贴合你的真实业务口径（上手必看）
1、默认按照“标准规则库”进行严格审核，可能导致“平台不管的违规，本技能却判不合规或灰色”。  
2、此类现象在使用初期会频繁出现，属于正常预期，可通过“自定义规则库”优化，方法：  
【在本地交互审片台点击「加入安全话术白名单」或直接对 AI 说“把某句话加白”，后续同类问题即自动放行，越用越贴合你的真实业务口径。】

### 4. 单条急审与批量文件夹自动扫描（安全只读）
* **单条急审**：直接把单条视频拖进 WorkBuddy / AI 对话框，说*“帮我审一下这条视频”*即可。
* **批量自动识别文件夹**：把待审视频统一放入桌面或任意专用文件夹（如 `待审视频/`），直接告诉 AI 文件夹路径，工具会自动递归扫描全部常见视频格式（`mp4 / mov / m4v / avi / mkv / flv / wmv / webm`），自动忽略隐藏文件与已隔离的 `违规不可用/` 目录，并支持断点续跑（`lite` / `strict` 模式）。
* **权限与安全底线**：仅读写你明确指定的单文件或单个文件夹，绝不扫描全盘；默认只读预审，绝不擅自删除或移动原视频。

### 5. 快速安装与运行
* **WorkBuddy / SkillHub**：搜索 `video-compliance-guard` 一键安装（或上传 `.zip` 技能包），只需本机有 `Node.js 18+`，**缺 `ffmpeg` 会首次自动静默下载静态单文件版**，无需配置任何 API Key，在 WorkBuddy 中选一个支持看图（多模态）的模型拖入视频直接开审！
* **GitHub / 命令行**：
  ```bash
  git clone https://github.com/Gaoqian-lab/video-compliance-skill.git
  cd video-compliance-skill
  node src/cli.mjs init --mode native
  node src/cli.mjs doctor
  # 如需提前手动触发静态版 ffmpeg 下载：
  node src/cli.mjs setup-ffmpeg
  ```
* **（仅 `lite` 批量模式需要）配置 `.env`**：
  ```bash
  DEEPSEEK_API_KEY=你的DeepSeekKey
  DASHSCOPE_API_KEY=你的通义千问VLKey
  # 可选：用于云端口播转写（不配时可改用本地 whisper-cli）
  SILICONFLOW_API_KEY=你的语音转写Key
  ```
* **查看报告 & 启动本地可视化交互审片台**：
  * 审完双击打开 `./output/compliance-report.html`（单文件红绿灯报告，可直接发群/发剪辑师）；
  * 运行 `node src/cli.mjs review --output "./output"` 启动本地交互审片台（网页播片 + 一键放行/加白/隔离 + 右上角切换三档模式）；
  * 命令行批量安全隔离：`node src/cli.mjs isolate --output "./output"`（先预览，确认后加 `--apply`）。

---

## ✨ 为什么不是普通的“提示词查违禁词”脚本？

本项目基于 **2,100+ 条真实电商素材实测打磨，近 4,000 次审核与人工复核迭代**沉淀而成：
1. **盲审两段式防幻觉**：OCR/ASR 提取阶段完全不给规则词表；判罚法官**永不看图**，从机制上杜绝模型“看图脑补不存在的违规词”。
2. **6 道代码级机械护栏（防误杀）**：
   * `QUOTE_UNVERIFIED`：判违规必须有逐字原文引文（支持繁简与空白容错），否则自动降灰；
   * `QUOTE_NO_KEYWORD`：引文必须命中规则关键词，杜绝 OCR 乱码误杀；
   * `MODEL_GUESSING`：模型理由出现“疑似/乱码/可能/推测”一律降灰；
   * `NEG_OCR_TRUNC`：OCR 吞掉“零/无/不”否定前缀时，自动对照口播原句纠偏；
   * `NO_SUBTITLE` & 噪声过滤：自动剔除纯数字/单字/重复字符噪声；
   * 🔇 **成品无声音检测**：自动抓出无音轨或整片静音（< -55 dB）的哑巴成品，单独提醒、不误改合规结论。
3. **个人私库与技能包彻底分离**：你的自定义白名单存放在本机独立的 `~/.video-compliance-guard/`，绝不混入技能包；默认只读，绝不扫全盘或擅自删改原视频。

---

## 🧪 已实测验证的模型清单

* **✅ 云端模型实测验证（DeepSeek）**：本审核工具最早在 OpenClaw 中调用 **DeepSeek** 开发并逐条参与测试与复核，等同于已实测跑通 DeepSeek API 的合规判罚能力；逻辑上其他同等能力的多模态与文本大模型（如通义千问、Kimi、GLM、Claude、GPT、Gemini 等 OpenAI 兼容接口及 WorkBuddy 内置模型）均可直接使用。
* **✅ 本地离线栈大批量实片验证（2,100+ 条真实素材）**：
  * **文本盲审法官**：本地 Ollama `qwen4-35b-a3b`（踩坑提醒：**勿用视觉模型跑纯文本判罚**，部分 VL 模型收纯文本会返回空串）；
  * **视觉红线通道**：本地 Ollama `qwen3-vl:32b`；
  * **本地离线语音转写**：`whisper-cli`（`whisper.cpp`）+ **`ggml-medium.bin`**（中文推荐，比 `ggml-small.bin` 少大量同音错字）。

---

## 📋 版本更新记录（V 0.2.1 相对初代 V 0.1.0）
* **新增彻底零依赖方案**：首次运行发现缺少 `ffmpeg`/`ffprobe` 时，自动下载当前系统（macOS/Windows/Linux）单文件静态版到 `~/.video-compliance-guard/bin/`，新增 `setup-ffmpeg` 命令。
* **新增 `native` 原生免配模式（默认）**：新增 `prepare` / `finalize` 流程，无需配置任何 API Key，直接调用 WorkBuddy/AI 客户端自带多模态模型并强制过 6 道代码级机械护栏。
* **新增三档模式自由切换**：支持 `native` / `lite` / `strict` 自由切换（对话一句话切换 + 本地审片台右上角「⚙️ 切换审核模式」卡片点选 + 命令行 `mode` 命令）。
* **文档与实测透明化**：将使用说明置顶醒目展示、免责声明独立成节；如实写明 macOS Apple Silicon 开发测试环境、2,100+ 条真实素材实测规模，以及 DeepSeek API 与本地 Ollama 实测模型清单。

---

## ⚠️ 免责声明

本技能内置规则库基于公开的中国大陆相关法律法规（《中华人民共和国广告法》《反不正当竞争法》《互联网广告管理办法》《明码标价和禁止价格欺诈规定》《直播电商监督管理办法》等）与主流电商平台公开规则整理，输出结论**仅作为投前合规参考建议，不构成任何法律意见或平台过审保证**。具体实际判定请一律以**监管执法机构认定、各平台最新治理规则及社会公众舆论**为准。

---

## 🏷️ 署名规范、企业免费官方登记与定制咨询

* **开源协议**：本项目核心引擎、规则库与交互审片台均采用标准 **MIT 协议** 开源，原作者：`Gaoqian-lab`。
* **署名规范**：依据 MIT 协议，凡复制、引用或二次封装本项目脚本或技能包，须保留版权与许可声明，欢迎标注原作者署名与本仓库链接（详见 [NOTICE](./NOTICE)）。
* **企业 / 团队免费官方登记认证**：公司、MCN、代运营团队如需将本工具封装进内部系统或产品，欢迎参与**免费官方登记计划**，1 分钟获取官方登记编号（`VCG-AUTH-YYYY-NNN`）与规则更新提醒：详见 [COMMERCIAL-AUTH.md](./COMMERCIAL-AUTH.md)。
* **💼 企业 / 团队定制部署咨询（收费服务）**：如需 **企业 NAS 24 小时定时自动巡检、多店铺协同工作流、飞书/钉钉群自动告警、私有化部署与团队培训**，欢迎通过 GitHub Issue 或联系作者咨询报价。
