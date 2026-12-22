---
name: "video-compliance-guard"
description: "电商短视频合规审核与违禁词预审工具 v0.2.4（经过 2,100+ 条真实电商带货视频实测打磨，近 4,000 次审核与人工复核迭代）。“标准规则库+自定义规则库”越用越贴合真实业务口径；支持免配 API Key 的 WorkBuddy 原生模式、云端 API 批量模式与 100% 本地离线严苛模式三档自由切换，内置盲审防幻觉、6 道机械护栏防误杀、成品无声检测与本地交互审片台。当用户提到“视频审核”、“合规审核”、“合规预审”、“违禁词”、“极限词”、“广告法”、“抖音带货”、“千川素材”、“投流风控”、“带货视频检测”、“无声检测”时使用。"
---

# Video Compliance Guard v0.2.4（短视频合规预审技能）

> **实战沉淀**：经过 **2,100+ 条真实电商素材实测打磨，近 4,000 次审核与人工复核迭代**（开发与实测环境：**macOS Apple Silicon arm64**）  
> **规则库核验更新时间**：`2026-12-21`（规则库永久免费，不定期同步更新）  
> **彻底零依赖提示**：本技能统一使用 `ffmpeg` + `ffprobe` 进行视频抽帧与静音检测；**首次运行若未检测到本机 `ffmpeg`，脚本将自动下载对应系统（macOS / Windows / Linux）的单文件静态版到 `~/.video-compliance-guard/bin/`**，无需用户手动折腾安装！默认即为 **`native` 原生免配模式（零 API Key）**。完整免责声明见文末。

---

## 一、 首次使用与三档模式引导（重要）

当用户**首次**拖入视频或指定目录，且当前工作目录尚无 `compliance.config.json` 时，先用下面这段简洁选项引导用户选择模式（用户直接回复数字或说“直接审”时，默认走 **1. 原生免配模式**）：

> 欢迎使用 **电商短视频合规预审 v0.2.4**，请选择审核模式（默认推荐 **1**，直接回复数字即可）：
> 1. **原生免配模式（`native` · 推荐小白）**：无需任何 API Key，直接用当前客户端（如 WorkBuddy）自带的多模态模型审核（消耗当前客户端积分），8GB 电脑开箱即用。
> 2. **云端 API 批量模式（`lite` · 适合 20 条以上批量）**：使用你自己配置的云端 OpenAI 兼容接口（如 DeepSeek / 通义千问），全自动批跑、省客户端积分。
> 3. **本地离线严苛模式（`strict` · 零费用不出内网）**：使用本机 Ollama + `whisper-cli` 100% 离线运行（建议 ≥16GB 内存）。

选定后运行以下命令记住偏好（后续再拖视频直接开审，不再反复提问）：
```bash
node src/cli.mjs mode native   # 或 lite / strict
```

**随时切换模式**：用户只要在对话里说“切换到免配模式 / 切换到云端 API 模式 / 切换到本地离线模式”，直接执行 `node src/cli.mjs mode <native|lite|strict>` 即可生效；也可在本地交互审片台右上角点击「⚙️ 切换审核模式」可视化切换。

---

## 二、 审前安全承诺与体检

1. 运行环境体检：
   ```bash
   node src/cli.mjs doctor
   ```
2. 审前明确告知用户：
   - 仅读取用户明确提供的单文件或单个指定文件夹，**绝不扫描全盘**；
   - 默认运行**只读预审模式**，绝不擅自删除或移动原视频；
   - 使用 `native` 模式时，提醒用户在当前客户端中选择**支持看图（多模态）的模型**以准确读取视频关键帧；
   - **严审弹性与初期加白提示**：本技能默认按法规与明文规则严格审核，平台实际治理存在弹性，初期可能频繁出现“平台不管但技能判不合规/灰色”，请引导用户结合实测将已验证表述加入本地白名单，后续同类问题即自动放行。
   - **已实测验证模型参考**：开发与复核环节已实测验证 **DeepSeek** API，本地离线栈已在 **2,100+ 条真实电商素材（近 4,000 次审核与人工复核）** 上验证过 Ollama `qwen4-35b-a3b`（文本盲审）+ `qwen3-vl:32b`（视觉红线）+ `whisper-cli` (`ggml-medium.bin`)；逻辑上其他同等能力的多模态与文本大模型均可使用。

---

## 三、 执行审核流程（按当前模式分支）

### 分支 A：`native` 原生免配模式（默认 · 零 API Key）
1. **第 1 步（本地抽帧 + 静音检测，零外部调用）**：
   ```bash
   node src/cli.mjs prepare "<视频路径或待审文件夹>" --output "./output"
   ```
2. **第 2 步（宿主 Agent 盲审两段式，消耗当前客户端积分）**：
   - 读取 `./output/native-prepare.json`，获取每个视频的 `frames` 截图路径、本地已有 `asrText` 与内置 `rulesSummary`、`safePhrases`；
   - **盲审原则**：先逐帧纯转写画面可见文字（不带规则词表，禁止脑补），再结合口播文本对照规则清单做出判定，输出标准 JSON 文件 `./output/native-judgments.json`（每条含 `id`, `file`, `ocrText`, `asrText`, `verdict`, `rules`, `quote`, `evidence`, `fixHint`）。
3. **第 3 步（强制过 6 道代码级机械护栏 + 自动出报告与台账）**：
   ```bash
   node src/cli.mjs finalize "./output/native-judgments.json" --output "./output"
   ```

### 分支 B：`lite` 云端 API 批量模式 / `strict` 本地离线模式
```bash
# 单条或批量预审（默认只读）
node src/cli.mjs audit "<视频路径或待审文件夹>" --mode lite --output "./output"

# 本地离线严苛模式（Ollama + whisper-cli，严禁外传音频）
node src/cli.mjs audit "<视频路径或待审文件夹>" --mode strict --with-vision --output "./output"
```

---

## 四、 审后交付、交互审片台与安全隔离

1. 向用户汇报红绿灯统计（🟢通过 / 🟡灰色待复核 / 🔴高风险违规），若含 🔇 成品无声音提醒须单独点出。
2. 提供单文件静态报告：`./output/compliance-report.html`（双击即可打开）。
3. 启动本地可视化交互审片台（播片、一键放行/加白/隔离、右上角可切换三档模式）：
   ```bash
   node src/cli.mjs review --output "./output"
   ```
4. 自然语言加白（存放于 `~/.video-compliance-guard/`，不污染技能仓库）：
   ```bash
   node src/cli.mjs allow-phrase "<安全话术>" --note "<原因>"
   node src/cli.mjs allow-file "<视频绝对路径>"
   ```
5. 两阶段安全隔离（必须先预览，用户确认后再 `--apply`）：
   ```bash
   node src/cli.mjs isolate --output "./output"
   node src/cli.mjs isolate --output "./output" --apply
   ```

---

## 免责声明

本技能规则库基于中国大陆公开法律法规（《广告法》《反不正当竞争法》《互联网广告管理办法》《明码标价和禁止价格欺诈规定》《直播电商监督管理办法》等）与主流平台公开规则评判，**仅作为投前合规建议，不构成法律意见或过审保证**，具体实际判定请一律以**执法机构、平台治理与社会公众舆论**为准。

## 署名与企业登记提示

- 本技能遵循 MIT 协议（原作者：`Gaoqian-lab`），复制、引用或二次封装须保留版权与许可声明，欢迎标注官方仓库链接 `https://github.com/Gaoqian-lab/video-compliance-skill`。
- 公司/企业封装可按 `COMMERCIAL-AUTH.md` 免费参与官方登记计划获取编号（`VCG-AUTH-YYYY-NNN`）与规则更新提醒。
