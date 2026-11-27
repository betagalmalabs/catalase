# 04 — Understand an Unfamiliar Repo, Fully Offline

![Local chat exploring a repo offline](../../docs/media/gifs/demo-01-local-chat.gif)

**Goal:** Open a code project you have never seen before and figure out what it does — using an AI that runs on your own computer. No account, no internet, no cost.

A "repo" (short for repository) is just a folder full of code files that make up one project. In this example, you ask an AI questions about that folder and it answers — and everything happens on your machine, so nothing is uploaded anywhere.

## Before you start

1. **Install Catalase.** It runs on Windows and Linux. On Windows, the installer is not digitally signed, so you will see a blue warning that says "Windows protected your PC." That is expected. Click **More info**, then **Run anyway**.

2. **Install Ollama** from [ollama.com/download](https://ollama.com/download). Ollama is a free program that runs AI models on your own computer. A "model" is the AI brain itself — you download it once, and after that it works offline.

3. **Download the default model.** Open a terminal — a terminal is a window where you type text commands instead of clicking buttons. (On Windows: press the Start button, type `PowerShell`, press Enter. On Linux: open the app called Terminal.) Then type this and press Enter:

   ```
   ollama pull qwen2.5-coder:1.5b
   ```

   "Pull" just means "download." This model is about 1 GB. It works even if your computer has no graphics card, though it runs slower on those machines.

## Steps

1. **Open Catalase.**

2. **Open your project folder.** Click **Open Folder** and pick the code project you want to understand. (Never looked at a code project before? Any folder with code files works.)

3. **Set the mode to Chat.** At the top of the chat panel on the right, there is a dropdown. Choose **Chat**. Chat mode only answers questions — it never changes your files. That makes it safe to use on anything.

4. **Ask what the project is.** Type this in the chat box:

   > Give me a 5-bullet overview of what this project does, based on the files you can see.

5. **Find where the program starts.** Type:

   > Where does execution start? Point me at the main entry file and the first function that runs.

   (A "function" is a named block of code that does one job. The "entry point" is the first one that runs.)

6. **Find the risky parts.** Type:

   > Which files look most complex or most likely to contain bugs? Why?

7. **Ask about one exact spot.** Pick any file and line number from the Explorer (the file list on the left), then type:

   > Explain app.py line 42 and what calls it.

   Catalase reads the whole project, so it can point at real files and real line numbers.

## How do I know it worked?

- [ ] The chat answered with an overview of the project that matches what you see in the Explorer
- [ ] You can name the file where the program starts
- [ ] The cost meter reads **$0.00** — no money was spent
- [ ] Your Wi-Fi could have been off the whole time. No part of your project was uploaded.

## What's next

- [09 — Own Your Data](../09-own-your-data/) — flip a switch that locks Catalase to local models only
- [05 — Code Explain](../05-code-explain/) — use your Claude subscription for harder questions
