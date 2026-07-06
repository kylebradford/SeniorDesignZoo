# Motion Frequency Analyzer

Windows desktop app built with Electron, JavaScript, Python, OpenCV, and SQLite.

## Features

- Add individual video files or scan a folder recursively.
- Keep imported videos in a permanent library list.
- Select videos into a separate processing queue, drag to reorder them, and process the queue with one start/end date range.
- Clear analysis data from selected processed videos while keeping the videos in the library.
- Track analysis progress with per-video progress bars.
- Analyze sampled frame differences with OpenCV.
- Store video metadata and motion samples in SQLite.
- Display motion event totals, motion seconds, a timeline chart, and motion-event rows.
- Generate a motion heat map over a still frame for each analyzed video.
- Explore processed motion by date/time range across one or more videos.
- Tune analysis sensitivity and sample interval before running analysis.

## Run

```powershell
npm install
npm start
```

The Electron process starts the Python backend automatically on `127.0.0.1:8765`.

For short clips, use **High** sensitivity and a `0.5s` or `0.25s` sample interval. The chart groups samples into small time buckets, so one-minute clips show multiple bars instead of one full-minute bucket.

When videos are analyzing, progress is stored in SQLite and refreshed in the UI. The sidebar video list has its own scroll area, so large folders remain manageable without pushing the main results view down the page.

Heat maps are generated during analysis and returned only in the selected video's results payload, keeping the main video list lightweight.

Date Explorer uses stored absolute timestamps, so videos must be processed from the queue before they can appear in range results. The queue order controls the video order, and the queue start/end inputs define the full time window covered by the first through last queued video. Processing and Date Explorer inputs support seconds. The queue will not process unless the selected time window matches the queued videos' combined duration, rounded to the nearest second. It also rejects ranges that overlap already processed or currently analyzing video data.

OpenCV is already installed on this machine. On a fresh machine, install Python dependencies with:

```powershell
pip install -r requirements.txt
```

## Backend API

- `GET /videos`
- `POST /videos` with `{ "location": "C:\\path\\to\\video-or-folder", "recursive": true }`
- `POST /process-queue` with `{ "video_ids": [1, 2], "start_time": "2026-01-01T08:00", "end_time": "2026-01-01T09:00" }`
- `POST /videos/{id}/analyze`
- `GET /videos/{id}/results`
- `GET /range-results?start=2026-01-01T08:00&end=2026-01-01T09:00`
- `DELETE /videos/{id}`
