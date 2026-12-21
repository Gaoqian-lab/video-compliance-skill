# Video Compliance Guard · 电商短视频多模态合规预审技能

> **面向中国大陆电商投流短视频的开源合规预审 Agent Skill + 本地可视化交互审片台**  
> 专为 **8GB 内存普通运营电脑** 优化 · 盲审两段式防幻觉 · 代码级机械护栏防误杀 · **100% MIT 开源（含审片台）**  
> 兼容 **GitHub / WorkBuddy / DSH / Claude Code / Codex / Antigravity / Cursor**

📅 **当前内置规则库核验更新时间：`2026-12-21`**（规则库永久免费，每月采集更新一次）  
📖 [保姆级使用说明（小白必看）](./docs/USER-GUIDE.md) ｜ [English README](./README_EN.md) ｜ [PRD 与架构设计](./docs/PRD-and-Architecture.md) ｜ [企业免费封装授权指南](./COMMERCIAL-AUTH.md)

---

## ⚠️ 重要免责声明与使用说明

1. **评判依据与最终裁量**：本技能内置规则库基于公开的中国大陆相关法律法规（《中华人民共和国广告法》《反不正当竞争法》《互联网广告管理办法》《明码标价和禁止价格欺诈规定》《直播电商监督管理办法》等）与主流电商平台公开规则整理，输出结论**仅作为投前合规参考建议，不构成任何法律意见或平台过审保证**。具体实际判定请一律以**监管执法机构认定、各平台最新治理规则及社会公众舆论**为准。
2. **严审弹性与初期加白机制**：本技能默认按照相关法律法规与平台明文规则进行**严格审核**；而各平台在实际治理执行过程中往往存在一定弹性，可能导致“平台不管的违规，本技能却判不合规或灰色”。**此类现象在使用初期会频繁出现**，属于正常预期——请结合实际投放情况人工更新本地白名单（话术/文件加白），后续同类问题即自动放行。

---

## ✨ 为什么不是普通的“提示词审核脚本”？

市面上常见做法是把“违规词表 + 视频截图”一起丢给多模态大模型，结果模型极易**看图脑补出画面里根本不存在的违规词**，导致大量好素材被误杀。

本项目采用经过上千条真实电商素材验证的工程架构：
1. **盲审两段式防幻觉**：Pass 1（OCR + ASR）完全不给规则词表，只做逐字转写；Pass 2（文本法官）**永不看图**，只依据转写文本判罚。
2. **6 道代码级机械护栏（防误杀）**：
   * `QUOTE_UNVERIFIED`：判违规必须有逐字原文引文（支持繁简与空白容错），否则自动降灰；
   * `QUOTE_NO_KEYWORD`：引文必须命中规则关键词，杜绝 OCR 乱码触发违规；
   * `MODEL_GUESSING`：模型理由出现“疑似/乱码/可能/推测”一律降灰，绝不瞎判；
   * `NEG_OCR_TRUNC`：OCR 吞掉“零/无/不”否定前缀时，自动对照口播原句纠偏；
   * `NO_SUBTITLE` & 噪声过滤：自动剔除纯数字/单字/重复字符噪声；
   * 🔇 **成品无声音检测**：自动抓出无音轨或整片静音（< -55 dB）的哑巴成品，单独提醒、不误改合规结论。
3. **单文件静态 HTML 报告 + 本地可视化交互审片台（全开源）**：
   * 审完自动生成单文件 `compliance-report.html`（双击即开，方便直接发群/发剪辑师）；
   * 一行命令启动本地交互审片台，网页内直接**播片、一键放行、一键加白话术/文件、一键安全隔离**。
4. **个人私库与技能包彻底分离**：你的个人自定义规则与白名单存放在本机独立的 `~/.video-compliance-guard/` 目录中，**与 API Key 一样绝不混入技能包**。

---

## 💻 使用条件（两档模式 · 跨 macOS / Windows / Linux）

| 项目 | 🟢 Lite 轻量档（默认推荐 · 8GB 电脑可用） | 🔴 Strict 本地严苛档（可选 · 离线零成本） |
| :--- | :--- | :--- |
| **硬件要求** | **8GB 内存普通笔记本即可**（峰值内存 < 150MB） | 16GB–32GB+ 内存（建议 Apple Silicon 或独立 GPU） |
| **必备软件** | Node.js 18+、`ffmpeg` | 同左 + `Ollama` + 可选 `whisper-cli` |
| **模型与成本** | 自备 1 个云端 API Key（DeepSeek / 通义千问 / 硅基流动 / OpenAI 兼容，约几分钱/条） | 100% 本地离线，**零 API 费、数据不出内网** |
| **权限与隐私** | **仅读写你明确提供的文件或单个指定文件夹**，绝不扫全盘、默认绝不删改原视频 | 同左 |

---

## 🚀 3 分钟快速上手

### 1. 安装（多平台通用）
* **GitHub / 命令行**：
  ```bash
  git clone https://github.com/Gaoqian-lab/video-compliance-skill.git
  cd video-compliance-skill
  node src/cli.mjs init --mode lite
  ```
* **WorkBuddy**：将本仓库打包为 `.zip`（顶层含 `SKILL.md`），在客户端「专家·技能·连接器 → 上传技能」导入，或放入 `~/.workbuddy/skills/`。
* **DSH / Claude Code / Codex / Antigravity**：将本仓库放入对应的 `skills/` 目录即可自动加载 `SKILL.md`。

### 2. 配置 API Key（Lite 档）
在项目根目录新建 `.env`（已被 `.gitignore` 忽略，永不上传）：
```bash
DEEPSEEK_API_KEY=你的DeepSeekKey
DASHSCOPE_API_KEY=你的通义千问VLKey
# 可选：用于云端口播转写（不配时可改用本地 whisper-cli）
SILICONFLOW_API_KEY=你的语音转写Key
```
运行一键体检确认环境就绪：
```bash
node src/cli.mjs doctor
```

### 3. 开始审核（默认只读，不动原文件）
```bash
# 审核单条视频或整个文件夹
node src/cli.mjs audit "./待审视频" --output "./output"

# 如需额外检查画面红线（未成年人/医疗诊室/违禁符号等）
node src/cli.mjs audit "./待审视频" --with-vision --output "./output"
```

### 4. 查看报告 & 启动交互审片台
* **直接看报告**：双击打开 `./output/compliance-report.html`。
* **网页播片 + 一键改判/加白/隔离**：
  ```bash
  node src/cli.mjs review --output "./output"
  # 浏览器打开 http://127.0.0.1:8911
  ```
* **命令行批量安全隔离**（先预览，确认后加 `--apply`）：
  ```bash
  node src/cli.mjs isolate --output "./output"
  node src/cli.mjs isolate --output "./output" --apply
  ```

---

## 🏷️ 署名规范、企业免费授权与定制咨询

* **开源协议**：本项目核心引擎、规则库与交互审片台均采用 **MIT 协议** 开源，原作者：`Gaoqian-lab`。
* **署名规范**：依据 MIT 协议，凡复制、引用或二次封装本项目脚本或技能包，须保留版权与许可声明，欢迎标注原作者署名与本仓库链接（详见 [NOTICE](./NOTICE)）。
* **企业 / 团队免费官方登记认证**：公司、MCN、代运营团队如需将本工具封装进内部系统或产品，欢迎参与**免费官方登记计划**，1 分钟获取官方登记编号（`VCG-AUTH-YYYY-NNN`）与月度规则更新提醒：详见 [COMMERCIAL-AUTH.md](./COMMERCIAL-AUTH.md)。
* **💼 企业 / 团队定制部署咨询（收费服务）**：
  * 如需 **企业 NAS 24 小时定时自动巡检、多店铺协同工作流、飞书/钉钉群自动告警、私有化部署与团队培训**，欢迎通过 GitHub Issue 或联系作者咨询报价。
