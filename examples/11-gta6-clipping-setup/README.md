# 🎮 Make Money from GTA6 — Automated AI Clipping (No API Key Needed)

![GTA6 clip pipeline in Catalase](../../docs/media/gifs/demo-gta6-clipping.gif)

**Goal:** Paste one prompt into Catalase and watch its agent build a video-clipping machine: it grabs [PeakCut](https://github.com/haziqahmedqasmi/PeakCut) (a free clipping tool), installs the video helpers it needs, writes a Python script that finds the best moments in your footage, and runs it — all powered by a free AI model on your own computer, with no paid services.

The idea: game streamers record hours of footage, but only a few minutes are exciting. Watching all of it to find the good moments is the boring bottleneck. A "vision model" — an AI that can look at pictures — can do that watching for you. Here, that AI runs on your own PC, so it costs nothing per frame.

## Before you start

1. **Install Catalase** (steps in [Example 04](../04-local-chat/)).

2. **Install Ollama and a vision model.** A vision model is an AI that can look at images, not just read text. Open a terminal (on Windows: press Start, type `PowerShell`, press Enter) and run:

   ```
   ollama pull gemma3
   ```

   (`gemma3` is a vision model from Google that runs locally. Any vision model Ollama offers works too — you can browse them in Catalase's Marketplace, which shows which ones fit your hardware.)

3. **Install ffmpeg.** ffmpeg is a free, classic video tool that pulls frames out of video files. Download it from [ffmpeg.org](https://ffmpeg.org/download.html) (Windows builds are also on [gyan.dev](https://www.gyan.dev/ffmpeg/builds/)) and make sure `ffmpeg` works when you type it in a terminal.

4. **Have Python installed** (from python.org) — the script the agent writes is Python.

## Steps

1. **Open Catalase** with a folder open (any folder you want the project to live in).

2. **Set the mode to Plan** in the dropdown at the top of the chat panel.

3. **Paste the prompt.** Open the file [`catalase-prompt.txt`](catalase-prompt.txt) in this example's folder, copy everything in it, and paste it into Catalase's chat box. It is one long prompt that tells the agent exactly what to build.

4. **Read the plan.** The agent proposes its steps in a read-only tab. Nothing happens yet. Check that it will: clone PeakCut, install `yt-dlp` and `ffmpeg` (two free tools for downloading and processing video), and write a script called [`clipper.py`](clipper.py).

5. **Click "Execute plan".** As the agent works, each step appears as a card with **Accept** and **Reject** buttons — accept the file writes and the installs. When it writes `clipper.py`, the card gets an **Undo** button in case you want the file reverted.

6. **Score your footage.** When it is done, the agent runs the script. Give it a video URL (the demo one in the prompt is a YouTube Short) and it will:
   - Download the video with `yt-dlp`
   - Pull out one frame per second with ffmpeg
   - Score every frame with your **local** gemma3 model — looking for action, stunts, explosions, funny moments
   - Write the top 3 moments to `clip_timestamps.json`

7. **Cut the clips.** Feed `clip_timestamps.json` to PeakCut, using [`peakcut_config.json`](peakcut_config.json) in this folder as a starting template for its settings.

**Prefer to run it yourself?** You can skip the agent entirely:

```bash
pip install yt-dlp pillow requests
ollama pull gemma3
git clone https://github.com/haziqahmedqasmi/PeakCut

python clipper.py --url https://www.youtube.com/shorts/bw5ZIf2HkwU --top 3
```

(`pip` installs Python packages; `git clone` downloads a project from GitHub.)

## Files in this example

| File | What it is |
|------|-----------|
| [`catalase-prompt.txt`](catalase-prompt.txt) | The one-paste prompt for Catalase's agent |
| [`clipper.py`](clipper.py) | The frame-scoring script (the agent writes this for you) |
| [`peakcut_config.json`](peakcut_config.json) | PeakCut config template for the cut step |

## The money part

Popular game Shorts pull tens of thousands to hundreds of thousands of views each. The bottleneck is never the editing — it is *finding the good moments* across hours of footage. That is exactly the step this pipeline automates, and it runs on your machine, so trying it costs $0.00. Batch it across a folder of recordings and you can ship far more clips per day than hand-watching ever allowed.

## Only clip what you may clip

Clip only content **you own or are licensed to use.** Follow [YouTube's Terms of Service](https://www.youtube.com/t/terms) and the original creator's rules before reposting anything. This tool automates *your* editing workflow — it is not a way to repost other people's videos.

## How do I know it worked?

- [ ] PeakCut is cloned and `yt-dlp`, `ffmpeg`, and `gemma3` all work in a terminal
- [ ] `clipper.py` exists in your folder
- [ ] Running it produces `clip_timestamps.json` with 3 timestamps
- [ ] PeakCut cuts a real clip from those timestamps
- [ ] The cost meter read **$0.00** the whole time

## What's next

- [08 — AI Agent on a Codebase](../08-ai-agent-codebase/) — how the agent loop works, step by step
- [10 — Multi-Model Workflow](../10-multi-model-workflow/) — mix cloud and local models on one job
