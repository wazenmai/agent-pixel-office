# Agent Pixel Office 🏢✨

**歡迎選購我做的 agent-pixel-office herdr layout！**

想必你也喜歡可愛的像素風吧？這份版面會在你的終端機上方開一間小小的像素辦公室，每個 coding agent 都是坐在裡面上班的 Q 版同事：
- 在工作的會坐在桌前敲鍵盤
- 閒著的會跑去飲水機旁邊聊天
- 卡住的會站起來揮手求救 (很實用的功能!)
- 工作做完會原地歡呼 🎉

![Agent Pixel Office](preview.png)

這份版面主要是從 DustyPolk 的 [herdr-office](https://github.com/DustyPolk/herdr-office) 改出來的，辦公室場景和所有像素美術都是原作者的心血。喜歡的話也別忘了去給原作者一顆星星 ⭐！

## 更新日誌 📝

有新功能或修了什麼，我會在這裡留一行，最新的放最上面。

<!-- 格式：在框框最上面加一行「YYYY-MM-DD  一句話說明」。框框裡不能放連結或粗體，要細講的話放進 RECIPE.md -->

```text
2026-12-18  🎉 開張大吉！第一版上架：像素辦公室＋ Files / Changes / PR/CI / Media / Cron 面板
```

## 我加了什麼？

我在版面上加了很多平常自己會用到的東西：

### 辦公室裡

| 功能 | 長什麼樣子 | 為什麼要加 |
| --- | --- | --- |
| **Agent 名牌** | 每個同事腳下有一個小名牌，上面是程式 logo（分得出 Claude Code 跟 Codex）＋登入的 Claude 帳號名稱 | 開好幾個帳號的時候，一眼就知道誰是誰 |
| **Server 標示** | 遠端機器上的 agent 也有自己的辦公桌，桌牌上會貼一個機器名稱的小徽章，每台機器顏色不一樣 | 原版的遠端 agent 只能視訊開會，我想讓大家都進辦公室上班 |
| **Subagent 實習生** | Claude Code 開的 subagent 會變成坐在主管桌前小板凳上的動物實習生（最多顯示 3 隻，再多就顯示「+N」） | 看得到 agent 現在是不是在帶小弟做事 |
| **Shell 標示** | 背景跑著的 shell 會在螢幕右上角顯示一個小小的「$_」終端機（游標還會閃），滑鼠移上去看得到在跑什麼指令；白板上也會記 `SHELLS n` | 不會忘記有東西還在背景跑 |
| **用量上限＝去休息** | Agent 撞到 usage limit 不會被當成卡住，而是乖乖去休息，頭上冒「⏳ 8pm」告訴你幾點恢復 | 撞到上限不是 agent 的錯，不要讓它一直拉警報 😢 |
| **鬧鐘** | 點牆上的貓咪時鐘就能設鬧鐘（5 分鐘～2 小時），時間到會閃紅燈加響鈴 | 等 agent 跑的時候用來提醒自己 |
| **自動換座位** | 有人下班後，坐在後面的同事會往前補位 | 3 個人不會佔掉 5 張桌子 |
| **比較節制的派對** | 10 分鐘內有 6 個 agent 完成工作才會開派對，一小時最多一次 | 原版的派對開太頻繁了 🍕 |

### 側邊面板

| 面板 | 可以做什麼 |
| --- | --- |
| **Files** | 瀏覽目前 pane 所在的資料夾，可以直接**編輯並存檔**（本機、遠端都可以），也能搜尋、刪除（還能 Undo）、複製路徑 |
| **Changes** | 看 git diff，可以橫向捲動；每個 space 可以釘選一個 repo |
| **PR/CI** | 看目前 branch 的 PR、CI check 和 review 狀態，有多個 worktree 也能切換。CI 掛了就按 **Fix with agent**，它會把錯誤 log 和 review 意見整理成 prompt，丟給新的 agent 去修 |
| **Media**（選配） | 預覽影片、圖片、音訊和 HTML，遠端機器上的檔案也能透過 ssh 直接用 mpv 串流播放，不用先下載。影片可以逐格看 |
| **Cron**（選配，限 Windows） | 看 herdr-cron 排程的狀態，可以手動執行、暫停 |

## 安裝方式

### 懶人法（推薦）

直接跟 Herdr 視窗裡的 agent 說：

> Add the layout herdr.dev/layouts/wazenmai/agent-pixel-office

它會去讀 [RECIPE.md](RECIPE.md)，問你要不要裝 Media，Cron 則只會在 Windows 上安裝。

### 手動安裝

1. 把 `layouts/agent-pixel-office.json` 和 `layouts/agent-pixel-office.svg` 複製到 `~/.config/herdr-app/layouts/`。
2. 把 `mods/` 底下的資料夾都複製到 `~/.config/herdr-app/mods/`。不想要 `apo-media` 或 `apo-cron` 的話就不要複製，然後照 RECIPE.md 的「Installing the optional parts」改一下 layout。
3. 把 `keys.json` 的內容合併進你自己的 `~/.config/herdr-app/keys.json`。
4. 每個 mod 都跑一次 `herdr-app check ~/.config/herdr-app/mods/<name>`，最後執行：

   ```
   herdr-app do layout.switch --name agent-pixel-office
   ```

想換回原本的版面，按 `ctrl-shift-l` 就可以了。

## 使用方法

### 跟辦公室互動

- **滑鼠移到同事身上**：冒出 💭 泡泡，顯示那個終端機的標題。
- **點同事或辦公桌**：切到那個 agent 的 pane。
- **點實習生**：偷看一下 subagent 在做什麼。
- **點時鐘**：設鬧鐘。響了之後再點一次時鐘就會停。也可以從終端機設定：`herdr-app do pixel-office.alarm-20`（20 分鐘後響）、`pixel-office.alarm-off`（取消）。
- **辦公室太高或太矮？** 直接拖邊界調整（170～520px）。

### 同事們的狀態

| 狀態 | 他在幹嘛 |
| --- | --- |
| 工作中 | 坐在桌前打字，螢幕上的程式碼會一直跑 |
| 閒置 | 拿著杯子去飲水機旁邊聊天；閒置超過 10 分鐘就去沙發睡覺 zZz |
| 卡住了 | 站起來揮手，頭上有閃爍的「!」；超過 5 分鐘警報大響，整間辦公室閃紅光，他會大喊「HELP!!」 |
| 用量上限 | 去休息，頭上顯示「⏳ 幾點恢復」，不會觸發警報 |
| 完成 | 跳起來比 ✓，按桌鈴「ding!」，撒彩帶直到你去看他 |
| 進出辦公室 | 從門口走進來；下班時抱著紙箱離開 |

另外還有晝夜變化、節慶裝飾（萬聖節、聖誕樹、新年、情人節）、貓咪、掃地機器人和魚，這些都跟原版一樣。

### 快捷鍵

| 按鍵 | 功能 |
| --- | --- |
| `ctrl-shift-i` | 隱藏 / 顯示辦公室 |
| `ctrl-shift-m` | 開關 Media |
| `ctrl-shift-g` | 開關 PR/CI |
| `ctrl-shift-j` | 開關 Cron |
| `ctrl-f` / `f3` / `shift-f3` | 在 Files 編輯器裡搜尋 / 下一個 / 上一個 |
| `ctrl-s` | 在 Files 編輯器裡存檔 |
| `ctrl-z` | 在 Files 檔案列表裡復原剛刪掉的檔案 |

分頁列右邊也有 **Files**、**Changes**、**PR/CI**、**Cron** 按鈕，用滑鼠點也可以。

## 需要什麼？

- **基本**：Herdr 桌面版（要有 `hc`）。
- **Agent 帳號名稱**：要有 `pwsh`（PowerShell 7）。沒有的話，會改從 agent 畫面最下面幾行找 email，再找不到名牌就只顯示 logo。
- **PR/CI**：`git`，還有在這台電腦上登入好的 `gh`。
- **Media**：本機要是 Windows，並且裝好 `mpv`、`python`、`ffmpeg`、`ssh`；遠端機器要有 `python3` 和 `sh`。
- **Cron**：終端機版 `herdr` 加上 `huketo/herdr-cron` plugin，詳細步驟看 RECIPE.md。

## 注意事項 ⚠️

- **截圖或分享畫面前要注意！** 辦公室會把每個 agent 登入的 Claude 帳號名稱顯示在畫面上。
- 辦公室會讀取卡住的 agent 的畫面（用來判斷是不是撞到用量上限），也會讀 `~/.claude*/` 底下的設定檔來找帳號。天氣功能是關掉的，辦公室本身不會連網。
- PR/CI 會透過 `gh` 跟 GitHub 溝通，但在你按下 **Launch** 之前，它不會 commit、push，也不會啟動任何東西。
- Media 會在遠端機器上開一個小小的 HTTP server（只綁 127.0.0.1、使用隨機 token、閒置 30 分鐘自動關閉），再透過 ssh tunnel 連過去。預設只開放 `~` 和 `/tmp`。
- 我自己是在 **Windows 11** 上開發和使用的，macOS 和 Linux 沒有測過。辦公室、Files、Changes、PR/CI 照理說可以用，Media 的播放器和 Cron 目前只支援 Windows。

想知道更多技術細節（版面結構、每個 mod 在做什麼、已知的坑），請看 [RECIPE.md](RECIPE.md)。

## 致謝 🙏

- 辦公室場景和角色像素圖：DustyPolk 的 [herdr-office](https://github.com/DustyPolk/herdr-office)（MIT），用 [PixelLab](https://pixellab.ai) 畫的。再說一次，喜歡的話記得去給原作者一顆星星 ⭐
- `apo-tabs`、`apo-files`、`apo-changes` 一開始是從 Herdr 內建的 `tabs`、`files`、`changes` mod 複製來改的。

## 授權

MIT License，詳見 [LICENSE](LICENSE)。
