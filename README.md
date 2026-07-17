# Motion Frequency Analyzer

Windows desktop app built with Electron, JavaScript, Python, OpenCV, and SQLite.

## Features

- Add individual video files or scan a folder recursively.
- Keep imported videos and processed results only for the current app session.
- Select videos into a separate processing queue, drag to reorder them, and process the queue for one calendar date.
- Clear selected processed videos during the current session.
- Track analysis progress with per-video progress bars.
- Analyze sampled frame differences with OpenCV.
- Store video metadata and motion samples in temporary SQLite session data.
- Display motion event totals, assigned video dates, a motion chart, and motion-event rows.
- Generate a motion heat map over a still frame for each analyzed video.
- Explore processed motion by date across one or more videos.
- Tune analysis sensitivity and sample interval before running analysis.

## Run

```powershell
npm install
npm start
```

The Electron process starts the Python backend automatically on `127.0.0.1:8765`.

For short clips, use **High** sensitivity and a `0.5s` or `0.25s` sample interval. The chart groups samples into simple segments for a selected video, and by video when exploring a date.

When videos are analyzing, progress is stored in SQLite and refreshed in the UI. The sidebar video list has its own scroll area, so large folders remain manageable without pushing the main results view down the page.

Heat maps are generated during analysis and returned only in the selected video's results payload, keeping the main video list lightweight.

The app starts with a clean slate every time. Startup clears all saved video rows, motion samples, heat map artifacts, and generated files from earlier sessions. Shutdown also asks the backend to clear session data, stops the backend, and removes the app's `data` folder.

Date Explorer uses the assigned video date, so videos must have a video date before they can appear in date results. Imported videos can be given a date immediately, and the processing queue can assign one date to all selected videos before analysis. The queue rejects a date that already has processed or currently analyzing video data unless you clear that existing data first.

OpenCV is already installed on this machine. On a fresh machine, install Python dependencies with:

```powershell
pip install -r requirements.txt
```

## Backend API

- `GET /videos`
- `POST /videos` with `{ "location": "C:\\path\\to\\video-or-folder", "recursive": true, "video_date": "2026-01-01" }`
- `POST /process-queue` with `{ "video_ids": [1, 2], "video_date": "2026-01-01" }`
- `POST /videos/{id}/analyze`
- `GET /videos/{id}/results`
- `GET /range-results?date=2026-01-01`
- `DELETE /videos/{id}`
- `DELETE /session-data`
