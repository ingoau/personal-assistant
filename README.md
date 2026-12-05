<img src="assets/icon.svg" width="64" height="64" alt="">

# personal-assistant

Telegram bot fronting one persistent Claude Code session (Agent SDK, Opus 5.5, high effort, auto permission mode). Only answers `TELEGRAM_USER_ID`.

- Session ID: `~/.local/state/personal-assistant/session-id` (resumed on every start)
- Assistant's working dir: `~/assistant` (its `CLAUDE.md` is a symlink to `assistant-CLAUDE.md`)
- Incoming: text, photos and image files (passed to Claude as images), other files (saved to `~/assistant/inbox/`), inline button presses; each prefixed with `[msg <id>]`
- Outgoing: Claude's text replies (rendered as Telegram HTML), plus an in-process `telegram` MCP server (`telegram.ts`) with `react`, `send_photo`, `send_file` and `send_buttons`
- Secrets: `~/.config/personal-assistant/env` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_USER_ID`, chmod 600)

```sh
npm ci
mkdir -p ~/assistant && ln -sf $PWD/assistant-CLAUDE.md ~/assistant/CLAUDE.md
ln -sf $PWD/personal-assistant.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now personal-assistant
journalctl --user -u personal-assistant -f
```

## License

[AGPL-3.0](LICENSE)
