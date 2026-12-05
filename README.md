<img src="assets/icon.svg" width="64" height="64" alt="">

# personal-assistant

Telegram bot fronting one persistent Claude Code session (Agent SDK, Opus 5.5, high effort, auto permission mode). Only answers `TELEGRAM_USER_ID`.

- Session ID: `~/.local/state/personal-assistant/session-id` (resumed on every start)
- Assistant's working dir: `~/assistant` (its `CLAUDE.md` is a symlink to `assistant-CLAUDE.md`)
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
