# Encore User Guide

[Back to Quick Start](../README.md) · [CLI Reference](cli.md)

## Bringing Your Music In

**First scan** — Choose a local folder on the home page, or enter the full path under **Settings → Music Directory & Analysis** and save. Spaces and non-ASCII characters in the path are supported. If the folder picker is unavailable, copy and paste the path from your file manager. Subfolders are included automatically.

Supported formats include MP3, FLAC, WAV, M4A, Ogg, Opus, AAC, WMA, and AIFF. Actual decoding depends on the underlying audio codec. Unsupported proprietary formats are skipped without preventing other tracks from being imported.

**Large libraries** — Under **Library Manager → Task Options**, check **Quick scan (skip pitch contour and chorus)**. Once imported, you can play, search, and favorite tracks immediately. When you want to fill in pitch contours later, uncheck the option and click **Scan New Files**. You may leave the management page as long as the local server keeps running.

**Multiple folders** — Save each directory in turn and scan them one by one. Tracks from each scan are merged into the same library, and Library Manager displays totals for the whole library. Web-based tagging and embedding only process pending files inside the currently configured directory and its subfolders. Switching directories does not remove previously scanned tracks.

**Replacing files or moving drives** — Re-scan the original directory. The scanner reuses unchanged results based on file size and modification time. If the audio content at an existing path is replaced, its previous analysis becomes invalid. Duplicate formats of the same song are deduplicated; if the primary version goes missing, another copy can take its place. Audio files known to be shorter than 60 seconds are excluded from standard lists. Records for missing files are preserved—reconnect the drive, restore the original paths, and re-scan to recover them.

Files moved to a completely new path may receive a new track ID. To keep existing favorites and analysis links intact, preserve the drive letter and directory structure whenever possible before migrating. If an external drive is disconnected, reconnect it before scanning.

## From Listening to Picking

**Favorites** in the sidebar shows tracks you’ve marked with a heart across the entire library. Click `+` beside a track to put it in **Selection** for later. Create a local playlist to keep a set of tracks in order.

- **Track actions** — In Library, Find, or an artist’s track list, click the cover or double-click the row to play. Click a title to open the track profile, or an artist or album name to open its page. Click `…`, right-click a track, or focus it and press `Shift+F10` to open the menu. You can play the track next, start Roam or a Sound Bridge, locate it on the Map, or show it in its folder. Press `Esc` to close the menu or profile.
- **Return to where you left off** — Use the back and forward buttons at the top left, browser navigation, or mouse side buttons. Within the same tab, going back restores your filters, sort order, selected track, scroll position, and open track profile. The Roam anchor and comparison track, Sound Bridge route and stops, and Map view are preserved as well. See **Resume & Recently Played** for what happens after you reload the page.
- **Track profile** — Start with the listening summary and similar tracks. Expand **Detailed analysis** to view available scores, the radar chart, and tags ranked by relevance. Hover over a tag to check its confidence when available, or click it to continue in Find. Drag the left edge of the track profile to resize it, or focus the edge and use the left and right arrow keys. Your browser remembers the width. Double-click the edge to reset it.
- **Library** — Press `/` to search within the current scope, and click column headers to change sorting. The cover strip at the top and the index on the right follow the active filters and sort order. Click a cover in the top strip to jump to that track. When sorting by BPM, energy, or brightness, values are shown directly and tracks without measurements appear at the end.
- **Mood Compass** — When mood data is available, switch to the Mood Compass at the top and click a quadrant or drag a selection box. Each quadrant shows how many tracks remain selectable under your current search and filters. To bring unanalyzed tracks back into view, remove the active mood filter.
- **Refine in Find** — Narrow down a set of tracks in Library using keywords, favorites, or other filters, then click **Continue in Find** next to the result count. The list keeps its current order initially, and tag counts, text search, and image search are all scoped to this subset. Click **Back to Library** to return to your previous position.
- **Quick Search** — Press `Ctrl+K` or `⌘K` to search across the entire library. Use the Up/Down arrow keys to move, `Enter` to play, and `Esc` to close. When opening the track picker from Roam or Sound Bridge, search follows the active playlist and `Enter` selects the track.
- **Audition & Preview** — The wave in each track row's background summarizes the relative pitch contour of the full mix; hover over the mood area to inspect timestamps. Rows without pitch data leave the background blank. Click the bottom progress bar to seek, or jump straight to the estimated chorus position when a chorus marker is available. Enable hover preview in Settings. When the main player is idle, hover over a cover for two seconds to preview the track. Move away to stop. A/B comparison auditions and guessing previews play for about 12 seconds each while preserving your existing playback queue.
- **Favorites & Notes** — **Favorites & Notes** in Crate also includes tracks with written notes or star ratings. Notes in a track profile allow up to 300 characters; if saving fails, click **Retry** on the same page—refreshing the page discards unsaved drafts.
- **Find by tags** — In **Find → Tracks & Filters**, browse tags by category on the left and scroll through tracks independently on the right. The number next to an unselected tag shows how many tracks remain if you add it. For single-choice filters, the count assumes you replace your previous choice. Selected tags show the current result count, and tags with zero matches stay visible. Click an active filter at the top to adjust its range or exclude it, or click `×` to remove it. Click **Hide Tags** to give track titles more room.
- **Ranking** — Tracks must meet all selected conditions. Ratings default to 3–5 and yes/no tags require a probability of at least 50% by default. To rank by relevance, Encore divides ratings by 5, then averages them with tag probabilities using equal weights. It inverts values for excluded conditions. Confidence only filters results. A positive minimum also excludes tracks with no confidence value for that condition. Filtering runs locally.
- **Text & Image Search** — Switch to this tab in **Find**, then enter a scene description or pick an image. Checking **Local only** searches only existing titles, artists, albums, and tags, and clears any image queued for upload. This choice is remembered for the current browser and address.
- **Selection** — In Find results, use Up/Down arrows to navigate, `Space` to play, `Y` to add, and `N` to skip. Click **Undo skip** to bring tracks back one by one, or click **Restore all**. Selection supports continuous playback and export to M3U8 or CSV. Exported playlist files reference local file paths and do not contain the audio files themselves.
- **Roam** — Start from any track and switch between lenses such as sound feel or mood. When two tracks both have analysis data, shared Audio Embeddings and Sound Tags are prioritized. When comparable features are missing, Roam falls back to shared album, artist, folder, and track duration.
- **Sound Bridge** — Pick a start track and an end track, then A/B audition along the intermediate tracks connecting them. You can try within a single playlist first or switch back to the full library for more options.
- **Map** — Audio Embeddings or Sound Tags form the sonic space; right after scanning, tracks are arranged using local folder metadata. Searching updates the legend counts, and clicking a legend item highlights that group. Click **Reset** to clear search and highlights and restore the camera while keeping the active playlist. Click the close icon beside the playlist name to return to the full library. For very large libraries or if a projection fails to compute, Map falls back to a simpler layout while playback and search remain available.
- **Sound Almanac** — Generated from the analysis actually available in your current library. Middle-chapter themes such as hidden gems, arrangement, and bridges are selectable. Sections with too few tracks are temporarily hidden. Sound Almanac reflects the sonic profile of your collection, not a play-count ranking.

To keep page transitions and covers static, enable **Reduce Motion** in your operating system. Playback progress and page controls remain fully functional.

### Preview, queue, and Focus player

Click the headphones icon in Find or the preview button in a track profile. The main player pauses and keeps your position and queue. A separate bar shows progress through the 12-second preview. Choose **Stop preview** to end it, then resume your original track when ready. Choose **Play full track** to play the previewed track from the beginning.

In the track menu, choose **Play Next** to insert a track right after the current one, or **Add to Queue** to append it to the end. Click **Play Queue** in the bottom bar to see the queue source and current track. Drag tracks or use the up/down buttons to reorder, and click `×` to remove one. Click the cover in the bottom bar to open the **Focus player**. Your position and queue stay the same. Press `Esc` to exit.

### Saving a Set of Conditions

When entering **Find → Tracks & Filters** directly, you can also select tags or enter keywords and click **Save as Smart Playlist**. Track subsets carried over from Library, temporary skips, reference tracks, and text/image queries are not saved as dynamic rules.

1. Open Library or an imported playlist in the sidebar. Narrow the list with search, favorites, Mood Compass, or filters, and choose a sort order. You can save the rules even if there are currently no matches.
2. Click **Save as Smart Playlist** next to the result count and enter a name. The starred playlist appears in the sidebar. Results are recalculated every time you open it, so newly added or newly analyzed tracks appear automatically.
3. After opening a Smart Playlist, you can tweak conditions temporarily; only clicking **Update Smart Playlist** overwrites the saved rules. Use **Save As** to keep both versions. Click **•••** to the right of a sidebar playlist to rename or delete it—original tracks and imported playlists remain untouched.
4. Click the close icon beside the name to exit a Smart Playlist. To query further within the matched tracks, click **Continue in Find**. If the source imported playlist has been deleted or sound families have changed, re-select conditions within the available scope.

### Dual-Track Comparison

Click a track title to open its profile, choose **Compare Two Tracks**, and search the full library for the second track. Alternatively, add two or more tracks to Selection, open comparison from there, and switch tracks using the dropdown menus.

Use the `A` and `B` keys or the audition buttons beside each cover to switch clips; press the same key again to stop. Playback starts about two seconds before the chorus when available, or from the beginning if no chorus marker exists. Auditioning pauses the main player; after closing the comparison panel, you can manually resume the original track. Click **Find Bridge Between These Two** to use them as start and end points. If either track is outside the current playlist, the button prompts you to switch to the full library.

The solid blue line represents A and the dashed orange line represents B. The radar chart compares only dimensions where both tracks have values, requiring at least three shared dimensions. Pitch contours are aligned by each track's full-length progress to compare relative shape and movement—they should not be used to judge absolute pitch or musical key.

### Resume & Recently Played

- **Resume** — If you were browsing Library before closing the tab, opening Encore again in the same browser and at the same address attempts to restore your playlist, filters, sort order, and scroll position. The playback queue and timestamp are restored as well, paused by default. Tracks that were removed or whose identity changed are skipped. Turning off **Settings → Local History → Resume** clears the saved session for the current browser.
- **Recently Played** — A play is counted once the main player accumulates 10 seconds of playback in a single session; scrubbed time, hover previews, and comparison auditions are not counted. The sidebar lists tracks by last played time, grouping repeated plays of the same track with a play count. Only the play count and last played timestamp are stored per track.
- **Rediscover** — When play history and candidate tracks are available, the Discover page highlights a track below **Quick Browse**—for example, a favorited track unplayed for over 30 days, a track similar to your frequent listens with no play record yet, or a sonic neighbor with a different language or era feel. Era feel is derived from tags and may differ from the actual release year.
- **Disabling or Clearing** — Both features are enabled by default. Turning off **Record plays & Rediscover** under **Settings → Local History** stops counting and hides Rediscover while keeping existing records viewable. Click **Clear Play History** and confirm to delete only playback statistics; favorites, notes, and Smart Playlists are preserved.

### Map for Large Libraries

When a library with sonic analysis reaches 8,000 tracks and has no cached Cluster layout yet, Map starts with the **Global** projection. Between 8,000 and 12,000 tracks, you can manually switch to **Cluster** under **Map → View Settings**. The first calculation may take several minutes; once finished, it is cached and reused directly for the same library. Above 12,000 tracks, Map stays on the Global projection. Libraries with only local file metadata use a local-metadata layout.

### Organize local playlists manually

Click `+` next to **Playlists** in the sidebar to create a playlist, or choose **Add to playlist** from a track menu to add it directly to an existing or new local playlist. Inside a local playlist, choose **Remove from playlist** from the track menu. Removing tracks or deleting a playlist never deletes your audio files. You can sync imported public playlists with their source. Add tracks to a local playlist to organize them separately.

### Importing Public Playlists

Under **Library Manager → Import External Playlist**, choose a platform or keep **Auto-detect**, then paste a public playlist URL or ID from NetEase Cloud Music, QQ Music, Kugou Music, Spotify (up to the first 100 tracks via login-free preview), or Apple Music. Encore fetches playlist metadata online and matches tracks by title, artist, duration, and other fields (for NetEase Cloud Music, if a matching local decryptor plugin is installed, proprietary header ID exact matching is prioritized). Chinese platforms try a direct connection first and fall back to the proxy on failure; overseas platforms try the configured proxy first and fall back to direct connection on failure. Encore does not download missing music—you can review unmatched items, add local files later, re-scan, and sync the playlist. Private playlists, regional restrictions, or platform anti-bot checks may cause imports to fail.

## Setting Up Optional Online Analysis

1. Open **Settings**. On Windows, you can use **Encrypted Save** under **API Key**, which binds the key to your local Windows user account. On other platforms, set the `GEMINI_API_KEY` environment variable in the terminal where you launch Encore. Never put API keys in source code, batch scripts, playlists, or screenshots.
2. Configure a proxy address if needed under **Library Manager → Network Proxy** or **Settings → Proxy & Task Parameters**. On first launch without saved preferences, Encore auto-detects `127.0.0.1:7890`; saving an empty string selects a direct connection. Tagging and embedding each have independent concurrency, RPM (requests per minute), TPM (tokens per minute), and RPD (requests per day) limits. Setting the local daily limit to `0` only disables local daily blocking—upstream API quotas still apply.
3. In **Library Manager**, check the current folder and which audio will be sent. Start by setting **Online analysis limit** to `3` tracks. Entering `0` allows unlimited tracks. Choose **Identify genre, mood & instruments** or **Analyze audio similarity**. The web app runs one database-writing task at a time and saves the results for each track.
4. Click **Stop** whenever you want to pause, and wait for the in-progress track to finish. Next time you run the same task, completed tracks are skipped automatically. For ordinary failures, check **Retry failed items**. Only enable **Update outdated tags only** when the taxonomy has been upgraded, as this re-sends eligible older tracks.

Tasks continue running even if you close the browser tab. When you shut down the local server, web-launched tasks stop picking up new tracks, though online requests already in flight may still complete and incur usage. Before backing up files or unplugging a drive, click **Stop** in Library Manager and wait for the task to finish before exiting the server.

### Choosing Between Tags and Embeddings

**Sound Tags** are best if you want to know *why* two tracks feel alike. `gemini-decision-2` evaluates mood, scene, genre, arrangement, vocals, and other attributes against a standardized questionnaire. It uses the `gemini-api` CLI when installed, and calls the [Gemini Decisions API](https://aistudio.google.com/docs/decisions-api) directly when the CLI is not found. Tagging uploads a compressed full-length track. If re-tagging returns missing items, invalid scores, or malformed choices, the previous valid result is kept.

**Audio Embeddings** are best if you want to hear *what else sounds like this*. `gemini-embedding-2` converts audio into comparable vectors. By default it samples the center segment, typically taking one request per track; tracks of 180 seconds or less are sent in full. Choosing **Segmented Mean Pooling** splits longer tracks with known duration into segments covering the whole song, using multiple requests. Note that a track-count limit is not the same as a request-count limit, and changing the slicing mode does not automatically re-process existing results.

**Running both** gives you both sonic similarity and explainable detail. Once analyzed, local Roam, Sound Bridge, and filtering never need to re-upload your tracks. Text and image search sends only the current query input to Gemini to generate a query vector. When embeddings, an API key, or network connectivity are unavailable, text queries fall back to local keyword search, while image-only queries show a clear notice. If image calibration data is unavailable, standard vector similarity is used.

## Backup, Upgrade, and Restore

| Data | Location | Recommendation |
| --- | --- | --- |
| Track index, tags, BPM, chorus positions, embeddings | `database/music_tags.db` | Back up together with your personal database |
| Favorites, notes, feedback, Roam history, local and imported playlists, Smart Playlists, play stats & tracking toggle | `database/viewer_user.db` | Restore together with the main database to keep track IDs aligned |
| Optional home-page Sound Features drafts | `database/sound_features.json` | Back up if customized; otherwise generated from your actual library |
| Covers, pitch contours, Map caches | `backend/viewer/.cache/` | Can be rebuilt; pitch contours require another non-quick scan |
| Directories, rate limits, and proxy | `%LOCALAPPDATA%\Encore\preferences.json` or `~/Encore/preferences.json` | Relocatable via `ENCORE_CONFIG_DIR`; verify paths after moving machines |
| Windows encrypted API key | `key.dpapi` in the same settings directory | Reconfigure on a new computer or Windows account |
| Selection | Stored in the current browser per address, install directory, and library | Export Selection as a playlist before changing browser, port, install directory, or library path |
| Resume | Stored in the current browser per address, install directory, and library | Stores filters, scroll position, queued track titles/artists, and playback progress; lost if site data is cleared |
| Playback & UI preferences | Current browser local storage | Shared across libraries served from the same address |

1. Wait for all tasks to stop, then press `Ctrl+C` in the server window. Confirm no other Encore process is writing to the database.
2. Copy the entire `database` folder to your backup location, including any `-wal` and `-shm` files if present. Back up your original music files separately—the database does not store full copies of your audio files.
3. Extract the new version into a separate empty directory. Before the first launch, place your backed-up `database` folder next to the new version's `start.py`. You may also copy the cache folder if you want to reuse locally generated visuals.
4. Launch the new version and verify your favorites, track count, and playback of a few tracks. Only remove the old directory once everything checks out. To roll back, exit the new version and use the old version with your pre-upgrade database backup.

The portable build bundles its own runtime environment, while settings and browser data are still stored as listed in the table above. When sharing the app, only distribute the original clean archive.

## Troubleshooting

| Symptom | What to Do First |
| --- | --- |
| Startup window closes immediately | Verify the archive was fully extracted and the directory is writable. Run `python start.py --check` in a terminal for the source build, or `start_viewer.bat --check` for the portable build. Internet access is needed to install missing packages on first setup. |
| Browser cannot connect | Check that the startup window is still running and open the exact URL printed there. The same installation and library reuse an existing server; different libraries can use different ports. |
| Notice that the address switched library or music directory changed | Refresh the page, verify the track titles in the current library along with the music directory and task limits in Library Manager, then start tasks again. |
| Library is still empty | Confirm a music directory is selected, and check the **Run Log** along with duplicate and short-track counts. Skipped formats do not prevent other songs from being imported. |
| Newly added songs do not appear | Click **Scan New Files** first. If you already scanned via CLI, click **Refresh library** in Library Manager to load the latest database state, then click **Open Library**. |
| Missing pitch contours or chorus markers | Uncheck quick scan and verify FFmpeg is available in Settings. Some tracks cannot have a chorus detected reliably and will play from the beginning. |
| A track fails to play | Check that the file still exists at its original path. When browser decoding fails, Encore attempts local FFmpeg transcoding, which may take a moment for long tracks. Missing covers fall back to a placeholder sleeve. |
| HTTP 429, authentication failure, or prolonged network outage | Check the task log and verify API key permissions, proxy settings, and both sets of rate limits. Transient errors back off automatically; hitting the daily quota or persistent failures stops the batch so you can resume once recovered. |
| Tag count and embedding count differ | The two tasks run independently. Check the selected directory and failed items first. Embeddings from different models or dimensions cannot be mixed—the viewer automatically selects the compatible group with the largest coverage. |
| Personal data unavailable | The app pauses changes to favorites, playlists, and notes. Exit the server, back up the database first, then check disk space and write permissions. Restore a complete backup if needed and restart. |
| Library refresh failed | Keep using the currently working page. Check the main database, disk status, and folder permissions, then try reloading again. Never delete the database or lock files to force a retry. |
| Notice that another task is writing to the database | Check Library Manager and any other terminal windows for running tasks. Wait for them to finish or stop them normally. |
