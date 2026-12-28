---
name: "video-compliance-guard"
description: "电商短视频合规审核与违禁词预审工具 v0.4.0（经过 2,100+ 条真实电商带货视频实测打磨，近 4,000 次审核与人工复核迭代）。“标准规则库+自定义规则库”越用越贴合真实业务口径；支持免配 API Key 的 WorkBuddy 原生模式、云端 API 批量模式与 100% 本地离线严苛模式三档自由切换，默认每秒抽 4 帧、程序逐句扫违禁词、违规点按秒定位，也能不带视频直接预审台词脚本；内置盲审防幻觉、机械护栏防误杀、成品无声检测与本地交互审片台。当用户提到“视频审核”、“台词预审”、“脚本审核”、“合规审核”、“合规预审”、“违禁词”、“极限词”、“广告法”、“抖音带货”、“千川素材”、“投流风控”、“带货视频检测”、“无声检测”时使用。"
---

# Video Compliance Guard v0.4.0（短视频合规预审技能）

> **实战沉淀**：经过 **2,100+ 条真实电商素材实测打磨，近 4,000 次审核与人工复核迭代**（开发与实测环境：**macOS Apple Silicon arm64**）  
> **规则库核验更新时间**：`2026-12-21`（规则库永久免费，不定期同步更新）  
> **彻底零依赖提示**：本技能统一使用 `ffmpeg` + `ffprobe` 进行视频抽帧与静音检测；**首次运行若未检测到本机 `ffmpeg`，脚本将自动下载对应系统（macOS / Windows / Linux）的单文件静态版到 `~/.video-compliance-guard/bin/`**，无需用户手动折腾安装！默认即为 **`native` 原生免配模式（零 API Key）**。完整免责声明见文末。

---

## 一、 首次使用与三档模式引导（重要）

当用户**首次**拖入视频或指定目录，且当前工作目录尚无 `compliance.config.json` 时，先用下面这段简洁选项引导用户选择模式（用户直接回复数字或说“直接审”时，默认走 **1. 原生免配模式**）：

> 欢迎使用 **电商短视频合规预审 v0.4.0**，请选择审核模式（默认推荐 **1**，直接回复数字即可）：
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
   - 读取 `./output/native-prepare.json`。每个视频有 `sheets`（4×4 拼图，每张 16 格 = 4 秒，`times` 是每格秒数，格子上方黑条里的黄色数字也是秒数）、`frames`（逐帧原图，拼图看不清时再翻）、`asrSegments` / `asrText`、`rulesSummary`（`visual: true` 的是画面红线规则）与 `safePhrases`；
   - **必须看完每一张拼图**，并在 `reviewedSheets` 里如实填写看过的拼图序号。少看一张、没填 `visionVerdict`，程序都会把整片压到 `gray`，不可能判 `pass`；
   - **盲审原则**：先逐格纯转写画面可见文字（不带规则词表，禁止脑补），再结合口播对照规则逐句判定，**每个问题句单独一条**；
   - 输出 `./output/native-judgments.json`：
   ```json
   {
     "batchId": "照抄清单里的 batchId",
     "items": [{
       "id": "native_1_xxx",
       "ocrStatus": "completed",
       "ocrSegments": [{ "startSec": 1.25, "endSec": 2.5, "text": "逐字转写", "layer": "subtitle" }],
       "asrStatus": "completed",
       "asrSegments": [{ "startSec": 0, "endSec": 2.1, "text": "逐字口播" }],
       "verdict": "violation",
       "findings": [{ "timeSec": 1.25, "channel": "ocr", "verdict": "violation", "rules": ["R3"], "quote": "逐字原文", "evidence": "原因", "fixHint": "替换说法" }],
       "visionVerdict": "pass",
       "visionFindings": [],
       "reviewedSheets": [1, 2, 3]
     }]
   }
   ```
   - `ocrStatus` / `asrStatus` 确认没有文字或没有口播时填 `confirmed_empty`；`layer` 用 `subtitle` / `package`（包装印刷字）/ `other`；清单里已有 `asrSegments` 且无需更正时可省略口播字段。
3. **第 3 步（程序逐句扫违禁词 + 机械护栏 + 自动出报告与台账）**：
   ```bash
   node src/cli.mjs finalize "./output/native-judgments.json" --output "./output"
   ```

### 分支 B：`lite` 云端 API 批量模式 / `strict` 本地离线模式
```bash
# 单条或批量预审（默认只读）
node src/cli.mjs audit "<视频路径或待审文件夹>" --mode lite --output "./output"

# 本地离线严苛模式（Ollama + whisper-cli，严禁外传音频）
node src/cli.mjs audit "<视频路径或待审文件夹>" --mode strict --output "./output"
```
- 默认每秒抽 4 帧并做画面红线审核；`--fps N` 可改抽帧密度，`--no-vision` 可跳过画面红线（跳过后整片最高只能是 🟡 灰色）。注意：单条耗时与视觉调用成本随视频时长和 `fps` 线性增长（如 3 分钟视频 ≈ 45 张 4×4 拼图），长视频建议先执行 `estimate` 预估或按需调低 `--fps`。
- 外部违禁词表：任一审核命令加 `--forbidden-words <forbidden_words_registry.json>`，或写进配置 `forbiddenWordsPath`，或放到 `~/.video-compliance-guard/forbidden_words_registry.json` 自动加载。

### 分支 C：只审台词 / 脚本（不需要视频文件）
```bash
node src/cli.mjs audit-script "<台词.json|.srt|.txt>" --json              # 零费用，程序逐句扫词
node src/cli.mjs audit-script "<台词.json>" --with-llm --mode lite --json  # 再加一遍文本模型语义判罚
```
- 台词 JSON 写法：`{"segments":[{"startSec":0,"endSec":2.5,"text":"第一句"}]}`；没有秒数时按语速估算，并标 `timeSource: "estimated"`。
- 不加 `--with-llm` 时，`pass` 只表示没有违禁词，不代表语义合规（报告里 `channels.semantic` 为 `skipped`）。

---

## 四、 审后交付、交互审片台与安全隔离

1. 向用户汇报红绿灯统计（🟢通过 / 🟡灰色待复核 / 🔴高风险违规），若含 🔇 成品无声音提醒须单独点出。
2. 提供单文件静态报告：`./output/compliance-report.html`（双击即可打开）。
3. 启动本地可视化交互审片台（播片、点秒数直跳违规点、逐条放行/永久加白/隔离、右上角可切换三档模式）：
   ```bash
   node src/cli.mjs review --output "./output"
   ```
4. 自然语言加白（**永久**生效，存放于 `~/.video-compliance-guard/`，不污染技能仓库；只放行这句话本身，同片其他问题照常判。只想放行一次时，用审片台的「只放行这一条」或 `audit-script --release-once`）：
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

- 本技能遵循 MIT 协议（原作者：`baozi-skills`），复制、引用或二次封装须保留版权与许可声明，欢迎标注官方仓库链接 `https://github.com/baozi-skills/video-compliance-skill`。
- 公司/企业封装可按 `COMMERCIAL-AUTH.md` 免费参与官方登记计划获取编号（`VCG-AUTH-YYYY-NNN`）与规则更新提醒。
