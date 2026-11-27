# 06 — Refactor a Module Under a Hard $1 Cap

![Budget-aware agent hitting its cap](../../docs/media/gifs/demo-03-budget.gif)

**Goal:** Let an AI clean up messy code using a pay-per-use cloud model, while a **$1.00 session cap** makes sure you can never spend more than one dollar. When you reach the cap, Catalase switches to the free local model and keeps going.

"Refactor" means changing code so it is cleaner and easier to read — without changing what it does. An "API key" is a long password you get from an AI company (like Anthropic or OpenAI) that lets a program bill you per use. Unlike a subscription, API keys charge for each request, so a spending cap matters.

## Before you start

1. **Install Catalase** and set up a local model (steps in [Example 04](../04-local-chat/)). You need the local model because it takes over when the cap is reached.

2. **Get an API key.** Sign up at an AI provider (Anthropic, OpenAI, Google, Zhipu, or OpenRouter all work), and copy the API key from their website.

3. **Add the key to Catalase.** Open **Settings**, go to **API Keys**, paste your key, and click the **Test** button to make sure it works.

4. **Set the cap.** In **Settings**, go to **Budget**, and set the **Session cap** to `1.00`. This limit covers the current session only.

## Steps

1. **Open your project** with **Open Folder**.

2. **Set the mode to Agent.** Use the dropdown at the top of the chat panel and choose **Agent**. Agent mode can read files, write files, and run terminal commands. A second dropdown right beside it sets how careful it is. Choose **"Ask only for risky changes"** — safe actions happen automatically, and anything risky stops and waits for you to click **Accept** or **Reject**.

3. **Start the refactor.** Type this in the chat (change `payments.py` to your own file's name):

   > Refactor payments.py: extract the fee-calculation logic into a pure function, add type hints, and keep behaviour identical.

4. **Watch the cost meter.** It shows how many dollars the cloud AI has used so far. It climbs a little after each answer.

5. **Keep going at 80%.** When you reach 80% of your cap, Catalase warns you. Nothing stops yet — you can keep chatting.

6. **Watch the switch at 100%.** When you hit $1.00, the next request is answered by your local Ollama model instead of the cloud one. There is no error and no overspend. The reply just comes from the local model now.

7. **Check the result.** Every file the agent changed appears as a card in the chat with an **Undo** button. One click puts the file back the way it was.

## How do I know it worked?

- [ ] The refactor is done and the code still works
- [ ] You saw the warning at 80% of the cap
- [ ] You saw Catalase switch to the local model at 100%
- [ ] Total spend stayed at or under $1.00

## What's next

- [09 — Own Your Data](../09-own-your-data/) — go further: lock everything to local
- [10 — Multi-Model Workflow](../10-multi-model-workflow/) — spend only where it counts
