# 自动化：让它自己更新、自己备份

装完就扔着不管，会出两个问题——不是「功能少一点」，是「会丢东西」：

1. **新写的笔记不进索引。** 你每天往里写字，但索引不会自己更新。搜索时会兜底扫一遍文件，能搜到，但分数低、排在后面，久了就越来越不准。
2. **数据库没有任何备份。** 硬盘坏、误删、同步软件冲突、手滑覆盖，任意一次就回到装好那天，写过的全没了。

这两件事都可以让它每天自己干，你一次都不用管。

---

## 要做哪两个任务

| 任务 | 多久一次 | 跑什么 | 干完的效果 |
|---|---|---|---|
| **索引同步** | 每天 1 次 | `brain-sync.js`，然后 `render-mirrors.js` | 新笔记编进索引，`_近期.md`、`AGENTS.md` 跟着更新 |
| **数据库快照** | 每天 1 次 | `db-snapshot.js` | 生成一份能直接拿去恢复的单文件，保留最近 14 份 |

时间这样排：快照放在**深夜**（比如 03:00），同步放在**白天你可能在写字的时候**（比如 12:30）。两者别同时跑。

---

## 你是 AI：照这个做

用户不懂技术。**每一步都要给出实际命令，不要让他自己填。**

### 第 1 步 · 先确认 node 的绝对路径

```powershell
(Get-Command node).Source
```

拿到的是类似 `C:\Program Files\nodejs\node.exe`。

**注意别拿错 node。** 如果你（AI）是在自己的运行环境里执行这条命令，拿到的可能是你自己工具链里的 node（某个软件自带的版本），不是用户电脑上那个。这种路径今天能跑，软件一升级就失效。

按这个顺序挑：

1. 项目里有 `.runtime\node\node.exe` → **优先用它**，它跟着文件夹走，不会丢。
2. 否则让用户在他自己的 PowerShell 里跑 `where.exe node`，用那个结果。
3. 只有确认是用户自己能用的那份，才用你这边查到的路径。

**如果用的是便携版**（文件夹里有 `.runtime\node\node.exe`），就一定用那个的绝对路径，别用系统那个——便携版可能没进 PATH，计划任务里会找不到。

### 第 2 步 · 建同步任务

```powershell
$node   = "C:\Program Files\nodejs\node.exe"
$root   = "D:\brain"
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$root\.scripts\brain-sync.js`""
$trigger = New-ScheduledTaskTrigger -Daily -At 12:30
Register-ScheduledTask -TaskName "外置大脑-每日同步" `
  -Action $action -Trigger $trigger `
  -Description "每天把新笔记编进检索索引，并刷新 AI 入口文件" -Force
```

`$root` 换成用户真正的文件夹路径。**路径有空格不用管**，PowerShell 的引号已经把它包住了。

### 第 3 步 · 建快照任务

```powershell
$node   = "C:\Program Files\nodejs\node.exe"
$root   = "D:\brain"
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$root\.scripts\db-snapshot.js`""
$trigger = New-ScheduledTaskTrigger -Daily -At 03:00
Register-ScheduledTask -TaskName "外置大脑-每日快照" `
  -Action $action -Trigger $trigger `
  -Description "每天给记忆库拍一份可恢复的快照，保留最近 14 份" -Force
```

### 第 4 步 · 当场跑一次，确认不是「建好了但跑不通」

```powershell
Start-ScheduledTask -TaskName "外置大脑-每日同步"
Start-ScheduledTask -TaskName "外置大脑-每日快照"
```

等 10 秒，然后查结果——**别只看「任务已启动」，要看真产出**：

```powershell
Get-ScheduledTaskInfo -TaskName "外置大脑-每日快照" | Select-Object LastTaskResult, LastRunTime
Get-ChildItem "D:\brain\.brain\backups" | Select-Object -Last 4 Name, Length
```

- `LastTaskResult` 是 `0` → 成功
- 备份目录里出现今天的 `brain-YYYYMMDD-HHmm.sqlite` → 真的成了
- 是 `1` 或非 0 → 把 `LastTaskResult` 和文件列表原文贴给用户，别自己猜

> 快照目录在**库所在位置**的 `backups/` 下。库默认在 `<文件夹>/.brain/`，所以路径是 `<文件夹>\.brain\backups\`。如果用户设过 `BRAIN_DB_DIR`，就跟着那个走。

---

## 你是用户：不想用命令，就点鼠标

1. 按 `Win + R`，输入 `taskschd.msc`，回车。
2. 右边「创建基本任务」。
3. 名称填 `外置大脑-每日同步`，下一步。
4. 触发器选「每天」，时间填 `12:30`，下一步。
5. 操作选「启动程序」。
   - 程序或脚本：node 的完整路径，比如 `C:\Program Files\nodejs\node.exe`
   - 添加参数：你的文件夹路径 + `\.scripts\brain-sync.js`，比如 `D:\brain\.scripts\brain-sync.js`
   - 起始于：**留空**（脚本自己知道在哪）
6. 完成。再照样建一个 `外置大脑-每日快照`，时间改成 `03:00`，参数换成 `db-snapshot.js`。

---

## 怎么知道它真在跑

不用天天查，隔几天看一眼这两个地方就够了：

- **备份目录里有今天的文件** → 快照在跑。没有就是没跑。
- **在 AI 里问一句「我昨天写了什么」** → 能答上来，说明同步也在跑。

任务跑了但出错的情况很少见，常见就三种：node 路径写错、文件夹被挪走了、客户端正开着写库（快照会提示「关掉客户端再跑一次」）。

---

## 怎么取消

```powershell
Unregister-ScheduledTask -TaskName "外置大脑-每日同步" -Confirm:$false
Unregister-ScheduledTask -TaskName "外置大脑-每日快照" -Confirm:$false
```

取消只是不自动跑了，**笔记和备份文件都还在**，一个都不删。

---

## 三条注意

1. **别把文件夹放在 OneDrive、坚果云这类同步目录里。** 同步软件会在后台读写数据库文件，轻则锁库，重则把库改成半截。要同步就同步 `日记/`、`项目/` 这些文本目录，别同步 `.brain/`。
2. **笔记本电脑合盖休眠时任务不会跑。** 任务计划程序默认「错过后不补」。想要它补跑，在任务属性 →「设置」里勾上「如果错过了计划开始时间，请尽快启动任务」。
3. **备份文件夹和原库一样敏感。** 里面是全库内容，别放到公共网盘或共享目录。要带走就整个文件夹拷走。

---

## 脚本自己也能单独用

不想建计划任务，手动跑也行：

```bash
node .scripts/brain-sync.js          # 同步索引
node .scripts/db-snapshot.js         # 拍一份快照
node .scripts/db-snapshot.js --keep=30   # 想多留几份，改成保留 30 天
node .scripts/db-snapshot.js --dry-run   # 只看要干什么，不写文件
```

快照成功时会打印表数量和校验值。**恢复的时候用这份快照替换 `brain.sqlite`，然后删掉同目录的 `brain.sqlite-wal` 和 `brain.sqlite-shm`**，再重启客户端——不删那两个边车文件，客户端可能读到旧数据。
