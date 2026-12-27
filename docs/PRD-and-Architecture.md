# Video Compliance Guard Skill — PRD 与架构契约（v0.1）

> **产品定位**：面向电商短视频（聚焦中国大陆，架构可扩展全球）的多模态合规预审 Agent Skill。  
> **核心价值**：专为 **8GB 内存普通运营电脑** 优化；盲审两段式防幻觉 + 代码级机械护栏防误杀 + 单文件红绿灯 HTML 报告，兼顾 **GitHub / WorkBuddy / DSH / Claude Code / Codex / Antigravity**。

---

## 1. 重要免责声明（强制内嵌于 README / SKILL / 每份审核报告）

> **免责声明与使用说明**：
> 1. **合规参考与最终裁量**：本工具及内置规则库仅基于公开的中国大陆相关法律法规（如《广告法》《反不正当竞争法》《互联网广告管理办法》《明码标价和禁止价格欺诈规定》《直播电商监督管理办法》等）与主流电商平台公开规则整理，输出结论**仅作为投前合规参考建议，不构成任何法律意见或平台过审保证**。法规与平台治理口径随时动态变化，实际合规判定请一律以**监管执法机构认定、各平台最新治理规则及社会公众舆论**为准。
> 2. **严格度差异与初期加白机制**：本技能默认按照相关法律法规与平台明文规则进行**严格审核**；而各平台在实际治理执行过程中往往存在一定弹性，因此可能出现“平台实际未处罚、但本技能判定不合规/灰色”的情况。**此类现象在接入使用初期会较为频繁**，属于正常预期——请结合自身投放实测，通过自然语言或配置文件将已验证可放行的特殊表达加入本地白名单（`safe-phrases.tsv` / `custom-rules.json`），后续同类问题即可自动放行，越用越贴合你的真实业务口径。

---

## 2. 目标用户与硬件约束

| 档位 | 目标人群 | 硬件要求 | 外部依赖 | 推理方式 |
| :--- | :--- | :--- | :--- | :--- |
| **Lite 轻量档（默认）** | 电商运营、投手、WorkBuddy / DSH 用户 | **8GB 内存普通笔记本即可**（峰值内存 < 150MB） | 仅需 `ffmpeg` + Node.js 18+ | 云端 OpenAI 兼容 API（DeepSeek / 通义千问 / Gemini / 硅基流动等） |
| **Strict 严苛档（可选）** | MCN、大卖家、内网批量审核 | 16GB–32GB+ 内存 / Apple Silicon 或 GPU | 可选叠加 `Ollama` + `whisper-cli` + `RapidOCR` / macOS Vision | 本地离线零 API 费用 + 双引擎 OCR 仲裁 + 包装/字幕坐标分离 |

---

## 3. 安全与权限边界（打消用户顾虑）

1. **绝不申请全盘权限**：支持两种投喂方式——① 直接拖入聊天框/传单文件路径；② 指定单一待审文件夹（如 `待审视频/`）。
2. **默认只读（Dry-Run）**：默认扫描绝不修改、移动、删除原视频。
3. **两阶段安全隔离**：仅当用户明确确认执行 `isolate --apply` 时，才在当前目录内新建 `违规不可用/`，先核源字节数 → 移动（重名自动加 `-v2` 防覆盖）→ 核目标字节数 → 追加可回滚台账。
4. **隐私透明**：明确告知仅将抽出的低清关键帧与音频文本发往用户自行配置的 API（Strict 档完全不出本机）。

---

## 4. 审核前 / 中 / 后交互体验

* **审核前**：汇报发现的视频总数、当前档位（Lite/Strict）、启用的规则包及**核验日期**、预估耗时与大致 API 费用，并确认处于“只读模式”。
* **审核中**：逐条打印进度 `[3/20] 正在检测 xxx.mp4 (抽帧 → 语音转写 → 盲审判罚)...`，单条异常不中断整批，支持断点续跑；审完一条立即清理临时帧。
* **审核后**：
  * 聊天框输出红绿灯统计摘要；
  * 自动生成 **单文件自包含 HTML 报告**（双击浏览器直接打开，无需起服务，支持直接发给剪辑师/老板）：
    * 🟢 **通过（PASS）**：可投放（成品无音轨或静音 < -55dB 时附加 🔇 **无声坏片提醒**，不改变合规判定）。
    * 🟡 **灰色待复核（GRAY）**：触发机械护栏或边界话术，展示关键帧缩略图 + 原话 + 需人工拍板的理由。
    * 🔴 **高风险违规（VIOLATION）**：命中规则 ID + 逐字证据（字幕/口播原话）+ 法规依据 + **一句话修改建议**。

---

## 5. 四层规则库与时效保障机制

### 5.1 分层叠加结构（先深耕中国大陆 `cn`，预留全球目录）

```text
rules/
├── regions/
│   └── cn-general.json            # Layer 1: 中国大陆通用广告法与电商底线（R1–R10）
├── platforms/
│   └── cn-douyin-ecommerce.json   # Layer 2: 抖音电商/千川通用投流红线（可选叠加）
├── categories/
│   └── general.json               # Layer 3: 通用日百类目默认配置
└── user/                          # Layer 4: 用户自定义层（优先级最高，自然语言可改）
    ├── custom-rules.json          # 自定义红线 / 放行规则
    ├── safe-phrases.tsv           # 平台已验证安全话术白名单
    └── safelist.txt               # 已人工确认合规的文件路径白名单
```

### 5.2 规则包标准 Schema（契约锁定）

```json
{
  "schemaVersion": "1.0",
  "id": "cn-general",
  "region": "CN",
  "name": "中国大陆通用电商短视频合规底线",
  "version": "2026.12.21",
  "verifiedAt": "2026-12-21",
  "staleAfterDays": 90,
  "disclaimer": "仅作合规参考建议，实际以执法机构、平台治理与公众舆论为准。",
  "sources": [
    { "id": "L1", "title": "中华人民共和国广告法", "url": "https://www.gov.cn/...", "status": "verified" }
  ],
  "rules": [
    {
      "id": "R3",
      "name": "绝对化用语 / 极限词",
      "channel": ["text", "asr"],
      "severity": "violation",
      "description": "使用国家级、最高级、最佳、第一、独家、100% 等指向商品性能质量的极限词",
      "keywords": ["最", "第一", "国家级", "顶级", "极致", "唯一", "独家", "首创", "绝无仅有", "100%", "万能", "根治"],
      "legalRef": "《广告法》第九条第（三）项；《广告绝对化用语执法指南》",
      "fixHint": "删除绝对化极限词，改为有具体数据或主观体验的客观描述。"
    }
  ]
}
```

### 5.3 规则时效保障（免费月更 + 本地热覆盖）
1. **免费每月更新 + 显式更新时间**：规则库永久免费，不收订阅费；每月人工采集核验官方与平台公开规则后同步更新到 GitHub 仓库，并在 README、`SKILL.md` 及每份审核报告顶部**醒目标注规则库更新时间**（超 90 天自动提醒拉取更新）。
2. **社区 Issue 众包反馈**：提供「规则变动 / 误判反馈」模板，收集真实投流拒审案例，经核实后纳入月度更新。
3. **本地 10 秒热覆盖**：遇到平台突发严打词或初期加白需求，用户直接用自然语言让 Agent 写入 `rules/user/custom-rules.json` / `safe-phrases.tsv`，立即生效。

---

## 6. 核心工程架构与机械护栏

### 6.1 盲审三通道 + 严重度合并
1. **Pass 1（盲审信息提取，不含任何规则词）**：
   * 抽帧（v0.4.0 起默认每秒 4 帧，可用 `media.fps` 调整）→ OCR 提取画面文字（Strict 档启用字幕带 vs 包装带 `y` 坐标分离）；
   * 提取 16k 单声道音频 → 检测静音电平（标记成品无声音）→ ASR 语音转写。
2. **Pass 2（纯文本盲审法官，永不看图）**：
   * 仅输入 OCR 文本 + ASR 口播 + 规则清单 + 安全话术白名单，输出 `{ verdict, rules, quote, evidence, fix_hint }`。
3. **Pass 3（可选视觉红线通道 `--with-vision`）**：
   * 仅判纯画面红线（未成年人、医疗诊室、国旗国徽、低俗暴力等）。
4. **合并逻辑（按严重度，不投票）**：任一通道 `violation` → `violation`；全通道 `pass` → `pass`；其余 → `gray`。

### 6.2 代码级机械护栏（核心壁垒）
* `QUOTE_UNVERIFIED`：判 `violation` 必须有逐字存在于 OCR/ASR 中的 `quote`（支持去空白与繁简折叠），否则降 `gray`。
* `QUOTE_NO_KEYWORD`：引文必须字面包含所判规则关键词，防 OCR 乱码误杀。
* `MODEL_GUESSING`：模型理由含“疑似/乱码/误识别/可能/推测”自动降 `gray`。
* `NEG_OCR_TRUNC`：引文缺否定前缀但 ASR 原句含“零/无/不/未/没有 + 引文”时，拦截反转误判。
* `NO_SUBTITLE` & `isNoise`：剔除纯数字/单字/重复字符噪声，无有效字幕且无口播时不制造假灰。
* `SILENT_FINISHED_VIDEO`：成品无音轨或均值 < -55dB 时独立标记提醒，不改变合规结论。

---

## 7. 开源范围（100% MIT）与商业服务边界

| 能力 | 开源版（Public · MIT 协议） | 商业服务（收费 · 接受咨询） |
| :--- | :--- | :--- |
| **核心引擎与护栏** | 100% 开放（Lite 8GB 档 + Strict 本地档 + 全部机械护栏） | — |
| **规则库** | **永久免费、每月更新**（中国大陆法规底线 + 主流平台红线，明示更新时间）+ 用户自主配置永久免费 | — |
| **报告与交互审片台** | 100% 开放：聊天摘要 + 单文件静态 HTML 报告 + **本地可视化交互审片台（Web）**（播片、一键放行/加白/隔离）+ TSV 台账 | — |
| **企业/团队服务与生态** | 开源引流，服务广大个人与中小运营，沉淀电商/MCN 精准用户 | **企业/团队部署咨询与定制开发**（NAS 定时巡检、多店铺协同、飞书/钉钉告警、私有化定制）+ 后续高客单价商业产品 |

---

## 8. 仓库目录规划（`video-compliance-skill/`）

```text
video-compliance-skill/
├── SKILL.md                       # 标准多平台 Agent Skill（WorkBuddy/DSH/Claude/Codex/Antigravity）
├── README.md                      # 中文主文档（含免责声明、3分钟上手、8GB 推荐配置）
├── README_EN.md                   # 英文文档
├── LICENSE                        # MIT 开源协议
├── package.json                   # 纯 ESM，零/极简依赖，提供 CLI 入口
├── compliance.config.example.json # 配置模板（Lite / Strict 切换）
├── docs/
│   ├── PRD-and-Architecture.md    # 本文档
│   └── audit-methodology.md       # 盲审防幻觉与机械护栏原理解析
├── rules/
│   ├── regions/cn-general.json
│   ├── platforms/cn-douyin-ecommerce.json
│   └── user/
│       ├── custom-rules.example.json
│       ├── safe-phrases.example.tsv
│       └── safelist.example.txt
├── src/
│   ├── cli.mjs                    # 统一命令行入口（init / audit / isolate / doctor）
│   ├── config.mjs                 # 配置与 4 层规则合并加载器
│   ├── media.mjs                  # 跨平台 ffmpeg 抽帧、音频提取、静音检测
│   ├── providers/                 # LLM / VLM / ASR / OCR 适配器（OpenAI 兼容 + Ollama + whisper-cli）
│   ├── guards.mjs                 # 全部代码级机械护栏（纯函数，100% 可单测）
│   ├── engine.mjs                 # 三通道盲审主流程 + 断点续跑台账
│   ├── report-html.mjs            # 单文件自包含红绿灯 HTML 报告生成器
│   ├── review-server.mjs          # 本地可视化交互审片台（Web 播片、一键放行/加白/隔离）
│   └── isolate.mjs                # 两阶段安全隔离（干跑预览 + 字节校验移动）
└── test/
    └── guards.test.mjs            # Node 内置 node:test 机械护栏单元测试
```
