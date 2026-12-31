# Encore 命令行参考

[快速开始](../README.md) · [使用手册](README.md)

在项目根目录执行。示例使用 Windows 路径，请换成自己的音乐目录。macOS 和 Linux 可把 `python` 换成 `python3`。便携版使用 `.\runtime\python.exe`，项目虚拟环境使用 `.\.venv\Scripts\python.exe` 或 `.venv/bin/python`。

## 启动和自检

```sh
python start.py --check
python start.py --no-open --port 8765
python start.py --db "./database/studio.db"
```

`--check` 只检查依赖和可选工具。启动不带参数会打开默认浏览器，`--no-open` 让服务留在终端。服务默认监听 `127.0.0.1`。`ENCORE_PORT` 可以改变首选端口。

`--db` 用来隔离另一份曲库。示例中个人数据放入 `database/studio.user.db`，缓存放入 `database/.studio.db.cache/`。这个库可以单独提供 `database/studio.features.json` 作为首页声音特写稿。选曲篮按安装位置和曲库路径分别保存。为每个主库起不同的名字，例如 `studio.db` 和 `home.db`，避免把个人库选为主库。

音乐目录、代理、密钥和任务参数默认共用。多库同时工作时，可以在启动前为每个进程指定不同的 `ENCORE_CONFIG_DIR`。网页启动的任务随服务退出而停止领取新曲目。需要独立运行的批处理可以用下面的命令。

## 扫描与查询

```sh
python backend/main.py --music-dir "D:\Music" scan --metadata-only
python backend/main.py --music-dir "D:\Music" scan
python backend/main.py status
python backend/main.py inspect --path "D:\Music\Artist - Song.flac"
python backend/main.py inspect --path "D:\Music\Artist - Song.flac" --full
python backend/main.py rebuild-packs --threshold 0.50
python backend/embeddings.py status
python backend/embeddings.py similar --track-id 42 --top-k 10
```

第一行只入库、读元数据和去重，第二行补本地音高线与副歌。首次使用二选一即可。`status` 和 `inspect` 只读（加 `--full` 可从归档表查看全量原始概率与置信度），`similar` 需要库里已有匹配的向量。`rebuild-packs` 可随时从无损压缩归档表按新阈值重建单曲二进制包与 SQL `decision_nouls` 高相关标签。命令行处理完后，在网页点「曲库管理 → 刷新曲库」读取已有结果。

`main.py` 的 `--music-dir`、`--db`、`--taxonomy`、`--proxy` 和限流参数放在子命令前。`embeddings.py` 的 `--db`、`--model`、`--proxy` 放在子命令前，`--music-dir`、`--mode`、`--dim` 和限流参数放在 `run` 后。

## 在线分析

下面的命令会联网，打标和向量化会发送音频。请在启动终端中配置 `GEMINI_API_KEY`。命令行也识别 `GOOGLE_API_KEY` 和 `GEMINI_FREE_API_KEY`。不要将密钥写入项目、批处理或命令历史。网页中加密保存的密钥用于网页发起的任务。

```sh
python backend/main.py --music-dir "D:\Music" run --limit 3 --no-retry-errors
python backend/embeddings.py run --music-dir "D:\Music" --mode center --limit 3
python backend/embeddings.py search "雨后的街道，柔和的鼓机" --top-k 10
```

- `run` 选取已扫描的待处理项。`main.py run --rescan` 会先重扫，`--no-retry-errors` 跳过既有失败项。`embeddings.py run --retry-errors` 会同时处理旧的失败项。
- **限制范围**　命令行向量化省略 `--music-dir` 时处理整份数据库的待处理项。网页只处理设置中的目录。命令行省略 `--limit` 代表不限首数，传 `--limit 0` 代表本次零首。网页中的 `0` 表示不传这个限制。
- `center` 默认取中间最多 180 秒，`mean_pool` 对已知时长的长曲分段取平均。计划保留图文搜索时，建议使用默认的 `gemini-embedding-2` 和 3,072 维。修改输出维度不会替换同模型已经完成的向量。
- `tag-one --path` 可以处理单首已入库的歌曲，也能覆盖已有的标签，实际会发送音频。`run --upgrade` 只重做分类版本较旧或未记录版本的已完成曲目。它会消耗配额，需要时加上 `--limit` 控制范围。
- Windows 的 `run_tagging.bat` 可选择仅本地扫描、试做 3 首或处理全部待打标歌曲。传入参数运行该脚本会直接扫描并打标。`run_embeddings.bat` 提供向量化交互选择。它们使用命令行环境和默认目录，不读取网页中保存的目录或密钥。只想离线听歌时，双击 `start_viewer.bat` 即可。

### 本机默认限流

| 任务 | 并发 | 每分钟请求 | 每分钟 Token | 每日请求 |
| --- | ---: | ---: | ---: | ---: |
| Decision 听感标签 | 1 | 1 | 46,000 | 9,800 |
| Embedding 音频向量 | 1 | 90 | 27,000 | 950 |

这些是程序的本地节流设置，服务商实际可用额度以你的账户为准。免费额度和收费情况请自行确认。短时限流会退避重试。每日限额、权限问题或持续不可用会暂停队列。已完成歌曲仍可用。退出码 `75` 表示任务暂停。重启后根据库中近 24 小时成功记录估算使用量，失败重试和未完成分段可能造成偏差。

```sh
python backend/main.py --music-dir "D:\Music" --rpm 2 --tpm 46000 --rpd 5 --concurrency 1 run --limit 3
python backend/embeddings.py run --music-dir "D:\Music" --rpm 6 --tpm 27000 --rpd 10 --concurrency 1 --limit 3
```

命令行代理按 `ENCORE_PROXY`、`HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 依次读取。未设置时探测 `127.0.0.1:7890`。需要直连可在子命令前传 `--proxy ""`。网页以「设置」为准，留空直连。`ENCORE_MUSIC_DIR` 可覆盖默认音乐目录，网页已有配置优先。

## 本地分析与扩展

```sh
python backend/chorus.py status
python backend/chorus.py scan --workers 2 --limit 10
python backend/tempo.py status
python backend/tempo.py analyze --path "D:\Music\Artist - Song.flac" --backend dsp
python backend/tempo.py scan --backend dsp --workers 2 --limit 10
```

副歌与节拍估算在本机完成。`dsp` 使用 FFmpeg、NumPy 和 SciPy。自动选择模式会尝试可用的可选节拍模型，失败后回退到 DSP。`--force` 会重新计算已有的对应结果。

维护分类体系时，先阅读[标签设计说明](skills/encore-taxonomy-designer/SKILL.md)。撰写首页声音特写可以参考[特写模板](skills/encore-sound-feature/assets/feature.template.json)。请在单独的数据库上试改，避免替换日常曲库中的分析结果。

所有主库写入任务必须通过同一份数据库的文件锁串行执行。查看器只读主库。不要在任务运行中复制单个数据库文件，备份请按[恢复步骤](README.md#备份升级与恢复)处理。
