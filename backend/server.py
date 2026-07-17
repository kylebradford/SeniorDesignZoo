import json
import mimetypes
import os
import re
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from db import clear_session_data, get_connection, initialize_database, normalize_path, row_to_dict
from motion import analyze_video, build_range_heatmap, iter_motion_overlay_frames, motion_overlay_frame, read_video_metadata


VIDEO_EXTENSIONS = {".mp4", ".mov", ".avi", ".mkv", ".wmv", ".m4v", ".webm"}
analyze_lock = threading.Lock()
active_jobs = set()


def json_response(handler, status, payload):
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
    handler.send_header("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
    handler.end_headers()
    handler.wfile.write(body)


def safe_json_response(handler, status, payload):
    try:
        json_response(handler, status, payload)
    except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
        return


def processed_video(video_id):
    with get_connection() as connection:
        video = connection.execute(
            """
            SELECT path, status, analysis_threshold, analysis_min_area
            FROM videos
            WHERE id = ?
            """,
            (video_id,),
        ).fetchone()

    if not video:
        raise ValueError("Video not found.")
    if video["status"] != "complete":
        raise ValueError("Video has not been processed yet.")
    return video


def video_file_response(handler, path):
    video_path = Path(path)
    if not video_path.is_file():
        raise ValueError("Video file is no longer available.")

    file_size = video_path.stat().st_size
    start = 0
    end = max(0, file_size - 1)
    status = 200
    range_header = handler.headers.get("Range")
    if range_header:
        match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
        if not match:
            raise ValueError("Invalid video range request.")
        start = int(match.group(1) or 0)
        end = int(match.group(2) or end)
        if start > end or start >= file_size:
            handler.send_response(416)
            handler.send_header("Content-Range", f"bytes */{file_size}")
            handler.end_headers()
            return
        end = min(end, file_size - 1)
        status = 206

    content_length = end - start + 1
    content_type = mimetypes.guess_type(str(video_path))[0] or "video/mp4"
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(content_length))
    handler.send_header("Accept-Ranges", "bytes")
    handler.send_header("Access-Control-Allow-Origin", "*")
    if status == 206:
        handler.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
    handler.end_headers()

    with video_path.open("rb") as video_file:
        video_file.seek(start)
        remaining = content_length
        while remaining:
            chunk = video_file.read(min(64 * 1024, remaining))
            if not chunk:
                break
            handler.wfile.write(chunk)
            remaining -= len(chunk)


def motion_overlay_frame_response(handler, video_id, timestamp_seconds):
    video = processed_video(video_id)
    frame = motion_overlay_frame(
        video["path"],
        timestamp_seconds,
        threshold=float(video["analysis_threshold"] or 0.003),
        min_area=int(video["analysis_min_area"] or 80),
    )
    handler.send_response(200)
    handler.send_header("Content-Type", "image/jpeg")
    handler.send_header("Content-Length", str(len(frame)))
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.end_headers()
    handler.wfile.write(frame)


def motion_stream_response(handler, video_id):
    video = processed_video(video_id)

    boundary = "motionframe"
    handler.send_response(200)
    handler.send_header("Content-Type", f"multipart/x-mixed-replace; boundary={boundary}")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.end_headers()

    for frame in iter_motion_overlay_frames(
        video["path"],
        threshold=float(video["analysis_threshold"] or 0.003),
        min_area=int(video["analysis_min_area"] or 80),
    ):
        try:
            handler.wfile.write(f"--{boundary}\r\n".encode("ascii"))
            handler.wfile.write(b"Content-Type: image/jpeg\r\n")
            handler.wfile.write(f"Content-Length: {len(frame)}\r\n\r\n".encode("ascii"))
            handler.wfile.write(frame)
            handler.wfile.write(b"\r\n")
            handler.wfile.flush()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            return


def read_json(handler):
    length = int(handler.headers.get("Content-Length", "0"))
    if length == 0:
        return {}
    return json.loads(handler.rfile.read(length).decode("utf-8"))


def list_video_paths(location, recursive=True):
    normalized = Path(normalize_path(location))
    if normalized.is_file():
        if normalized.suffix.lower() not in VIDEO_EXTENSIONS:
            raise ValueError("Selected file is not a supported video type.")
        return [str(normalized)]

    if normalized.is_dir():
        iterator = normalized.rglob("*") if recursive else normalized.glob("*")
        return sorted([
            str(path)
            for path in iterator
            if path.is_file() and path.suffix.lower() in VIDEO_EXTENSIONS
        ])

    raise ValueError("Location does not exist.")


def get_videos():
    with get_connection() as connection:
        rows = connection.execute("SELECT * FROM videos ORDER BY created_at DESC, id DESC").fetchall()
        return [row_to_dict(row) for row in rows]


def parse_date(value, field_name="date"):
    if not value:
        raise ValueError(f"{field_name} is required.")
    try:
        return datetime.strptime(value, "%Y-%m-%d").date().isoformat()
    except ValueError as exc:
        raise ValueError(f"{field_name} must be a valid date.") from exc


def to_iso(value):
    return value.replace(microsecond=0).isoformat()


def refresh_missing_queue_metadata(connection, ordered_ids, by_id):
    refreshed = {}
    unknown = []

    for video_id in ordered_ids:
        row = by_id[video_id]
        duration_seconds = float(row.get("duration_seconds") or 0)
        if duration_seconds > 0:
            refreshed[video_id] = row
            continue

        try:
            metadata = read_video_metadata(row["path"])
        except Exception:
            unknown.append(row["name"])
            refreshed[video_id] = row
            continue

        if float(metadata.get("duration_seconds") or 0) <= 0:
            unknown.append(row["name"])
            refreshed[video_id] = row
            continue

        connection.execute(
            """
            UPDATE videos
            SET duration_seconds = ?,
                fps = ?,
                total_frames = ?
            WHERE id = ?
            """,
            (
                metadata["duration_seconds"],
                metadata["fps"],
                metadata["total_frames"],
                video_id,
            ),
        )
        refreshed[video_id] = {
            **row,
            "duration_seconds": metadata["duration_seconds"],
            "fps": metadata["fps"],
            "total_frames": metadata["total_frames"],
        }

    if unknown:
        raise ValueError(
            "Could not determine the length for these selected videos: "
            f"{', '.join(unknown[:5])}. Remove them from the queue or re-import videos with readable metadata."
        )

    return refreshed


def add_location(location, recursive=True, video_date=None):
    paths = list_video_paths(location, recursive=recursive)
    added = []
    skipped = []
    existing_files = []
    parsed_video_date = parse_date(video_date, "video_date") if video_date else None

    with get_connection() as connection:
        for path in paths:
            name = os.path.basename(path)
            try:
                existing = connection.execute(
                    "SELECT id, status FROM videos WHERE path = ?",
                    (path,),
                ).fetchone()
                if existing:
                    existing_files.append(
                        {"id": existing["id"], "path": path, "name": name, "status": existing["status"]}
                    )
                    continue

                metadata = read_video_metadata(path)
                duration_seconds = metadata["duration_seconds"]
                cursor = connection.execute(
                    """
                    INSERT INTO videos
                      (path, name, video_date, duration_seconds, fps, total_frames)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        path,
                        name,
                        parsed_video_date,
                        duration_seconds,
                        metadata["fps"],
                        metadata["total_frames"],
                    ),
                )
                added.append(
                    {
                        "id": cursor.lastrowid,
                        "path": path,
                        "name": name,
                        "video_date": parsed_video_date,
                        "duration_seconds": duration_seconds,
                    }
                )
            except Exception:
                skipped.append(path)

    return {"added": added, "skipped": skipped, "existing": existing_files}


def video_by_id(video_id):
    with get_connection() as connection:
        row = connection.execute("SELECT * FROM videos WHERE id = ?", (video_id,)).fetchone()
        return row_to_dict(row)


def delete_video(video_id):
    with get_connection() as connection:
        connection.execute("DELETE FROM videos WHERE id = ?", (video_id,))


def clear_video_data(video_ids):
    ordered_ids = []
    for value in video_ids or []:
        video_id = int(value)
        if video_id not in ordered_ids:
            ordered_ids.append(video_id)

    if not ordered_ids:
        raise ValueError("video_ids is required.")

    with get_connection() as connection:
        cleared = []
        skipped = []
        for video_id in ordered_ids:
            row = connection.execute(
                "SELECT id, status FROM videos WHERE id = ?",
                (video_id,),
            ).fetchone()
            if not row:
                skipped.append(video_id)
                continue
            if row["status"] == "analyzing":
                skipped.append(video_id)
                continue

            connection.execute("DELETE FROM motion_samples WHERE video_id = ?", (video_id,))
            connection.execute("DELETE FROM video_artifacts WHERE video_id = ?", (video_id,))
            connection.execute(
                """
                UPDATE videos
                SET status = 'pending',
                    analyzed_at = NULL,
                    error = NULL,
                    video_date = NULL,
                    start_time = NULL,
                    end_time = NULL,
                    analysis_sample_interval = 0.5,
                    analysis_threshold = 0.003,
                    analysis_min_area = 80,
                    processed_frames = 0,
                    progress_percent = 0,
                    progress_message = '',
                    motion_events = 0,
                    motion_seconds = 0,
                    avg_motion_score = 0
                WHERE id = ?
                """,
                (video_id,),
            )
            cleared.append(video_id)

    return {"cleared": cleared, "skipped": skipped}


def save_analysis(video_id, summary, settings=None):
    settings = settings or {}
    with get_connection() as connection:
        video = connection.execute("SELECT video_date FROM videos WHERE id = ?", (video_id,)).fetchone()
        video_date = video["video_date"] if video else None
        motion_seconds = round(sum(sample["has_motion"] for sample in summary.samples) * summary.sample_interval, 3)

        connection.execute("DELETE FROM motion_samples WHERE video_id = ?", (video_id,))
        connection.execute("DELETE FROM video_artifacts WHERE video_id = ?", (video_id,))
        connection.executemany(
            """
            INSERT INTO motion_samples
              (video_id, timestamp_sec, absolute_time, score, motion_area, has_motion)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            [
                (
                    video_id,
                    sample["timestamp_sec"],
                    video_date,
                    sample["score"],
                    sample["motion_area"],
                    sample["has_motion"],
                )
                for sample in summary.samples
            ],
        )
        connection.execute(
            """
            UPDATE videos
            SET status = 'complete',
                analyzed_at = CURRENT_TIMESTAMP,
                error = NULL,
                duration_seconds = ?,
                fps = ?,
                total_frames = ?,
                analysis_sample_interval = ?,
                analysis_threshold = ?,
                analysis_min_area = ?,
                processed_frames = ?,
                progress_percent = 100,
                progress_message = 'Complete',
                motion_events = ?,
                motion_seconds = ?,
                avg_motion_score = ?
            WHERE id = ?
            """,
            (
                summary.duration_seconds,
                summary.fps,
                summary.total_frames,
                summary.sample_interval,
                float(settings.get("threshold", 0.003)),
                int(settings.get("min_area", 80)),
                summary.total_frames,
                summary.motion_events,
                motion_seconds,
                summary.avg_motion_score,
                video_id,
            ),
        )
        connection.execute(
            """
            INSERT INTO video_artifacts
              (video_id, still_frame_image, heatmap_image, width, height)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                video_id,
                summary.still_frame_image,
                summary.heatmap_image,
                summary.heatmap_width,
                summary.heatmap_height,
            ),
        )


def mark_video(video_id, status, error=None):
    progress_percent = 0 if status == "analyzing" else None
    progress_message = "Starting analysis" if status == "analyzing" else ""
    if status == "error":
        progress_message = "Analysis failed"

    with get_connection() as connection:
        if progress_percent is None:
            connection.execute(
                """
                UPDATE videos
                SET status = ?, error = ?, progress_message = ?
                WHERE id = ?
                """,
                (status, error, progress_message, video_id),
            )
        else:
            connection.execute(
                """
                UPDATE videos
                SET status = ?,
                    error = ?,
                    processed_frames = 0,
                    progress_percent = ?,
                    progress_message = ?
                WHERE id = ?
                """,
                (status, error, progress_percent, progress_message, video_id),
            )


def update_video_progress(video_id, processed_frames, total_frames, progress_percent):
    message = f"Processing frame {processed_frames:,}"
    if total_frames:
        message = f"Processing frame {processed_frames:,} of {total_frames:,}"

    with get_connection() as connection:
        connection.execute(
            """
            UPDATE videos
            SET processed_frames = ?,
                total_frames = CASE WHEN ? > 0 THEN ? ELSE total_frames END,
                progress_percent = ?,
                progress_message = ?
            WHERE id = ?
            """,
            (
                processed_frames,
                total_frames,
                total_frames,
                round(float(progress_percent), 1),
                message,
                video_id,
            ),
        )


def run_analysis(video_id, settings=None):
    with analyze_lock:
        active_jobs.add(video_id)

    try:
        settings = settings or {}
        video = video_by_id(video_id)
        if not video:
            return
        mark_video(video_id, "analyzing")
        summary = analyze_video(
            video["path"],
            sample_interval=settings.get("sample_interval", 0.5),
            threshold=settings.get("threshold", 0.003),
            min_area=settings.get("min_area", 80),
            progress_callback=lambda processed_frames, total_frames, progress_percent: update_video_progress(
                video_id,
                processed_frames,
                total_frames,
                progress_percent,
            ),
        )
        save_analysis(video_id, summary, settings)
    except Exception as exc:
        mark_video(video_id, "error", str(exc))
    finally:
        with analyze_lock:
            active_jobs.discard(video_id)


def start_analysis(video_id, settings=None):
    with analyze_lock:
        if video_id in active_jobs:
            return {"started": False, "message": "Analysis already running."}

    if not video_by_id(video_id):
        raise ValueError("Video not found.")

    settings = validate_analysis_settings(settings or {})
    thread = threading.Thread(target=run_analysis, args=(video_id, settings), daemon=True)
    thread.start()
    return {"started": True, "settings": settings}


def assign_queue_dates(video_ids, video_date):
    if not video_ids:
        raise ValueError("video_ids is required.")

    parsed_video_date = parse_date(video_date, "video_date")

    ordered_ids = []
    for value in video_ids:
        video_id = int(value)
        if video_id not in ordered_ids:
            ordered_ids.append(video_id)

    placeholders = ",".join("?" for _ in ordered_ids)
    with get_connection() as connection:
        rows = connection.execute(
            f"SELECT id, path, name, duration_seconds, fps, total_frames FROM videos WHERE id IN ({placeholders})",
            ordered_ids,
        ).fetchall()
        by_id = {row["id"]: row_to_dict(row) for row in rows}

        missing = [video_id for video_id in ordered_ids if video_id not in by_id]
        if missing:
            raise ValueError(f"Video not found: {missing[0]}")

        by_id = refresh_missing_queue_metadata(connection, ordered_ids, by_id)
        connection.commit()

        assignments = []

        for video_id in ordered_ids:
            connection.execute(
                """
                UPDATE videos
                SET video_date = ?,
                    start_time = NULL,
                    end_time = NULL,
                    status = 'pending',
                    error = NULL,
                    processed_frames = 0,
                    progress_percent = 0,
                    progress_message = ''
                WHERE id = ?
                """,
                (parsed_video_date, video_id),
            )
            assignments.append(
                {
                    "id": video_id,
                    "video_date": parsed_video_date,
                }
            )

    return assignments


def process_queue(payload):
    settings = validate_analysis_settings(payload or {})
    assignments = assign_queue_dates(
        payload.get("video_ids") or [],
        payload.get("video_date"),
    )

    started = []
    for assignment in assignments:
        result = start_analysis(assignment["id"], settings)
        if result.get("started"):
            started.append(assignment["id"])

    return {"assignments": assignments, "started": started}


def validate_analysis_settings(settings):
    sample_interval = float(settings.get("sample_interval", 0.5))
    threshold = float(settings.get("threshold", 0.003))
    min_area = int(settings.get("min_area", 80))

    if sample_interval < 0.1 or sample_interval > 5:
        raise ValueError("sample_interval must be between 0.1 and 5 seconds.")
    if threshold < 0.0001 or threshold > 0.2:
        raise ValueError("threshold must be between 0.0001 and 0.2.")
    if min_area < 1 or min_area > 100000:
        raise ValueError("min_area must be between 1 and 100000.")

    return {
        "sample_interval": sample_interval,
        "threshold": threshold,
        "min_area": min_area,
    }


def result_for_video(video_id):
    with get_connection() as connection:
        video = connection.execute("SELECT * FROM videos WHERE id = ?", (video_id,)).fetchone()
        if not video:
            raise ValueError("Video not found.")

        samples = connection.execute(
            """
            SELECT timestamp_sec, absolute_time, score, motion_area, has_motion
            FROM motion_samples
            WHERE video_id = ?
            ORDER BY timestamp_sec
            """,
            (video_id,),
        ).fetchall()

        frequency = connection.execute(
            """
            SELECT CAST(timestamp_sec / 60 AS INTEGER) AS minute,
                   COUNT(*) AS samples,
                   SUM(has_motion) AS motion_events,
                   AVG(score) AS avg_score
            FROM motion_samples
            WHERE video_id = ?
            GROUP BY CAST(timestamp_sec / 60 AS INTEGER)
            ORDER BY minute
            """,
            (video_id,),
        ).fetchall()

        artifact = connection.execute(
            """
            SELECT still_frame_image, heatmap_image, width, height, created_at
            FROM video_artifacts
            WHERE video_id = ?
            """,
            (video_id,),
        ).fetchone()

    video_dict = row_to_dict(video)
    artifact_dict = row_to_dict(artifact) or {}

    return {
        "video": video_dict,
        "samples": [row_to_dict(row) for row in samples],
        "frequency": [row_to_dict(row) for row in frequency],
        "artifact": artifact_dict,
    }


def range_results(video_date):
    parsed_video_date = parse_date(video_date, "date")

    with get_connection() as connection:
        samples = connection.execute(
            """
            SELECT ms.video_id,
                   v.name AS video_name,
                   v.path AS video_path,
                   v.video_date,
                   v.analysis_sample_interval,
                   ms.timestamp_sec,
                   ms.absolute_time,
                   ms.score,
                   ms.motion_area,
                   ms.has_motion
            FROM motion_samples ms
            JOIN videos v ON v.id = ms.video_id
            WHERE v.video_date = ?
            ORDER BY v.name, ms.timestamp_sec
            """,
            (parsed_video_date,),
        ).fetchall()

        videos = connection.execute(
            """
            SELECT id, path, name, video_date, duration_seconds, analysis_sample_interval
            FROM videos
            WHERE video_date = ?
              AND status = 'complete'
            ORDER BY name
            """,
            (parsed_video_date,),
        ).fetchall()

    sample_dicts = [row_to_dict(row) for row in samples]
    motion_events = sum(1 for sample in sample_dicts if sample["has_motion"])
    motion_seconds = round(
        sum(float(sample.get("analysis_sample_interval") or 0.5) for sample in sample_dicts if sample["has_motion"]),
        3,
    )

    segments = []
    for video in videos:
        row = row_to_dict(video)
        segments.append(
            {
                "path": row["path"],
                "start_offset": 0,
                "end_offset": max(float(row.get("duration_seconds") or 0), 0),
            }
        )

    artifact = build_range_heatmap(segments) if segments else None

    return {
        "range": {
            "date": parsed_video_date,
            "video_count": len(segments),
            "motion_events": motion_events,
            "motion_seconds": motion_seconds,
        },
        "samples": sample_dicts,
        "artifact": artifact,
    }


class MotionRequestHandler(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        json_response(self, 200, {"ok": True})

    def do_GET(self):
        try:
            parsed_url = urlparse(self.path)
            path = parsed_url.path
            if path == "/health":
                json_response(self, 200, {"ok": True})
            elif path == "/videos":
                json_response(self, 200, {"videos": get_videos()})
            elif path == "/range-results":
                query = parse_qs(parsed_url.query)
                json_response(
                    self,
                    200,
                    range_results(query.get("date", [None])[0]),
                )
            elif re.fullmatch(r"/videos/\d+/results", path):
                video_id = int(path.split("/")[2])
                json_response(self, 200, result_for_video(video_id))
            elif re.fullmatch(r"/videos/\d+/file", path):
                video_id = int(path.split("/")[2])
                video_file_response(self, processed_video(video_id)["path"])
            elif re.fullmatch(r"/videos/\d+/overlay-frame", path):
                video_id = int(path.split("/")[2])
                query = parse_qs(parsed_url.query)
                timestamp_seconds = float(query.get("time", ["0"])[0])
                motion_overlay_frame_response(self, video_id, timestamp_seconds)
            elif re.fullmatch(r"/videos/\d+/motion-stream", path):
                video_id = int(path.split("/")[2])
                motion_stream_response(self, video_id)
            else:
                json_response(self, 404, {"error": "Not found"})
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            return
        except Exception as exc:
            safe_json_response(self, 400, {"error": str(exc)})

    def do_POST(self):
        try:
            path = urlparse(self.path).path
            payload = read_json(self)

            if path == "/videos":
                location = payload.get("location")
                if not location:
                    raise ValueError("location is required.")
                json_response(
                    self,
                    201,
                    add_location(location, payload.get("recursive", True), payload.get("video_date")),
                )
            elif path == "/videos/clear-data":
                json_response(self, 200, clear_video_data(payload.get("video_ids") or []))
            elif path == "/process-queue":
                json_response(self, 202, process_queue(payload))
            elif re.fullmatch(r"/videos/\d+/analyze", path):
                video_id = int(path.split("/")[2])
                json_response(self, 202, start_analysis(video_id, payload))
            else:
                json_response(self, 404, {"error": "Not found"})
        except Exception as exc:
            safe_json_response(self, 400, {"error": str(exc)})

    def do_DELETE(self):
        try:
            path = urlparse(self.path).path
            if re.fullmatch(r"/videos/\d+", path):
                delete_video(int(path.split("/")[2]))
                json_response(self, 200, {"deleted": True})
            elif path == "/session-data":
                clear_session_data()
                json_response(self, 200, {"cleared": True})
            else:
                json_response(self, 404, {"error": "Not found"})
        except Exception as exc:
            safe_json_response(self, 400, {"error": str(exc)})

    def log_message(self, format, *args):
        return


def main():
    initialize_database()
    port = int(os.environ.get("MOTION_APP_PORT", "8765"))
    server = ThreadingHTTPServer(("127.0.0.1", port), MotionRequestHandler)
    print(f"Motion backend listening on http://127.0.0.1:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
