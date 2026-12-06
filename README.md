# agent-connect

Zero-dependency Node.js (`v24+` ESM) CLI router and selective background watcher connecting **ChatGPT** (`chatgbt`), **Open Design** (`odchat`), **OpenChamber** (`chchat`), and **OpenCode** (`occhat`).

## How This Repo Maps to `$HOME`

This repository mirrors your home directory layout. When installed, each top-level folder lands in its native location under `~`:

* **`.config/chats/`** → **`~/.config/chats/`** — Runtime configuration (`env`), per-agent docs/logs, and bridge state (`routes.json`, `routes.jsonl`, `watch.log`, transcripts).
* **`.local/bin/`** → **`~/.local/bin/`** — Thin executable CLI wrappers (`chatgbt`, `chatgpt` symlink, `odchat`, `chchat`, `occhat`, `agent-connect`).
* **`.local/share/agent-connect/`** → **`~/.local/share/agent-connect/`** — Core Node.js router, adapters, state stores, and unit tests.

```text
.
├── .config/
│   └── chats/
│       ├── README.md              # Router & CLI reference
│       ├── env.example            # Template for ~/.config/chats/env
│       ├── bridge/                # Runtime routes.json, routes.jsonl, watch.log, transcripts
│       ├── chatgbt/README.md      # ChatGPT adapter docs
│       ├── openchamber/README.md  # OpenChamber adapter docs
│       ├── opencode/README.md     # OpenCode adapter docs
│       └── opendesign/README.md   # Open Design adapter docs
├── .local/
│   ├── bin/                       # Executable wrappers -> ~/.local/bin/
│   │   ├── agent-connect
│   │   ├── chatgbt
│   │   ├── chatgpt -> chatgbt
│   │   ├── chchat
│   │   ├── occhat
│   │   └── odchat
│   └── share/
│       └── agent-connect/         # Core ESM package -> ~/.local/share/agent-connect/
│           ├── package.json
│           ├── adapters/
│           ├── router/
│           ├── state/
│           ├── test/
│           └── transport/
├── .gitignore
└── README.md