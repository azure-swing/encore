# AGENTS.md

本文件面向在本仓库进行二次开发的 AI 编程助手与开发者，说明 **Encore** 的代码架构、修改约束及高频扩展入口。

---

用户文档从 [快速开始](README.md) 进入。日常操作、备份恢复见 [使用手册](docs/README.md)，参数和限流见 [命令行参考](docs/cli.md)。

## 1. 核心约束

1. **主库只读隔离**：查看器（`backend/viewer/engine.py`、`backend/viewer/control.py`）必须以 `?mode=ro` 只读打开 `database/music_tags.db`；用户收藏、备注、反馈、漫游记录与导入歌单写入独立的 `database/viewer_user.db`。
2. **写库互斥锁**：所有写入 `music_tags.db` 的任务（扫描、打标、向量化、副歌补扫）必须持有 `backend/db.py` 的 `acquire_db_lock(db_path)` 跨进程文件锁。
3. **提交安全**：请不要在会 git 上传的目录中写入任何私有密钥。
4. **前端零构建与跨平台**：`frontend/` 为原生 ES Modules，无需打包（`server.py` 已对 `/` 和 `/static/*` 禁缓存）；核心 Python 后端支持 Windows / macOS / Linux（非 Windows 下通过环境变量 `GEMINI_API_KEY` 提供密钥，直接运行 `python backend/...` 替代 `.bat`）。
5. **改后验证**　在隔离工作副本验证。不要将旧版程序、数据库、密钥或缓存复制到验证副本。用临时 `ENCORE_CONFIG_DIR`、示例音频、模拟远端响应和独立的 `--db` 验证首次启动、脱机、异常和混合覆盖。真实曲库和已配置的在线额度不得用于常规回归。

---

## 2. 目录与文件职责

### 根目录与文档

| 路径 | 职责 |
| --- | --- |
| `start.py` / `start_viewer.bat` | 跨平台自检、可选的项目内虚拟环境、Windows 便携运行环境和浏览器启动 |
| `run_tagging.bat` / `run_embeddings.bat` | 调用命令行批处理。与网页分别读取参数，打标脚本会提交待处理音频 |
| `docs/skills/encore-taxonomy-designer/SKILL.md` | 自定义 `gemini-decision-2` MIR 打标题目的设计规范与校准方法 |
| `docs/skills/encore-sound-feature/SKILL.md` | 声音特写（Sound Feature）编排规范与本地候选提取脚本（`scripts/topics.py`） |
| `docs/skills/encore-localization/SKILL.md` | 多语种本地化规范、术语约定与 Agent 自动补译工作流 |
| `scripts/check_i18n.py` | 本地化词条完整性、占位符、键引用与硬编码中文静态检查脚本（已接入 CI） |

### `backend/` — 离线扫描、DSP、MIR 打标与向量化

| 文件 | 职责 |
| --- | --- |
| `backend/config.py` | 默认路径、MIR 模型（`gemini-decision-2`）、MIR 默认限流/并发、代理自动探测、转码参数、可执行文件与 API Key 解析、`PipelineConfig` |
| `backend/catalog.py` / `backend/metadata.py` | 只读快照、可用曲目范围、向量分组与文件名元数据 |
| `backend/local_analysis.py` | 可中断的离线音高图补扫和有界调度 |
| `backend/task_control.py` | 网页任务通过标准输入管道感知停止和服务退出，独立命令行可使用 `ENCORE_STOP_FILE` |
| `backend/db.py` | `music_tags.db` SQLite WAL 表结构与自动迁移、跨进程文件锁 `acquire_db_lock`、单曲二进制打包表（`track_decision_packs` + `decision_layouts`）、无损压缩归档表（`track_decisions_archive`）、精简高相关 `decision_nouls` 与 `rebuild_packs_from_archive` |
| `backend/scanner.py` | 增量扫描（按 `file_size + file_mtime` 复用）、缺失文件标记、跨格式去重（`EXT_PRIORITY`）、跳过 `<60s` 短曲并触发副歌补扫 |
| `backend/audio_decrypt.py` | 私有音频格式解密插件加载器：自动发现 `backend/decryptors/*.py`，统一暴露 `prepare_audio_input` / `decrypt_audio` / `read_proprietary_metadata` / `extract_proprietary_cover` |
| `backend/audio_prep.py` | 调用 `prepare_audio_input`（私有格式内存解密）并用 FFmpeg 转码为临时全曲 MP3（默认 `64k/24kHz/立体声`，超过 `18MB` 自动降为 `32k/16kHz/单声道`） |
| `backend/tempo.py` | 三级自动回退本地 BPM 估计（有 GPU 时 `md_beat_this` → `deeprhythm` → 纯 `FFmpeg + NumPy + SciPy` 多子带局部自相关 DSP；纯 CPU 时 `deeprhythm` → `md_beat_this` → DSP），支持独立离线 CLI（`scan` / `status` / `analyze`）与 `ENCORE_BPM_BACKEND` 覆盖 |
| `backend/chorus.py` | 纯 `FFmpeg + NumPy + SciPy` 本地离线副歌检测（结果写回 `tracks.chorus_start_sec`） |
| `backend/music_mir_taxonomy_v1.6.json` | v1.6 MIR 分类体系定义（`choice` / `score` / `noul`） |
| `backend/taxonomy_adapter.py` | 将分类体系 JSON 编译为 Decisions API 请求体（`compiled_questions.json`，已 gitignore）及 `taxonomy_questions` 表元数据 |
| `backend/gemini_cli.py` | Decisions 请求。优先本机 CLI，缺失时使用内置 HTTP 实现，已提交的请求不跨通道重复发送 |
| `backend/gemini_api.py` | 打标和向量化共享的网络请求、密钥脱敏、退避、额度和批次中止策略 |
| `backend/rate_limiter.py` | MIR 打标与向量化共用的 `SlidingWindowRateLimiter`（60s RPM/TPM 滑动窗口 + 24h RPD 上限 + 实际 Token 校准 + 全局冷却） |
| `backend/main.py` | MIR 管线 CLI 入口（`scan` / `tag-one` / `run` / `status` / `inspect` / `rebuild-packs`） |
| `backend/embeddings.py` | `gemini-embedding-2` 向量化管线与 CLI（`run` / `status` / `similar` / `search`），直连官方 REST `embedContent`，支持 `center` / `mean_pool` 切片与图文联合向量化 |

### `backend/viewer/` — Web 查看器后端

| 文件 | 职责 |
| --- | --- |
| `backend/viewer/server.py` | FastAPI 入口：`Host`/跨站 `Origin` 安全中间件、全部 REST API、支持 HTTP Range 的 `/api/audio/{track_id}` 流媒体、端口探测 |
| `backend/viewer/engine.py` | 内存检索引擎 `MusicEngine`（只读 `music_tags.db`）：二进制打包零拷贝加载、原生二进制 KNN 缓存、相似度融合、IDF 稀有度解释、5 种漫游透镜、桥梁寻路、7 种 2D/3D 星图投影（缓存在 `.cache/`）、纯图双中心校正 |
| `backend/viewer/home.py` / `crate.py` / `showcase.py` | 发现首页（声音特写/随手翻翻/曲库一瞥）、黑胶翻箱策展（Crate）与声音年鉴（Showcase）只读编排引擎 |
| `backend/viewer/similarity.py` / `projections.py` / `cache.py` | 特征缺失时的逐对回退、分块近邻计算、星图投影与原子缓存 |
| `backend/viewer/folder_dialog.py` | 用户主动选择目录时在独立进程中打开本机文件夹选择器 |
| `backend/viewer/guide.py` | 离线渲染多语言使用手册（`docs/README.md` / `docs/guide.<locale>.md`）为 `/guide` 页面 |
| `backend/viewer/i18n.py` | 后端请求级本地化词典加载（`X-Encore-Language`）、`msg()` 格式化与跨语言检索别名索引 |
| `backend/viewer/spectrum.py` | 整曲相对音高走势缩略图生成与 `/api/spectrum/{track_id}` 只读校验 |
| `backend/viewer/control.py` | `/api/control/*` 管理接口：读写 `%LOCALAPPDATA%\Encore\preferences.json`、Windows DPAPI 密钥存储、曲库统计、子进程启停 `main.py` / `embeddings.py` 及日志解析 |
| `backend/viewer/media.py` | 私有格式内存解密 LRU 缓存（默认 8 首）、封面提取（插件 / `mutagen` / 同目录图 / SVG 兜底）与缩略图缓存 |
| `backend/viewer/user_store.py` | `database/viewer_user.db` 存储层（收藏、备注、关联好差评、漫游历史、导入歌单、智能歌单规则、播放统计及记录开关） |
| `backend/viewer/playlists.py` | 多平台公开歌单解析器（网易云 / QQ 音乐 / 酷狗 / Spotify / Apple Music）与本地曲库三级匹配器（专有头部 `musicId` → 标题+歌手+时长 → 标题+时长） |
| `backend/viewer/data/gemini-embedding-2-image-mean-24.npy` | 内置 3,072 维 `float32` 纯图参考均值向量，用于纯图跨模态检索偏移校正 |

### `frontend/`

| 文件 | 职责 |
| --- | --- |
| `frontend/index.html` / `styles.css` / `app.js` / `i18n.js` | 单页应用骨架、模块化样式清单、路由视图协调与零构建本地化运行时 |
| `frontend/locales/{zh-CN,zh-TW,en,ja,ko,es,fr,de,ru}/*.json` | 前后端共用的分域语言包（`shell` / `browse` / `explore` / `editorial` / `almanac` / `service` / `taxonomy`） |
| `frontend/spotlight.js` / `favorites.js` / `track-notes.js` / `motion.js` | 全库搜索与范围选歌、收藏同步、备注草稿与评分、入场动画及加载提示 |
| `frontend/smart-lists.js` / `session.js` / `compare.js` / `history.js` | 智能歌单条件保存与重算、按曲库恢复浏览和播放、双曲对比、主播放器计数及重新发现 |
| `frontend/styles/*.css` | 模块化样式表（`tokens` / `shell` / `components` / `motion` / `views-browse` / `views-explore` / `views-editorial` / `almanac` / `universe` / `onboarding` / `guide`） |
| `frontend/utils.js` / `palette.js` / `theme.js` / `cover-tint.js` | API 封装、导出/Toast、调色板、明暗主题切换与封面环境取色 |
| `frontend/player.js` / `audition.js` / `listening.js` / `pitch-line.js` / `press-art.js` | 全局播放器（队列/副歌跳转/悬浮试听）、对比试听控制器、听感线索、音高走势线与装饰绘景 |
| `frontend/charts.js` / `inspector.js` / `selection.js` | 情绪轴、十维雷达图、右侧曲目详情面板与唱片袋多选暂存 |
| `frontend/discovery.js` / `crate.js` / `crate-card.js` / `poster-utils.js` | 发现首页、黑胶翻箱视图、档案卡与展报共享 Canvas 绘制工具 |
| `frontend/showcase.js` / `showcase-{art,details,poster,score,ui}.js` | 声音年鉴剧场视图、分章编排、详情页、视觉舞台与年鉴展报导出 |
| `frontend/library.js` / `library-{display,results,viewport}.js` | 曲库罗盘、展示格式化、范围与筛选计数、虚拟滚动视口 |
| `frontend/roam.js` / `bridge.js` / `map.js` / `query.js` / `portrait.js` / `artist.js` | 星座漫游、连连看桥梁、2D/3D 星图、语义与标签筛选、曲库画像、艺人/专辑页 |
| `frontend/manage.js` / `settings.js` / `onboarding.js` | 曲库管理（扫描/打标/向量化、日志、歌单导入）、设置页与初次引导 |

---

## 3. 新增私有音频格式解析

私有/加密音频容器通过**插件机制**接入，不改动核心业务代码。

### 3.1 插件位置与接口契约

在已 `.gitignore` 的 `backend/decryptors/` 下新建 `<name>.py`（不以 `_` 开头），`backend/audio_decrypt.py` 会在首次查询时自动发现加载：

```python
from pathlib import Path
from typing import Any

# [可选] 声明扩展名（大小写不敏感，带不带点均可）；省略时默认取文件名 stem
SUPPORTED_EXTS = (".ext1", ".ext2")

# [必填] 纯内存解密，禁止写入临时解密文件。
# 返回 DecryptedAudio、dict 或具备 .metadata/.audio_bytes/.audio_format 属性的对象
def decrypt_audio(path: Path) -> dict[str, Any]:
    return {
        "metadata": {},          # 可选字典
        "audio_bytes": b"...",   # 解密后的标准音频字节流
        "audio_format": "flac",  # 小写容器名，供播放推断 MIME
    }

# [可选，强烈建议] 快速读取头部元数据，避免扫描时全量解密大文件。
# scanner.py 识别：title / musicName、artist（字符串或列表）、album、
# duration_sec（秒）或 duration（毫秒）；playlists.py 额外识别 musicId 用于精确匹配
def read_metadata(path: Path) -> dict[str, Any]:
    ...

# [可选] 提取内嵌封面原始图片字节，无封面返回 None
def extract_cover(path: Path) -> bytes | None:
    ...
```

### 3.2 自动生效链路与仅需按需调整的 3 处联动

插件放入 `backend/decryptors/` 后，以下链路自动接通：`scanner.py`（扫描与元数据）→ `audio_prep.py`（MIR 转码）→ `tempo.py` / `chorus.py`（本地 BPM/副歌）→ `embeddings.py`（音频切片向量化）→ `viewer/server.py` + `viewer/media.py`（Range 播放与封面）→ `viewer/playlists.py`（`musicId` 匹配）。

仅在遇到以下具体需求时修改核心代码：
- **调整跨格式去重优先级**：`backend/scanner.py` 的 `EXT_PRIORITY` 将未列出后缀默认排在 `99`（低于 `.mp3` 等通用格式）；若希望某私有无损格式优先于 `.mp3` 保留，将其加入 `EXT_PRIORITY`。
- **解密输出非内置容器**：`backend/viewer/media.py` 的 `MIME_BY_FORMAT` 默认仅映射 `mp3`/`flac`/`ogg`/`wav`/`m4a`/`aac`；若输出 `opus` 等其他格式，需同步补充 MIME。
- **测试或同进程重载**：插件表在进程内缓存，在测试中动态创建插件后需调用 `audio_decrypt.reset_decryptor_cache()`。

---

## 4. 在线任务配置

**Agent 代配曲库时**，先按用户选定的目录做本地扫描，无需密钥。按情绪、乐器筛歌可选听感打标（Decision），按声音找相似曲可先做向量化（Embedding）。只在用户授权的范围内发送音频。

默认限流按使用 Google Gemini API 免费额度的场景设置。当前项目对应模型有余量时，可在「设置 → 代理与任务参数」或 CLI 分别放宽两类任务的 RPM、TPM 和并发，按实际日额度设置 RPD。先跑少量歌曲看 Token 用量，频繁遇到 429 就降速，日额度用尽后等恢复再续跑。网页「在线分析上限」与 CLI `--limit` 都按首数计，分段和重试可能多次请求。网页填 `0` 表示不限首数，CLI `--limit 0` 表示处理零首。

- 默认限流和命令行参数放在 [命令行参考](docs/cli.md)。`config.py` 定义 Decision 默认值，`embeddings.py` 定义 Embedding 默认值。`viewer/control.py` 的 `Preferences` 和 `frontend/settings.js` 的上下界需要同步。两类任务的并发和限流独立。向量配置使用 `embed_` 前缀，`embed_mode` 选择取中段或全曲分段平均。
- 网页只将当前配置目录下的待处理歌曲交给在线任务。命令行向量化显式传 `run --music-dir` 可指定相同范围。网页代理留空表示直连，CLI 使用命令行或环境配置。
- `gemini_api.API_ROOT` 为内置 HTTP 接口的共同根路径。模型、维度和图像校准向量须匹配。在线图文查询按用户操作发起，使用短超时并允许本地文本回退。`local_only` 必须在生成网络请求前生效。
- `rate_limiter.py` 负责本机窗口和冷却。认证或持续服务故障通过 `BatchStopped` 传递。任务暂停保留已写结果。存入主库之前检查全部题目、选项及数值的合法性。

## 5. 其他高频二次开发入口

### 5.1 扫描目录、忽略列表与 `<60s` 短曲阈值

- 默认目录与排除目录：`backend/config.py` 的 `DEFAULT_MUSIC_DIR`、`EXCLUDED_DIR_NAMES`。
- 短曲阈值仅在 `backend/config.py` 的 `MIN_DURATION_SEC` 定义。新增查询请复用 `backend/catalog.py` 的 `eligible_sql`。调整后复核扫描、统计、可播放范围、待处理队列和副歌生效条件。

### 5.2 自定义 MIR 分类体系（动态 vs 硬编码边界）

编辑 `backend/music_mir_taxonomy_v1.6.json` 前先读 `docs/skills/encore-taxonomy-designer/SKILL.md`，改后跑 `python backend/main.py --music-dir <样本目录> --db <隔离数据库> tag-one --path <音频路径>` 验证（经用户授权后才可发送样本音频，会自动重编译 `compiled_questions.json` 并同步 `taxonomy_questions`）。

- **无需改代码**：在已有 `category` 下增删普通 `score` / `noul` 题时，`viewer/engine.py` 动态读取并自动从 `"English / 中文"` 拆出中文名。
- **需同步修改的硬编码位置**：
  - `backend/viewer/engine.py` 顶部：`HIDDEN_CHOICE_IDS` / `HIDDEN_NOUL_IDS`（隐藏字段控制）；`GENRE_CATEGORIES` / `TIMBRE_CATEGORIES` / `GENERIC_CATEGORIES` / `CATEGORY_LABELS_ZH`（新增 `category` 时登记，否则不参与流派/编曲透镜并回退英文名）；`CHOICE_LABELS_ZH` / `CHOICE_VALUE_ZH`（新增 `choice` 选项时补中文，否则直接显示英文 id）；高频平淡标签降权已改为按当前数据库 DF/IDF 动态计算。
  - `backend/viewer/facets.py` 和 `frontend/sound-filters.js`：曲库和找歌共用按当前数据生成的条件目录。修改题型后检查答案、置信度与缺失值的处理，并复测从声音特写进入找歌时的阈值。
  - `backend/main.py`：`--upgrade` 按 `tag_version` 筛选待重标曲目，大版本升级需确认比较逻辑。

### 5.3 推荐算法、星图与外部歌单扩展

- **`backend/viewer/engine.py` 关键入口**：相似度与融合权重 `_*_sim_row` / `_hybrid_sim_row`；漫游透镜 `LENS_META` / `get_neighbors()`；关联解释 `explain_pair()`；桥梁寻路 `find_bridge()` / `_build_knn_graph()`；星图与聚类命名 `_build_or_load_galaxy()` / `_projection_feature_matrix()` / `_describe_clusters()`。
- **新增外部歌单平台**：在 `backend/viewer/playlists.py` 新增平台拉取函数并注册进 `fetch_playlist()` / `detect_playlist_source()`（已支持网易云、QQ 音乐、酷狗、Spotify、Apple Music），复用 `match_playlist_tracks()` → `backend/viewer/server.py` 的 `/api/playlists/import` 统一入库。

### 5.4 多语种本地化工作流（Agent 自动补译 + CI 兜底）

所有新增或修改的界面与查看器后端文案都必须接入本地化词典，禁止在 `frontend/` 或 `backend/viewer/` 中新增硬编码中文：

1. **先维护简体中文基础词条**：将新文案写入 `frontend/locales/zh-CN/*.json`，前端使用 `trText` / `htmlMsg` / `data-i18n*`，后端使用 `viewer.i18n.msg`。
2. **运行本地化检查**：执行 `python scripts/check_i18n.py --json`，定位缺失词条、占位符不一致或遗漏的硬编码文本。
3. **优先使用 Gemini 模型补齐目标语言**：遵循 `docs/skills/encore-localization/SKILL.md` 的术语约定（约定俗成的音乐流派与专业术语如 `City Pop`、`Drum & Bass`、`Lo-Fi`、`BPM` 等不强行意译），在 T3 Code 中优先由 Gemini 完成或委派翻译，本地终端可通过 `agy` 调用 Gemini。不得消耗曲库分析用的 `GEMINI_API_KEY` 额度。
4. **提交前复核**：执行 `python scripts/check_i18n.py` 与离线测试全部通过；GitHub Actions CI 会在每次 push / PR 时自动运行同一检查脚本兜底。
