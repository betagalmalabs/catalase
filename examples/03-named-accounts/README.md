# Example 03: named accounts

A walkthrough, not code. You will keep two named accounts for one provider (for example "Work" and
"Personal"), see both in the model picker, and pick one per message. Nothing here needs a real key, a
network connection, a GPU, or any particular model.

Menu and button names can differ slightly between versions. If something is not where this says, look in
Settings for the "API Keys & Accounts" section.

## Why named accounts

One provider, several credentials: a work key and a personal key, pay-as-you-go and a coding plan, or a
client's account kept apart from yours. Catalase lets each provider hold several named accounts, and you
choose which one each message uses from the model picker.

There are two kinds, and they work differently:

| Kind | Where | How it is kept apart |
|---|---|---|
| **API-key accounts** | Settings > API Keys & Accounts | Each account has its own name and key. Keys are stored encrypted using your operating system's secure storage (Windows Credential Manager, macOS Keychain, or the Linux keyring). |
| **Subscription (CLI) profiles** | Settings > Coding Plans, "+ Add another ... account" | Each profile gets its own sandboxed home folder, so the vendor's CLI signs in separately for each. Catalase does not see the credentials. |

## Part A: API-key accounts (offline, no real key)

Use an obviously fake key so nothing real is stored, and do not click **Test** (that contacts the provider).

1. Open Settings and go to **API Keys & Accounts**. Pick any provider listed there.
2. Add an account. Name it `Work`. For the key, type `demo-not-a-real-key-1`. Click **Save**.
3. Add a second account on the same provider. Name it `Personal`, key `demo-not-a-real-key-2`. Save.
4. Open the chat model picker. With two or more accounts, each of that provider's models appears once per
   account with the account name after it (for example `... - Work` and `... - Personal`). With only one
   account, the name is not shown.
5. Select one, then the other. The selected entry is the account the next message will use. (Sending a
   message with a fake key will fail at the provider; that is expected, and you can stop here.)
6. Try renaming: edit the name field, leave the key empty, and Save. Only the name changes.
7. **Clean up.** Delete both demo accounts from the same screen.

## Part B: subscription profiles (needs a CLI you already use)

Skip this if you do not use a subscription CLI such as Claude Code, Codex, Gemini CLI or Copilot.

1. In Settings > Coding Plans, find a provider whose CLI is installed and signed in.
2. Click the "+ Add another ... account" button for it and enter a name such as `Work` or `Client ABC`.
3. The new profile starts signed out. Click **Login** on its row; a terminal opens with that CLI's own
   login flow. Complete it with the other account.
4. Your original sign-in is unaffected: it stays under the profile that existed before. Catalase keeps
   existing sign-ins working without asking you to log in again.
5. Pick the profile you want from the model picker, per message.

## Tips for working with several accounts

- Name accounts by purpose (`Work`, `Client ABC`, `Personal`), not by key.
- Never paste real keys into screenshots, issues or shared files.
- Models and prices differ per account and provider; this walkthrough does not depend on any of them.

## Checklist

- [ ] Two demo accounts appear in the picker with their names
- [ ] Renaming works without re-entering the key
- [ ] Demo accounts are deleted
