# DevilShell server

[繁體中文](README.zh-Hant.md)

Use the terminal on your own Mac, Windows or Linux computer from your phone, tablet or browser. Made for command-line AI tools such as Claude Code and Codex; works with any terminal program.

Programs keep running when you disconnect. Reconnect and pick up where you left off.

## Install

You need Git and Node.js 20.12 or later. On Linux you also need `make`, `g++` and `python3`.

```sh
git clone https://github.com/Adam1313943/devilshell-server.git
cd devilshell-server
npm install
node bin/devilshell.js setup     # create the settings and a random access token
node bin/devilshell.js start     # run in the background and at login
node bin/devilshell.js pair      # show the QR code to scan with the app
node bin/devilshell.js hooks     # optional: get notified when an AI is done or needs you
```

Keep this folder where it is: the background service and the hooks run from it.

When a message says `devilshell start`, type `node bin/devilshell.js start`. DevilShell is not on npm yet, so do not install a package with that name.

The `hooks` command edits the settings of the AI tools it finds and makes a backup first. Codex also asks you to trust the hooks: open Codex and type `/hooks`.

Use `help` to see every command, and `uninstall` to remove it.

To update (the restart closes open terminals):

```sh
git pull
npm install
node bin/devilshell.js restart
```

This version has been tested on macOS only. Windows and Linux are supported in code but not tested yet.

## Connecting

`setup` uses your [Tailscale](https://tailscale.com) address if you have one, so only your own devices can connect. Without Tailscale it listens on this computer only. `setup --lan` allows your local network; that traffic is not encrypted.

## Security

Anyone with the access token can run commands as you. Treat the token and the QR code like a password.

- Do not put this server on the public internet, and do not use Tailscale Funnel.
- The server uses plain HTTP. Use Tailscale, or `tailscale serve` for HTTPS.
- The web page saves the token in the browser. Use it only on your own devices.

To report a security problem, see [SECURITY.md](SECURITY.md).

## Notifications

Notifications for the iOS and Mac app go through a relay run by the app's developer (`https://push.momosoft.one`), then Apple. Each one carries the title and short message you see, plus the device code and ids the app needs to open the right session. Terminal content is not sent.

Set `DEVILSHELL_PUSH_RELAY=off` in `~/.devilshell/.env` to turn this off.

## Settings

Settings are in `~/.devilshell/.env`. See [.env.example](.env.example) for common ones. Restart to apply changes; this closes open terminals.

## Support

- Email: support@momosoft.one
- Support page: https://www.momosoft.one/Support.html

Please do not send your access token or pairing QR code.

## License

[PolyForm Shield License 1.0.0](LICENSE). You can use and change it for free, including at work. You may not use it to provide a product that competes with DevilShell, whether paid or free. The source is available, but this is not an open source license. The license text is what applies.

The iOS and Mac app is a separate product and is not part of this repository.

DevilShell is not made or endorsed by Anthropic, OpenAI or Tailscale. Product names belong to their owners.
