# Video Compliance Guard (Agent Skill + Local Review Station)

> **Multimodal e-commerce short-video compliance pre-audit Agent Skill & local interactive web review station.**  
> **8GB RAM friendly** · Blind two-pass anti-hallucination architecture · Code-level mechanical guards · **100% MIT Open Source**  
> Works with **GitHub CLI / WorkBuddy / DSH / Claude Code / Codex / Antigravity / Cursor**.

📅 **Rule Library Last Verified: `2026-12-21`** (Free forever, updated monthly)  
📖 [中文文档 (README.md)](./README.md) ｜ [Attribution & Free Enterprise Authorization](./COMMERCIAL-AUTH.md)

## ⚠️ Disclaimer
This tool and its built-in ruleset are compiled from public laws, regulations, and platform guidelines in Mainland China for pre-publication reference only. It does **not** constitute legal advice or a guarantee of platform approval. Final compliance determinations are always subject to regulatory authorities, platform governance, and public opinion. Because the tool audits strictly against written rules while platforms often apply enforcement flexibility, false-positive friction may occur initially—use the local allowlist (`~/.video-compliance-guard/`) to whitelist verified expressions.

## Key Features
- **8GB RAM Ready (Lite Mode)**: Pure Node.js + `ffmpeg` (< 150MB peak RAM), using your own cloud API key (DeepSeek / Qwen / OpenAI-compatible). Optional **Strict Mode** runs 100% offline with local Ollama & `whisper-cli`.
- **Blind Two-Pass Anti-Hallucination**: Pass 1 extracts OCR & ASR with zero rule words in the prompt; Pass 2 judges text-only without seeing pixels.
- **Mechanical Code Guards**: Verbatim quote check (with Traditional/Simplified folding), rule keyword check, model hedging guard, OCR negation-prefix truncation guard, noise filtering, and silent finished-video detection.
- **Static HTML Report + Local Interactive Web Review Station**: Review videos in-browser, approve/whitelist phrases or files, and safely quarantine flagged clips with byte-size verification.

## Quick Start
```bash
git clone https://github.com/Gaoqian-lab/video-compliance-skill.git
cd video-compliance-skill
node src/cli.mjs init --mode lite
node src/cli.mjs doctor
node src/cli.mjs audit "./videos" --output "./output"
node src/cli.mjs review --output "./output"
```

## Attribution, Free Enterprise Authorization & Consulting
- **MIT Licensed**: Original author `Gaoqian-lab`. Please preserve the MIT copyright/permission notice and credit the repository when citing or wrapping (see [NOTICE](./NOTICE)).
- **Free Official Enterprise Registration**: Organizations packaging or integrating this skill are welcome to register for free via [COMMERCIAL-AUTH.md](./COMMERCIAL-AUTH.md) to receive an official ID (`VCG-AUTH-YYYY-NNN`) and monthly rule updates.
- **Paid Enterprise Consulting**: Need NAS scheduled scanning, multi-store workflows, or private team deployment? Open an inquiry or contact the author directly.
