# TBN-Translator 工作区（只读参考库）

本工作区只给 TBN+ 直播字幕翻译会话做参考查阅。**只读**：不要写入、修改、移动或删除任何文件，不要执行任何会改动文件的命令。
其中 `.reflect_history/` 只有反思会话可以写，`.runtime_logs/` 只有浏览器扩展可以写；其余目录与文件对所有会话一律只读。

## 文件布局

| 文件 | 内容 |
|---|---|
| `glossary.md` | 神学术语、人名地名、教会用语的中英对照表 |
| `programs/tbn_hosts.md` | TBN 常见讲员、节目与口头习惯 |
| `prompt_rules.md` | L2 跨频道动态规则（由 `[TBN-Reflect]` 反思会话自动维护，硬上限 2400 字符） |
| `channels/<slug>.md` | L2b/L3 频道专属小抄（按需自动生成，硬上限 1200 字符） |
| `.reflect_history/<YYYY-MM-DD>/` | 反思会话的备份与报告目录：修改文件前把原文件备份到这里（保留旧版供回滚）；每次反思另写一份 `report.md` 诊断报告（没有改动也要写），说明这段时间看到了什么、为什么改或为什么不改 |
| `.runtime_logs/` | **只读**。浏览器扩展自动写入的运行日志（`<日期>_<时分秒>.jsonl`，每行一条结构化事件：进入 / 切换 / 离开频道、每一轮翻译的延时分解、卡顿取消、上下文压缩、主机故障、点播运行事件），保留 30 天后由扩展自动清理。任何会话都不要在这里写入、修改、移动或删除文件。点播（VOD）相关字段：`channelSlug` 为 `vod-<slug>`，`streamKind` 为 `vod-vtt`；`runtime_event` 的 `kind` 出现 `no_captions`（无英文字幕的点播节目，`reason` 说明是 `no-caption-track` 还是 `empty-track`）或 `overload_skip`（直播字幕积压跳过） |
| `title_translations.json` | **只读风格参考**（由浏览器扩展自动维护，仅本地保留，不进分享包）。记录 19 个置顶直播频道的人工精校中文短标题（`source: "pinned"`）与首页前三排节目卡片的 AI 翻译短标题（`source: "ai"`，每条 1–4 个汉字）。`[TBN-Title]` 标题翻译会话在翻新节目前会读取它作为用词与风格参考；该会话为只读权限，严禁修改此文件，由扩展在校验长度后以确定性的方式合并写入 |
| `bible/INDEX.md` | 圣经 66 卷索引：卷代码、中英文书卷名、章数、对应文件 |
| `bible/cnvs_en/` | 《圣经·新译本》简体与英文（KJV）逐节对照，每卷一个文件，每节一行 |
| `bible/lookup_bible.py` | 可选的快速查经脚本（只读） |

对照文件的每一行是一节：

```
<卷代码> <章>:<节> | <英文> | <新译本>
Rom 4:19 | And being not weak in faith, he considered not his own body now dead ... | 他快到一百岁的时候，想到自己的身体好像已经死了……
```

## 怎么查

1. **显式引用**（讲员报了出处，如 Romans 8:28、诗篇 23 篇）：在对应书卷文件里找以 `Rom 8:28 |` 开头的那一行。书卷代码与文件名见 `bible/INDEX.md`。
2. **隐式引用**（讲员直接背诵英文经句，没报出处）：取句中 3–4 个关键英文实词，在 `bible/cnvs_en/` 里搜索英文栏，命中的行右侧就是新译本原句。
3. 每行只有一节经文，按行读取或搜索，返回内容很小。不要通读整卷。

### 文件名与搜索路径（照着写，别臆造）

`bible/cnvs_en/` 里的文件名是**序号 + 书卷代码 + 英文名（无空格）+ 中文名 + `.txt`**，例如：

```
09_1SA_1Samuel_撒母耳记上.txt
23_ISA_Isaiah_以赛亚书.txt
45_ROM_Romans_罗马书.txt
```

因此**不要**写 `bible/cnvs_en/Romans.txt`（不存在，`grep` 会以 `exit 2` 报 IO error）。搜索时把路径**直接设为目录**，让工具自己匹配文件：

```bash
grep -rn "^Rom 8:28 |" bible/cnvs_en/
grep -rni "considered not his own body" bible/cnvs_en/
```

要找某一卷的确切文件名，先 `ls bible/cnvs_en/` 或看 `bible/INDEX.md`，不要靠猜。

## 三层提示词与自动反思（说明）

- **L1 协议内核**（不可变）：NDJSON 输出格式、id 覆盖规则与内容安全过滤，由扩展内置。
- **L2 `prompt_rules.md`**：跨频道通用质量规则，扩展在会话建立/热同步时读取并追加到系统提示词末尾（≤ 2400 字符，超长或仅注释则忽略）。
- **L2b `channels/<slug>.md`**：当前播放频道的专属小抄（常驻嘉宾、专名、语风）；按 `channelSlug` 读取（≤ 1200 字符），切台时只更新系统提示词尾部。
- **`[TBN-Reflect]` 周期反思**：独立于实时翻译会话，按增量时间区间自主调查——先浏览 `.runtime_logs/`（只读）里覆盖该区间的运行日志，弄清这段时间看过哪些频道（`channelSlug`，点播为 `vod-*`）与字幕流类型（直播 `cea608` / `webvtt` / `master`，点播 `vod-vtt`）、何时切台、哪些轮次延时偏高、是否有点播节目报过 `no_captions`，再用 DSH 的 `session_event_search` / `session_event_read` 检索 `[TBN-Sub]` 会话里同一段对话；仅在发现重复问题时更新 `prompt_rules.md`、`glossary.md`、`programs/tbn_hosts.md` 或 `channels/<slug>.md`（`vod-*` 频道没有专属小抄，也不读取）；改动前把原文件备份到 `.reflect_history/<YYYY-MM-DD>/`，并在同一目录写出本次的 `report.md`；绝不触碰 `bible/`、`AGENTS.md` 与 `.runtime_logs/`。

## 查经脚本（可选）

```
python bible/lookup_bible.py "Rom 4:19"                 按出处查（可写多项：Rom 4:19-21; John 3:16）
python bible/lookup_bible.py --search "considered not his own body now dead"   按英文关键词找隐式引用
python bible/lookup_bible.py --search "deadness of Sarah" --top 5
```

脚本只读取 `bible/cnvs_en/` 下的文件，不写任何东西。
