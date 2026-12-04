# t3code.nvim

A Neovim frontend for a T3 Code server running on the same machine. It speaks the server's
WebSocket RPC, so it sees the same projects, threads, and runs as the desktop app.

It connects to loopback only. A build that refuses remote clients, such as the local-only build,
still accepts it.

## Requirements

- Neovim 0.10 or newer
- A running T3 Code server (the desktop app, or `t3`)
- `t3` on your `PATH`, or a `token` or `token_cmd` in `setup`, to sign in

Optional:

| Plugin | Used for |
| ------ | -------- |
| [diffview.nvim](https://github.com/sindrets/diffview.nvim) | `:T3Diff`, a thread's changes by checkpoint |
| [snacks.nvim](https://github.com/folke/snacks.nvim) or [fzf-lua](https://github.com/ibhagwan/fzf-lua) | Thread, project, and search pickers. Falls back to `vim.ui.select` |
| [octo.nvim](https://github.com/pwntester/octo.nvim) | `:T3PR`, a thread's pull request |

## Install

lazy.nvim, from a checkout of this repository:

```lua
{
  dir = "~/path/to/t3code/apps/nvim",
  name = "t3code.nvim",
  dependencies = { "sindrets/diffview.nvim" },
  cmd = { "T3Sidebar", "T3Threads", "T3Search", "T3New" },
  opts = {},
}
```

Run `:checkhealth t3code` to see what it found.

## Setup

All options are optional.

```lua
require("t3code").setup({
  origin = nil,               -- http://127.0.0.1:<port>; default: read from the server's runtime state
  home = nil,                 -- T3 Code data directory; default $T3CODE_HOME or ~/.t3
  token = nil,                -- bearer token; default: cached, else minted by token_cmd
  token_cmd = nil,            -- command that prints a token; default: t3 auth session issue --token-only
  picker = "auto",            -- "auto" | "snacks" | "fzf-lua" | "select"
  model = nil,                -- { instanceId = "claude", model = "claude-haiku-4-5" } for new threads;
                              -- default: the project's, else what its latest thread used
  image_size = { width = 40, height = 12 }, -- how large sent images are drawn, in cells
  context = true,             -- the thread panel at the right edge (needs 120+ columns)
  workspace = "project",      -- where a new thread runs: "project" (the project's own setting) | "ask" | "root" | "worktree"
  runtime_mode = "approval-required", -- "approval-required" | "auto-accept-edits" | "auto" | "full-access"
})
```

`T3CODE_ORIGIN`, `T3CODE_HOME`, and `T3CODE_TOKEN` work as environment variables too. A token the
plugin mints is cached under `stdpath("state")/t3code`, readable only by you.

New threads default to `approval-required`, not the server's own default, so an agent started
from your editor asks before it acts.

## Commands

| Command | Does |
| ------- | ---- |
| `:T3Commands` | Command palette: every action below in one picker; thread actions appear when a thread is open |
| `:T3Sidebar` | Open the T3 Code tab (sidebar plus one content window); again from inside it closes it |
| `:T3Threads` / `:T3Archived` | Pick a thread |
| `:T3Search [text]` | Search every thread's messages, live, on the server |
| `:T3New` | Start a thread in a project |
| `:T3Send [text]` | Message the open thread; no text opens a compose buffer |
| `:T3Interrupt` | Interrupt the open thread's run |
| `:T3Diff` | Pick which of the thread's changes to review in diffview |
| `:T3Revset [revset]` | Pick the thread's jj revset, or set the one given |
| `:T3PR` | Open the thread's pull request in octo.nvim, in a new tab rooted at the thread's checkout |
| `:T3Restart` | Drop the connection; the next command reconnects |

Thread buffer: `i` or `<CR>` write a message (`<C-s>` sends), `<C-c>` interrupt, `a` / `A` / `d`
accept, accept for the session, or decline a pending request, `gp` pull request, `gr` jj revset,
`r` refresh, `q` back to the sidebar.

Like the desktop composer, the winbar and the box under the transcript show the model, the
access level (Supervised, Auto-accept edits, Auto, Full access), and Plan mode. `m` picks the
model, `M` the access level, `P` toggles Plan; these change the thread itself. In the compose
window the same choices are `gm`, `gM`, `gP`, and for a new thread they apply to the thread it
starts. The model list comes from the server, so it matches the providers you have set up.

Images: in the compose window `<C-v>` attaches the image on your clipboard (it types `[Image #1]`
where the cursor is, as Claude Code does) and `ga` attaches an image file. Terminals do not pass
pasted images through, so this reads the clipboard itself: `osascript` on macOS, `wl-paste` or
`xclip` on Linux. PNG, JPEG, GIF, and WebP up to 10 MiB each; they are uploaded when you send.

Sent images are drawn under your message when snacks.image is set up and the terminal speaks kitty's
graphics protocol (kitty, Ghostty, WezTerm). They are scaled to `image_size` (default 40 columns by
12 rows) so a transcript stays readable; `gx` on the image opens it at full size.

Files opened from T3 Code (`gf` on a path in a thread, a file in the thread panel, `Edit
checkout`, Actions) open in a new tab whose directory is that file's repository, so pickers, LSP,
and `:terminal` work in the repository the thread belongs to, not the one nvim started in. Diffview
tabs get the same.

Command output is folded in the transcript, as `▋ $ cmd (N lines)`; `za` opens one.

Thread panel: the right edge shows where the thread runs, as the desktop app does: the machine,
`Edit checkout`, the project's actions, the branch, the pull request (or `Push & create PR`), and
the changed files with their line counts. `<Tab>` in a thread moves into it, `<CR>` acts on a row,
`gc` hides or shows it. `Push & create PR` asks before it commits and pushes.

Diffs: `D` opens a picker of the same views as the desktop Changes menu: the branch against its
base (`Changes vs main`), the uncommitted work (`Working copy` in a jj checkout), the thread's
revset, the latest turn, everything the thread changed, any single turn (with its files in the
preview), and any commit on the branch. Each opens in diffview. `Compare against another ref…`
changes the base. `gD` skips the picker and opens everything the thread changed, against the
working tree so the files stay editable; `gH` opens diffview's file history for the checkout.

Revsets (jj): `gr` or `:T3Revset` picks the thread's revset: `@`, `trunk()..@`, your unmerged
changes, a stack from any recent change through `@`, or text you type, each previewed with the
changes it selects. `:T3Revset <revset>` sets one directly; the picker also clears it.

The plugin owns that tab: threads open in its content window, one at a time, and `q` in a thread
returns to the sidebar. Opening a thread from a picker switches to the tab.

The sidebar lists threads in the desktop app's sections: Pinned, Threads, Working (a run is under
way and nothing waits on you), Snoozed, and Settled. `<CR>` or `l` on a section header opens it, `h` closes it (or, on a thread, jumps to its header); Snoozed and
Settled start folded. Each thread takes two lines: the full title, then (when it needs an approval or answer) "needs you", its project if you have more than one, and its age. `j` and `k` move between threads.

Sidebar: `<CR>` open or fold, `n` new thread in the project of the thread under the cursor, `w` the same but choose where it
runs, `N` new thread for the current directory's project, `/` search, `R` redraw, `q` close the tab.

## Questions and the tab's directory

When the agent asks a question, the thread shows it with its options and the sidebar marks the
thread "needs you". `a` answers: one picker per question (multiple-choice ones reopen with ticks
until Done, and "Other…" takes free text), then the answers are sent together. `d` dismisses the
question. The palette has the same two actions. Approvals keep `a` accept, `A` for the session,
`d` decline.

The T3 Code tab's directory follows the open thread (its worktree, else its project root), so a
terminal opened from that tab, such as a kitty tab with the same cwd, starts in that project.

## Completion in the composer

The composer is served by a small language server that runs inside Neovim, so blink.cmp, nvim-cmp,
or `vim.lsp.completion` all offer it:

- `/` the provider's slash commands (at the start of the prompt), `/model`, and skills
- `$` the provider's skills
- `@` files and directories of the thread's checkout, inserted as a markdown link like the desktop

With blink.cmp the plugin turns off blink's `path` source in composer buffers, which would
otherwise answer `/` with the filesystem root.

## Keymaps

The plugin sets no global keys. Every palette action can be run by id, so a lazy.nvim spec can bind
them under one prefix (`<leader>a` here):

```lua
local function run(id)
  return function() require('t3code.commands').run(id) end
end
keys = {
  { '<leader>aa', run 'palette', desc = 'T3: command palette' },
  { '<leader>am', run 'model', desc = 'T3: model' },
  { '<leader>as', function() require('t3code.commands').send_context(false) end, desc = 'T3: send this line' },
  { '<leader>as', function() require('t3code.commands').send_context(true) end, mode = 'x', desc = 'T3: send selection' },
}
```

Ids: `palette threads search archived new new-ask sidebar write stop model access plan diff diff-all history
revset pr panel restart`. Thread actions need an open thread. `send_context` opens the composer with the
selection (or current line) quoted with its file and line range.

## Jujutsu

A thread can follow a jj revset instead of a git branch. `:T3Revset` sets it and the plugin
resolves it with `jj` for `:T3Diff`. In a colocated jj repository, jj commit ids are git ids, so
the diff reads the same checkpoints the desktop app does. New threads that ask for a worktree
become jj workspaces on the server.

## Tests

From this directory:

```sh
nvim --headless -u NONE -l tests/protocol_spec.lua   # no server needed
nvim --headless -u NONE -l tests/layout_spec.lua     # the tab and its windows, client stubbed
```

The `tests/live_*.lua` files need a dev server and a token; each file's header lists its
environment variables. Never point them at your real `~/.t3`; use a worktree's `vp run dev:server`.
