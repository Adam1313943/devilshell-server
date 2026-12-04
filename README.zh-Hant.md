# DevilShell 伺服器

[English](README.md)

用手機、平板或瀏覽器，操作你自己的 Mac、Windows 或 Linux 電腦上的終端機。適合 Claude Code、Codex 這類終端機裡的 AI 工具，其他終端機程式也能用。

斷線後程式會繼續跑，重新連線就能接著用。

> **DevilShell 請只在 Tailscale 這類私人網路裡使用，不要放到公開的網際網路上。**
> 拿到 token 的人就能控制你的電腦。伺服器本身沒有 HTTPS，也沒有限制猜錯 token 的次數。路由器連接埠轉送、Tailscale Funnel、公開的 Tunnel，都會把它放到網際網路上。

## 安裝

需要 Git 和 Node.js 20.12 以上。Linux 還需要 `make`、`g++` 和 `python3`。

```sh
git clone https://github.com/Adam1313943/devilshell-server.git
cd devilshell-server
npm install
node bin/devilshell.js setup     # 建立設定和隨機的連線密碼（token）
node bin/devilshell.js start     # 在背景執行，登入後自動啟動
node bin/devilshell.js pair      # 顯示 QR code，用 App 掃描
node bin/devilshell.js hooks     # 可以不做：AI 做完或需要你時發通知
```

裝好後不要移動這個資料夾，背景服務和通知都會用到它。

DevilShell 還沒放到 npm，請不要安裝 npm 上同名的套件。

`hooks` 會修改它找到的 AI 工具的設定，改之前先備份。Codex 還要你自己信任：打開 Codex，輸入 `/hooks`。

`help` 列出所有指令，`uninstall` 移除。

更新（重新啟動會關掉開著的終端機）：

```sh
git pull
npm install
node bin/devilshell.js restart
```

這一版只在 macOS 測試過。程式支援 Windows 和 Linux，但還沒測試。

## 連線

有 [Tailscale](https://tailscale.com) 時，`setup` 會用它的位址，只有你自己的裝置連得到。沒有的話，只有這台電腦連得到。`setup --lan` 開放區域網路，但連線沒有加密。設定方式請看[設定 Tailscale](#設定-tailscale)。

## 設定 Tailscale

[Tailscale](https://tailscale.com) 會把你自己的裝置連成一個私人網路。手機在外面也連得到電腦，傳輸有加密，不用在路由器開連接埠。

它是另一家公司的服務，有自己的帳號和使用條款。

### 1. 兩台裝置都要安裝

1. 在電腦[下載 Tailscale](https://tailscale.com/download) 並登入。Linux 請照該頁的步驟安裝，再執行 `sudo tailscale up`。
2. 在手機或平板安裝 Tailscale App，登入**同一個帳號**。系統詢問 VPN 時，請允許。
3. 打開 Tailscale App，確認兩台裝置都在清單裡。

### 2. 連上 DevilShell

還沒執行過 `setup` 的話，照上面的[安裝](#安裝)做就好，`setup` 會自己找到 Tailscale 位址。

如果先執行過 `setup`，後來才裝 Tailscale，請再執行一次。這會換掉設定和 token，所有裝置都要重新配對。停止伺服器會關掉開著的終端機。

```sh
node bin/devilshell.js stop
node bin/devilshell.js setup --force
node bin/devilshell.js start
node bin/devilshell.js pair
```

接著在 App 掃描 QR code，看到「已連線」後儲存。Mac 版請改成貼上網址。

使用 DevilShell 時，兩台裝置的 Tailscale 都要開著。

### 3. 可以不做：改用 HTTPS

Tailscale 已經會加密 `http` 連線，大部分人可以跳過。

1. 到 [Tailscale 管理頁](https://login.tailscale.com/admin/dns)的 DNS 頁面，打開 MagicDNS 和 HTTPS Certificates。**電腦名稱會出現在公開的憑證紀錄裡**，不想公開的話，請先改名。
2. 在電腦執行下面的指令。埠號不是 `3000` 的話，請改成你的。Linux 可能要加 `sudo`。

   ```sh
   tailscale serve --bg --https=443 3000
   tailscale serve status
   ```

3. 在 App 把伺服器網址改成畫面顯示的 `https://` 網址，token 不用改。

這只會在你的 Tailscale 網路裡開放。不要用 `tailscale funnel`，它會把伺服器放到網際網路上。要關掉 HTTPS，執行 `tailscale serve --https=443 off`。

### 連不上的時候

| 問題 | 怎麼做 |
|---|---|
| App 連不上 | 確認 Tailscale 開著，兩台裝置登入同一個帳號 |
| 以前可以，後來連不上 | 重新登入 Tailscale。登入預設 180 天後會到期。自己信任的電腦，可以在 Machines 頁面選 **Disable Key Expiry** |
| `pair` 說只有這台電腦連得到 | 執行第 2 步的四行指令 |
| 輸入 `100.x.x.x:3000` 這類網址連不上 | 前面加上 `http://`。沒寫的話，App 會用 `https` |
| Mac 找不到 `tailscale` 指令 | 在 Tailscale App 的設定裡安裝 CLI。App Store 版請用 `/Applications/Tailscale.app/Contents/MacOS/Tailscale` |
| 不確定伺服器有沒有在跑 | 在電腦執行 `node bin/devilshell.js status` |

## 安全

DevilShell 讓手機操作你電腦的終端機。拿到 token 的人，可以用你的身分執行指令、讀取和修改檔案，也能使用你已登入的 AI 工具。請把 token 和 QR code 當成密碼保管。

### 有哪些保護

- **token：** `setup` 會產生一組很長的隨機 token。讀取資料或操作電腦的要求，都要有 token。
- **誰連得到：** `setup` 不會把伺服器開放到網際網路。有 Tailscale 時，只開放 Tailscale 位址和這台電腦；沒有的話，只有這台電腦連得到。
- **設定檔：** token 存在 `~/.devilshell/.env`。在 macOS 和 Linux 上，只有你的使用者帳號能讀。
- **App：** iOS 和 Mac App 把 token 存在鑰匙圈，可以透過你自己的 iCloud 同步。App 也能用 Face ID、Touch ID 或密碼上鎖。

### 連線有加密嗎

| 怎麼連 | 有加密嗎 |
|---|---|
| Tailscale 位址 `http://100.x.x.x:3000` | 有，由 Tailscale 加密 |
| `tailscale serve` 的 `https://` 網址 | 有，Tailscale 加上 HTTPS |
| 區域網路 `setup --lan` | **沒有**，同網路的人可能看得到 token 和終端機內容 |

QR code 用的是 `http`。只要是 Tailscale 位址，裝置之間的傳輸仍然有加密。

### 哪些保護不到

- 沒有限制輸入錯誤 token 的次數，也沒有分使用者或權限。有 token 就有全部權限。
- 專案清單只限制檔案瀏覽能打開的資料夾，不會限制終端機。
- 同一個 Tailscale 網路裡的其他人，可能連得到伺服器，要看你的 Tailscale 存取規則。但他們還是需要 token。
- 伺服器用你的身分執行，擋不住你帳號底下的其他程式。

### 怎麼用比較安全

- 不要把伺服器放到公開網路上。不要用路由器的連接埠轉送，也不要用 Tailscale Funnel。
- 只在信任的網路使用 `--lan`。
- 不要分享 QR code 的截圖或完整網址，裡面都有 token。
- 網頁會把 token 存在瀏覽器，網址也可能留在瀏覽紀錄，只在自己的裝置上使用。
- 不要用 root 或系統管理員身分執行伺服器。

### token 可能外流時

1. 裝置遺失的話，先從 Tailscale 帳號移除那台裝置。
2. 執行 `node bin/devilshell.js stop`。這會關掉開著的終端機。
3. 把 `~/.devilshell/.env` 的 `DEVILSHELL_TOKEN` 換成新的隨機值。可以用這行產生：`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`
4. 刪除 `~/.devilshell/devices.json`，遺失的裝置就不會再收到通知。
5. 執行 `node bin/devilshell.js start`。
6. 重新配對你的裝置。

回報安全問題請看 [SECURITY.md](SECURITY.md)。

## 通知

iOS 和 Mac App 的通知會經過 App 開發者的轉送服務（`https://push.momosoft.one`），再交給 Apple。內容是你看到的標題和一小段文字，加上裝置碼，以及 App 打開對應工作要用的代號。終端機內容不會送出。

在 `~/.devilshell/.env` 設 `DEVILSHELL_PUSH_RELAY=off` 可以關閉。

## 設定

設定在 `~/.devilshell/.env`，常用項目看 [.env.example](.env.example)。改完要重新啟動，會關掉開著的終端機。

## 需要幫忙

- 信箱：support@momosoft.one
- 支援網頁：https://www.momosoft.one/Support.html

請不要寄出 token 或配對用的 QR code。

## 授權

條款是 [PolyForm Shield License 1.0.0](LICENSE)，以英文原文為準。可以免費使用和修改，工作時也可以用；但不能拿來提供和 DevilShell 競爭的產品，不論收費或免費。原始碼公開，但這不是開源授權。

iOS 和 Mac App 是另外的產品，不在這裡。

DevilShell 與 Anthropic、OpenAI、Tailscale 沒有合作關係。各產品名稱屬於其擁有者。
