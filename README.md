# GitHub Downloader

A lightweight Chrome/Chromium Manifest V3 extension that adds a **download button next to every file and folder** on GitHub repository pages. Download a single file, or download an entire folder recursively while preserving the directory structure.

## Features

- **Per-file download button** — a download icon appears next to every file and folder in the repository file list (works with GitHub's current file browser UI, including the responsive small/large-screen layout).
- **Download any folder recursively** — click the download button next to a folder to fetch all files inside it (including nested subfolders), preserving the original structure.
- **"Download this folder" bar** — on repository/folder pages, a button above the file list downloads the currently viewed folder (or the whole repo at the repo root).
- **Single-file download on file pages** — on a file's blob view, a **Download** button is placed next to GitHub's **Raw** button.
- **Three folder-download modes** (configurable in the popup):
  - **Save into Downloads/&lt;repo&gt;/… (recommended)** — saves files directly into your browser Downloads directory, recreating subfolders (no folder picker).
  - **Pick a destination folder** — uses the File System Access API to write files into a folder you choose.
  - **Single .zip file** — bundles the folder into one `.zip` download.
- **Private repos & rate limits** — optional GitHub personal access token support.
- **SPA-aware** — re-applies buttons on GitHub soft navigations (Turbo/PJAX/soft-nav), so buttons don't disappear when you browse around.

## Installation (unpacked)

1. Download/clone this folder.
2. Open `chrome://extensions` (or `edge://extensions`).
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `github-downloader` folder.
5. Open any GitHub repository page — download buttons will appear next to each file/folder.

To update after changing the code: go to `chrome://extensions` and click **Reload** on the extension, then refresh the GitHub tab.

## Usage

### Download a single file
- In a repo folder view: click the download icon next to the file name.
- On a file's page (`/owner/repo/blob/...`): click the **Download** button next to the **Raw** button.

### Download a folder
- In a repo folder view: click the download icon next to the folder name.
- To download the folder you're currently viewing (or the whole repo at the root): click **Download this folder** above the file list.

Folder downloads fetch the file list from the GitHub API and download files in parallel (up to 6 at a time). Progress is shown on the button (e.g. `12/48`).

## Settings

Click the extension icon to open the popup:

| Setting | Description |
|---|---|
| **Folder download mode** | How folder downloads are saved. *Save into Downloads* is recommended. *Pick a destination folder* uses a folder picker (note: Chrome blocks picking protected locations like Desktop/Documents/Downloads themselves — pick or create a subfolder). *Single .zip file* downloads one archive. |
| **GitHub token (optional)** | A personal access token (`ghp_…` / `github_pat_…`). Needed for private repositories and to raise the GitHub API rate limit (unauthenticated requests are limited to 60/hour). |

Settings are saved with `chrome.storage.sync`.

## Permissions

| Permission | Why it's needed |
|---|---|
| `downloads` | Save files via the Chrome Downloads API (used by the default "Save into Downloads" mode). |
| `storage` | Store your mode/token settings. |
| `host_permissions`: `https://api.github.com/*` | List folder contents and fetch file metadata/content (for private repos / token mode). |
| `host_permissions`: `https://raw.githubusercontent.com/*` | Fetch public file contents. |

The extension runs as a content script on `https://github.com/*`. It does not collect or send your data anywhere except to GitHub to fetch the files you asked to download.

## Project structure

```text
.
├── manifest.json   # MV3 manifest
├── content.js      # Injects download buttons into GitHub pages; handles fetching/zipping
├── content.css     # Button styling (matches GitHub's theme variables)
├── background.js   # Service worker: performs chrome.downloads saves
├── popup.html      # Settings popup UI
└── popup.js        # Settings popup logic
```

## How it works

- **Page integration:** `content.js` scans GitHub's file list rows (`tr.react-directory-row`, and fallbacks for older layouts), parses the file/folder link, and appends a download button next to the filename. A `MutationObserver` + navigation-event listeners keep buttons in place as GitHub updates the DOM.
- **Single files:** fetched as a blob (via `raw.githubusercontent.com` for public files, or the GitHub Contents API when a token is set) and saved.
- **Folders:** the extension resolves the branch/ref to a commit SHA, lists files via the Git Trees API (`recursive=1`), then downloads each file. For very large (truncated) trees it falls back to walking the Contents API.
- **Saving:** in "Downloads" mode, each file is sent to the background service worker which calls `chrome.downloads.download` with a path like `repo/folder/file.ext` so the browser creates real subfolders. "Folder" mode writes via the File System Access API. "Zip" mode builds a store (uncompressed) ZIP in memory.

## Notes & limitations

- **Rate limits:** unauthenticated GitHub API requests are limited to 60/hour per IP. Add a token in the popup for heavier use or private repos.
- **Private repos:** require a token with access to the repository.
- **Large folders:** very large repositories/folders may take a while; progress is shown on the button. Failed files are reported at the end.
- **Branch names with slashes:** resolved by probing commit refs against the GitHub API (the commit SHA is then used for an unambiguous snapshot).
- **Browser support:** built for Chrome/Chromium (MV3). The "Pick a destination folder" mode depends on the File System Access API (`showDirectoryPicker`); other modes work without it.

## License

No license file is included in this repository. Add a license if you plan to distribute it.
