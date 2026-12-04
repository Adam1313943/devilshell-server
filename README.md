# DevilShell server

[繁體中文](README.zh-Hant.md)

Use the terminal on your own Mac, Windows or Linux computer from your phone, tablet or browser. Made for command-line AI tools such as Claude Code and Codex; works with any terminal program.

Programs keep running when you disconnect. Reconnect and pick up where you left off.

> **Use DevilShell only over a private network such as Tailscale. Do not put it on the public internet.**
> Anyone who gets the access token can control your computer. The server has no HTTPS of its own and no limit on wrong token attempts. Router port forwarding, Tailscale Funnel and public tunnels all put it on the internet.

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

DevilShell is not on npm yet, so do not install a package with that name.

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

`setup` uses your [Tailscale](https://tailscale.com) address if you have one, so only your own devices can connect. Without Tailscale it listens on this computer only. `setup --lan` allows your local network; that traffic is not encrypted. See [Set up Tailscale](#set-up-tailscale).

## Set up Tailscale

[Tailscale](https://tailscale.com) is a private network for your own devices. It lets your phone reach your computer from anywhere, and it encrypts the traffic. You do not need to open ports on your router.

It is a separate service with its own account and terms.

### 1. Install it on both devices

1. On your computer, [download Tailscale](https://tailscale.com/download) and sign in. On Linux, follow the steps on that page, then run `sudo tailscale up`.
2. On your phone or tablet, install the Tailscale app and sign in with **the same account**. Allow the VPN when asked.
3. Check that both devices are listed in the Tailscale app.

### 2. Connect DevilShell

If you have not run `setup` yet, follow [Install](#install) above. `setup` finds your Tailscale address by itself.

If you ran `setup` before you installed Tailscale, run it again. This replaces your settings and token, so pair every device again. Stopping the server closes open terminals.

```sh
node bin/devilshell.js stop
node bin/devilshell.js setup --force
node bin/devilshell.js start
node bin/devilshell.js pair
```

Then scan the QR code in the app, check that it says connected, and save. On a Mac, paste the address instead.

Keep Tailscale on, on both devices, while you use DevilShell.

### 3. Optional: use HTTPS

Tailscale already encrypts the `http` connection, so most people can skip this.

1. On the DNS page of the [Tailscale admin console](https://login.tailscale.com/admin/dns), turn on MagicDNS and HTTPS Certificates. **Your computer's name will be listed in a public certificate log.** Rename it first if the name is private.
2. On your computer, run this. Change `3000` if your port is different. On Linux you may need `sudo`.

   ```sh
   tailscale serve --bg --https=443 3000
   tailscale serve status
   ```

3. In the app, change the server address to the `https://` address it shows. Keep the same token.

This shares the server inside your Tailscale network only. Do not use `tailscale funnel`, which puts it on the internet. To turn HTTPS off, run `tailscale serve --https=443 off`.

### If it does not connect

| Problem | Try this |
|---|---|
| The app cannot connect | Check that Tailscale is on and both devices use the same account |
| It worked before, then stopped | Sign in to Tailscale again. By default, sign-ins expire after 180 days. For a computer you trust, you can choose **Disable Key Expiry** on the Machines page |
| `pair` says only this computer can connect | Run the four commands in step 2 |
| An address such as `100.x.x.x:3000` does not work | Type `http://` in front of it. Without it, the app uses `https` |
| `tailscale` is not found on a Mac | In the Tailscale app, open Settings and install the CLI. For the App Store version, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale` |
| You are not sure the server is running | Run `node bin/devilshell.js status` on the computer |

## Security

DevilShell lets a phone use your computer's terminal. Anyone with the access token can run commands as you, read and change your files, and use the AI tools you are signed in to. Treat the token and the QR code like a password.

### What protects you

- **Access token:** `setup` creates a long random token. Every request that reads or controls something needs it.
- **Who can connect:** `setup` does not open the server to the internet. With Tailscale, it listens on your Tailscale address and this computer. Without Tailscale, it listens on this computer only.
- **Settings file:** the token is stored in `~/.devilshell/.env`. On macOS and Linux, only your user account can read it.
- **App:** the iOS and Mac app keeps the token in Keychain, which can sync through your own iCloud. The app can also be locked with Face ID, Touch ID or a passcode.

### Is the connection encrypted?

| How you connect | Encrypted? |
|---|---|
| Tailscale address, `http://100.x.x.x:3000` | Yes, by Tailscale |
| `https://` address from `tailscale serve` | Yes, by Tailscale and HTTPS |
| Local network, `setup --lan` | **No.** Others on the network may be able to see the token and your terminal |

The QR code uses `http`. With a Tailscale address, the traffic between your devices is still encrypted.

### What it does not protect against

- There is no limit on wrong token attempts, and there are no separate users or permissions. One token gives full access.
- The project list limits which folders the file browser can open. It does not limit the terminal.
- Anyone who shares your Tailscale network may reach the server, depending on your Tailscale access rules. They still need the token.
- The server runs as you. It cannot protect you from other programs running under your account.

### Stay safe

- Do not put the server on the public internet. Do not use port forwarding or Tailscale Funnel.
- Use `--lan` only on a network you trust.
- Do not share screenshots of the QR code, or the full web address. Both contain the token.
- The web page saves the token in the browser, and the address may stay in the browser history. Use it only on your own devices.
- Do not run the server as root or administrator.

### If someone may have your token

1. If a device is lost, remove it from your Tailscale account.
2. Run `node bin/devilshell.js stop`. This closes open terminals.
3. In `~/.devilshell/.env`, change `DEVILSHELL_TOKEN` to a new random value. This makes one: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`
4. Delete `~/.devilshell/devices.json`, so that lost devices stop getting notifications.
5. Run `node bin/devilshell.js start`.
6. Pair your devices again.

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
