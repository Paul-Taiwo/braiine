# braiine

One Brain keeps decisions, facts and tasks for your AI coding agents, so the next session picks up where the last one stopped. This package runs it on your own computer. The database and a small local server run on your machine, and agents connect over MCP.

You need Node 22. It runs on macOS and Linux.

## Install

```bash
npx braiine
```

```bash
curl -fsSL https://raw.githubusercontent.com/Paul-Taiwo/one_brain/main/install.sh | sh
```

## Commands

| Command | What it does |
|---------|--------------|
| `braiine` | Set up if needed, start everything, then show status and how to connect an agent. |
| `braiine setup` | Change your email, search mode and extraction settings. |
| `braiine status` | Show what is running and how many records you have. |
| `braiine stop` | Stop the local server and the database. |

Connect Claude Code with `claude mcp add braiine -- npx -y braiine mcp`.

Read the [full guide](https://github.com/Paul-Taiwo/one_brain#run-it-on-your-own-computer) for search modes, what it puts on your computer and how to remove it.
