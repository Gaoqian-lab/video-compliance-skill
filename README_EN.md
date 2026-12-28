# Video Compliance Guard (Agent Skill + Local Review Station)

> **Multimodal e-commerce short-video compliance pre-audit Agent Skill & local interactive web review station.**  
> **8GB RAM friendly** · Blind two-pass anti-hallucination architecture · Code-level mechanical guards · **100% MIT Open Source**  
> Works with **GitHub CLI / WorkBuddy / DSH / Claude Code / Codex / Antigravity / Cursor**.

📅 **Rule Library Last Verified: `2026-12-21`** (Free forever, updated periodically)  
📖 [中文文档 (README.md)](./README.md) ｜ [Attribution & Free Enterprise Authorization](./COMMERCIAL-AUTH.md)

## ⚠️ Disclaimer
This tool and its built-in ruleset are compiled from public laws, regulations, and platform guidelines in Mainland China for pre-publication reference only. It does **not** constitute legal advice or a guarantee of platform approval. Final compliance determinations are always subject to regulatory authorities, platform governance, and public opinion. Because the tool audits strictly against written rules while platforms often apply enforcement flexibility, false-positive friction may occur initially—use the local allowlist (`~/.video-compliance-guard/`) to whitelist verified expressions.

## Three Switchable Modes
- **`native` (Default · Zero API Key)**: Runs local `ffmpeg` frame extraction + silence detection (`prepare`), uses your host Agent's built-in multimodal model (e.g. WorkBuddy credits / Claude / Codex), then enforces the word prescan and code-level mechanical guards & generates the HTML report (`finalize`).
- **`lite` (Cloud API Batch)**: Uses your own OpenAI-compatible API keys (DeepSeek / Qwen / SiliconFlow) for unattended 20–500 clip batches on 8GB RAM laptops.
- **`strict` (100% Offline)**: Local Ollama + `whisper-cli`, zero external requests, zero API cost.
- Switch anytime via `node src/cli.mjs mode native|lite|strict`, natural language in chat, or the **⚙️ Mode Switcher** in the local Web Review Station.
- **Blind Two-Pass Anti-Hallucination**: Pass 1 extracts OCR & ASR with zero rule words in the prompt; Pass 2 judges text-only without seeing pixels.
- **Mechanical Code Guards**: Verbatim quote check (with Traditional/Simplified folding), rule keyword check, model hedging guard, OCR negation-prefix truncation guard, noise filtering, and silent finished-video detection.
- **Static HTML Report + Local Interactive Web Review Station**: Review videos in-browser, approve/whitelist phrases or files, and safely quarantine flagged clips with byte-size verification.

## What's New in v0.4.0
- **Dense 4fps sampling by default** (one frame every 0.25s, packed into timestamped 4×4 sheets). A leftover `frames: 6` in old configs is ignored unless `media.sampling` is `"count"`.
- **Per-sentence `timeline`** with seconds, quote, channel, verdict, rule, reason, suggestion and allowlist state.
- **Deterministic forbidden-word prescan** before any model call; optional external registry via `--forbidden-words`.
- **No pass without a finished visual review.** The visual red-line pass is now on by default (more vision calls in `lite`); `--no-vision` caps the verdict at gray.
- **Allowlisting releases one sentence, never the whole video**; one-off release and permanent allowlist are separate actions.
- **`audit-script`** audits scripts / subtitles without a video file (also importable as `auditScript`).

## Quick Start
```bash
git clone https://github.com/baozi-skills/video-compliance-skill.git
cd video-compliance-skill
node src/cli.mjs init --mode lite
node src/cli.mjs doctor
node src/cli.mjs audit "./videos" --output "./output"
node src/cli.mjs review --output "./output"
```

## Attribution, Free Enterprise Authorization & Consulting
- **MIT Licensed**: Original author `baozi-skills`. Please preserve the MIT copyright/permission notice and credit the repository when citing or wrapping (see [NOTICE](./NOTICE)).
- **Free Official Enterprise Registration**: Organizations packaging or integrating this skill are welcome to register for free via [COMMERCIAL-AUTH.md](./COMMERCIAL-AUTH.md) to receive an official ID (`VCG-AUTH-YYYY-NNN`) and periodic rule updates.
- **Paid Enterprise Consulting**: Need NAS scheduled scanning, multi-store workflows, or private team deployment? Open an inquiry or contact the author directly.
