# Video Compliance Guard · 电商短视频合规审核与预审技能 (`v0.4.0`)

> **经过 2,100+ 条真实电商带货视频素材实测打磨，近 4,000 次审核与人工复核迭代**  
> **支持直接拖入成品视频文件或整个文件夹开审（告别手动提文案/手打字幕）**  
> **专为 8GB 内存普通运营电脑优化 · 三档模式自由切换（支持免配 API Key）· 100% MIT 开源（含本地可视化交互审片台）**  
> 兼容 **WorkBuddy (SkillHub) / GitHub / Claude Code / Codex / Antigravity / Cursor**

📅 **当前内置规则库核验更新时间：`2026-12-21`**（规则库永久免费，不定期同步更新）  
📖 [**【必看】保姆级使用说明与模式切换指南**](./docs/USER-GUIDE.md) ｜ [English README](./README_EN.md) ｜ [PRD 与架构设计](./docs/PRD-and-Architecture.md) ｜ [企业免费官方登记](./COMMERCIAL-AUTH.md)

---

## 🚀 使用说明

### 1. “标准规则库+自定义规则库”越用越贴合你的真实业务口径（上手必看）

- 默认按照“标准规则库”进行严格审核，可能导致“平台不管的违规，本技能却判不合规或灰色”。
- 此类现象在使用初期会频繁出现，属于正常预期，可通过“自定义规则库”优化，方法：【在本地交互审片台点击「永久加白这句」或直接对 AI 说“把某句话加白”，后续同类问题即自动放行，越用越贴合你的真实业务口径。】

### 2. 单条急审与批量文件夹自动扫描（直接输入视频 · 安全只读）

- **单条急审**：无需手动导出文案或手打字幕，直接把单条成品视频（`mp4 / mov / m4v / avi / mkv / flv / wmv / webm`）拖进 WorkBuddy / AI 对话框，说“帮我审一下这条视频”即可。
- **批量自动识别文件夹**：把待审视频统一放入桌面或任意专用文件夹（如 `待审视频/`），直接告诉 AI 文件夹路径（如“批量预审桌面 `待审视频` 文件夹里的所有视频”），工具会自动递归扫描该目录下全部常见视频格式，自动忽略隐藏文件与已隔离的 `违规不可用/` 目录，并支持断点续跑（`lite / strict` 模式）。
- **权限与安全底线**：仅读写你明确指定的单文件或单个文件夹，**绝不扫描全盘**；默认**只读预审**，绝不擅自删除或移动原视频；仅在你明确确认后，才将违规件安全移入当前目录下的 `违规不可用/`（核对字节数，重名自动加 `-v2` 绝不覆盖）。

### 3. 三档模式自由切换（免手动装 `ffmpeg` · 默认零 API Key）

- **开箱即用**：统一使用 `ffmpeg` 抽帧与静音检测，缺 `ffmpeg` 时首次运行自动下载对应系统锁定版（`b6.0`）单文件静态版并做 SHA-256 校验；安装后默认 `native` 免配模式，在 WorkBuddy 中选一个支持看图（多模态）的模型，拖视频进对话框即可开审。
- 🟢 **`native` 原生免配模式（默认推荐 · 8GB 电脑小白首选）**：零 API Key，直接用 WorkBuddy 当前选中的多模态模型审核（消耗你的 WorkBuddy 积分），依然强制过程序违禁词扫描与机械护栏。
- 🔵 **`lite` 云端 API 批量模式（适合 20–500 条批量）**：自备 DeepSeek / 通义千问等 OpenAI 兼容 API Key 全自动批跑，省客户端积分。
- 🔴 **`strict` 本地离线严苛模式（零费用 · 数据不出内网）**：16GB–32GB+ 电脑接本机 Ollama + `whisper-cli`，100% 离线零外部请求。
- **切换方式**：① 对话框直接说“切换到免配/云端API/本地离线模式”；② 本地审片台右上角点「⚙️ 切换审核模式」按钮；③ 命令行 `node src/cli.mjs mode native|lite|strict`。

### 4. 费用/耗时透明计量、重复上传铁证与往期记录查询

- **审前预估 + 审后账单**：开审前自动按视频真实时长与抽帧数预估**质检耗时、Token 用量与参考费用**（也可运行 `node src/cli.mjs estimate <目录>` 零费用先算账）；审后自动回读 API 实报 Token 生成账单，并将**实际耗时与计划预估耗时做对照——偏差超过 ±5% 自动说明原因**。
- **重复素材上传秒抓（防改名/换目录）**：自动为每条已审视频计算 **SHA-256 内容指纹**并入库。即使同一视频被改名或挪到新文件夹重新上传，也能 1 秒识破、默认 **0 费用 / 0 积分** 复用历史结论，并生成「**重复上传铁证对照**」（本次文件 vs 历史首审文件 + 首审时间与结论 + SHA-256 与字节数完全一致），审片台支持一键复制举证文案。
- **审片台查往期与监控目录**：审片台顶部明文展示**台账路径**（支持一键复制），新增**全局搜索框**、**「📜 往期台账记录」**页签与**「📂 文件夹监控日志」**页签；支持运行 `node src/cli.mjs watch <目录>` / `watch-diff <目录>` 记录待审目录的新增、修改、删除与重复上传事件。

### 5. 各操作系统抽帧方案 & 开发测试环境

- **macOS (Apple Silicon / Intel)**：优先复用系统 `ffmpeg` → 缺失时自动下载 SHA-256 校验静态单文件版到 `~/.video-compliance-guard/bin/`（亦可 `brew install ffmpeg`）。
- **Windows (x64)**：优先复用系统 `ffmpeg.exe` → 缺失时自动下载 SHA-256 校验静态单文件版到 `%USERPROFILE%\.video-compliance-guard\bin\`（亦可 `winget install Gyan.FFmpeg`）。
- **Linux (x64 / arm64)**：优先复用系统 `ffmpeg` → 缺失时自动下载 SHA-256 校验静态单文件版到 `~/.video-compliance-guard/bin/`（亦可 `apt/yum install ffmpeg`）。
- **开发与实测系统声明**：全部代码开发、自动化测试及 **2,100+ 条真实电商素材实测**均在 **macOS Apple Silicon（arm64）+ Node.js + FFmpeg** 环境下完成；Windows 与 Linux 已按跨平台标准适配。

### 6. 快速安装与常用命令

```bash
git clone https://github.com/baozi-skills/video-compliance-skill.git
cd video-compliance-skill
node src/cli.mjs init --mode native
node src/cli.mjs doctor
node src/cli.mjs estimate ./待审视频          # 审前零费用预估耗时与费用
node src/cli.mjs audit ./待审视频             # 预审并生成单文件报告与台账
node src/cli.mjs audit-script ./台词.json --json  # 不需要视频，直接预审台词脚本
node src/cli.mjs review --output "./output"  # 启动本地可视化交互审片台
node src/cli.mjs watch ./待审视频             # 实时监控目录变动与重复上传
```

---

## 🧪 已实测验证的模型清单

- ✅ **云端模型实测验证**：`DeepSeek V4.1Flash`
- ✅ **本地离线栈大批量实片验证（2,100+ 条真实电商素材）**：本地 Ollama `qwen4-35b-a3b`（文本盲审法官）+ `qwen3-vl:32b`（视觉红线）+ `whisper-cli`（`ggml-medium.bin`）。

---

## 💡 核心亮点

- **直接审成品视频（告别手动提文案）**：区别于只能查纯文本的违禁词工具，直接拖入 `mp4 / mov` 等视频文件或整个文件夹即可开审，自动同步排查**画面烧录字幕 + 口播语音 + 视觉红线 + 成品静音坏片**。
- **盲审两段式防幻觉**：先纯转写画面字幕（OCR）与口播（ASR），再让文本法官纯文字判罚，杜绝多模态模型“看图编台词”。
- **6 道代码级机械护栏**：逐字引文校验、繁简归一化、弱词防误杀、否定前缀防截断、无字幕/无声直通、自定义白名单永久放行（保存在 `~/.video-compliance-guard/`，升级不丢）。
- **成品无声/静音坏片检测**：自动揪出忘记配音、导片静音的废片。
- **双报告交付**：单文件只读 HTML 报告（双击即看，发群汇报）+ 本地交互式审片台（仅限 `127.0.0.1` + 会话令牌鉴权，边播视频边改判、加白、隔离、查台账与复制重复铁证）。

---

## 📋 `V 0.4.0` 核心更新

1. **默认每秒抽 4 帧**：不再一条视频只抽 6 帧。每 0.25 秒一帧，每 4 秒拼成一张带秒数的 4×4 拼图。旧配置文件里残留的 `frames: 6` 不再生效；确实要用旧方式须写明 `"sampling": "count"`。（**成本提示**：单条视频的抽帧耗时与视觉模型费用随视频时长与 `fps` 线性增长——例如 3 分钟长视频在 4fps 下约 720 帧 ≈ 45 张拼图，长视频建议先跑 `estimate` 预估费用或按需传入 `--fps 2` / `--fps 1`。）
2. **违规点按秒定位**：结果新增 `timeline`，一处问题一条，审片台点秒数直接跳到那一刻。
3. **程序先扫违禁词**：调模型之前先用规则库与外部违禁词表逐句扫描，模型漏报也拦得住。
4. **画面没审完不给过**：跳过画面审核、抽帧不全、视觉接口失败，整片最高只能是灰色。画面红线审核因此改为**默认开启**，云端模式的视觉调用量会比 0.3.0 明显增加，开审前可用 `estimate` 先算账。
5. **加白只放行那一句**：同片其他问题照常保留。审片台分「只放行这一条」（仅本次）和「永久加白这句」。
6. **台词预审**：新增 `audit-script`，没有视频也能审。
7. **旧结论不沿用**：0.3.0 的模型结论会按新标准重审一次；人工放行与文件白名单仍然有效。

### 结果格式（`timeline` 每条）

```json
{
  "id": "f1", "timeSec": 3.71, "startSec": 2, "endSec": 5, "timeSource": "exact",
  "quote": "而且擦完不掉屑", "matched": "不掉屑", "channel": "audio", "channels": ["audio"],
  "verdict": "violation", "ruleId": "FW_REGISTRY", "ruleIds": ["FW_REGISTRY"], "category": "绝对化承诺",
  "reason": "命中「不掉屑」（绝对化承诺）", "suggestion": "把「不掉屑」改成「不易掉屑」", "replacement": "不易掉屑",
  "whitelisted": false, "whitelistScope": null, "source": "prescan"
}
```

- `channel`：`audio` 口播 / `ocr` 画面文字 / `visual` 纯画面。`whitelistScope`：`once` 仅本次 / `permanent` 永久。
- `timeSource`：`exact` 来自字幕或转写时间轴；`estimated` 按语速估算；`model` 是模型给的秒数；`none` 表示没定位到，此时 `timeSec` 为 `null`。
- 云端语音接口多数只返回整段文字，秒数会是估算值。接口支持句级时间戳时，把 `providers.asr.responseFormat` 设为 `"verbose_json"` 可得到准确秒数；本地 `whisper-cli` 自带准确秒数。

### 程序里直接调用台词预审

```js
import { loadConfig, loadRulesBundle } from "./src/config.mjs";
import { auditScript } from "./src/engine.mjs";

const { config } = loadConfig();
config.forbiddenWordsPath = "/path/to/forbidden_words_registry.json"; // 可选
const report = await auditScript(
  { segments: [{ startSec: 0, endSec: 2.5, text: "这款纸擦完不掉屑" }] },
  config,
  loadRulesBundle(config),
  {
    // 可选：接自己的大模型做语义判罚；不传就是零费用纯程序扫描
    // judge: async ({ systemPrompt, userPrompt }) => myLlmJson(systemPrompt, userPrompt),
    // releaseOnce: ["只放行这一次的话术"],
  }
);
// report.verdict、report.lines（逐句结论）、report.timeline（问题清单）
```

---

## 📋 `V 0.3.0` 更新

1. **三档费用 / Token 计量与耗时对照**：新增 `estimate` 审前零费用预估命令；审后自动统计 API 实报 Token 与参考金额，并对照计划与实际质检耗时（偏差超过 ±5% 自动说明原因）。
2. **SHA-256 重复素材秒抓与一键举证**：即使视频改名或换目录重新上传，也能秒级匹配历史指纹、默认零费用跳过，并输出可一键复制的重复上传铁证对照。
3. **交互审片台升级（台账外显 + 往期搜索 + 目录监控日志）**：顶部明文显示台账与指纹库路径，新增全局搜索框、`🔁 重复上传` 筛选、`📜 往期台账记录` 与 `📂 文件夹监控日志`（配套新增 `watch` / `watch-diff` 目录监控命令）。

---

## ⚠️ 免责声明

本技能内置规则库基于公开的中国大陆相关法律法规（《中华人民共和国广告法》《反不正当竞争法》《互联网广告管理办法》《明码标价和禁止价格欺诈规定》《直播电商监督管理办法》等）与主流电商平台公开规则整理，输出结论**仅作为投前合规参考建议，不构成任何法律意见或平台过审保证**。具体实际判定请一律以**监管执法机构认定、各平台最新治理规则及社会公众舆论**为准。所有审核与数据均在用户本地或用户自行指定的接口中运行，本技能不收集、不上传任何用户视频或业务数据。

---

## 🏷️ 署名规范、企业免费官方登记与定制咨询

- **开源协议**：本项目核心引擎、规则库与交互审片台均采用标准 **MIT 协议** 开源，原作者：`baozi-skills`。
- **署名规范**：依据 MIT 协议，凡复制、引用或二次封装本项目脚本或技能包，须保留版权与许可声明，欢迎标注原作者署名与本仓库链接（详见 [NOTICE](./NOTICE)）。
- **企业 / 团队免费官方登记认证**：公司、MCN、代运营团队如需将本工具封装进内部系统或产品，欢迎参与**免费官方登记计划**，1 分钟获取官方登记编号（`VCG-AUTH-YYYY-NNN`）与规则更新提醒：详见 [COMMERCIAL-AUTH.md](./COMMERCIAL-AUTH.md)。
- **💼 企业 / 团队定制部署咨询（收费服务）**：如需 **企业 NAS 24 小时定时自动巡检、多店铺协同工作流、飞书/钉钉群自动告警、私有化部署与团队培训**，欢迎通过 GitHub Issue 或联系作者咨询报价。
