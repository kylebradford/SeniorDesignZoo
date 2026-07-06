import json
import os
import re
import threading
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from db import get_connection, initialize_database, normalize_path, row_to_dict
from motion import analyze_video, build_range_heatmap, read_video_metadata


VIDEO_EXTENSIONS = {".mp4", ".mov", ".avi", ".mkv", ".wmv", ".m4v", ".webm"}
analyze_lock = threading.Lock()
active_jobs = set()


def json_response(handler, status, payload):
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type")
    handler.send_header("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
    handler.end_headers()
    handler.wfile.write(body)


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


def parse_datetime(value, field_name="datetime"):
    if not value:
        raise ValueError(f"{field_name} is required.")
    try:
        return datetime.fromisoformat(value)
    except ValueError as exc:
        raise ValueError(f"{field_name} must be a valid ISO datetime.") from exc


def to_iso(value):
    return value.replace(microsecond=0).isoformat()


def format_duration(seconds):
    seconds = int(round(abs(float(seconds or 0))))
    hours = seconds // 3600
    minutes = (seconds % 3600) // 60
    remaining_seconds = seconds % 60

    parts = []
    if hours:
        parts.append(f"{hours}h")
    if minutes or hours:
        parts.append(f"{minutes}m")
    parts.append(f"{remaining_seconds}s")
    return " ".join(parts)


def queue_duration_error(total_video_seconds, total_range_seconds):
    video_seconds = int(round(total_video_seconds))
    range_seconds = int(round(total_range_seconds))
    difference = abs(video_seconds - range_seconds)
    if difference == 0:
        return None

    return (
        "The length of the selected videos does not match the timestamps provided "
        f"by a difference of {format_duration(difference)}. "
        f"Selected videos: {format_duration(video_seconds)}. "
        f"Timestamps: {format_duration(range_seconds)}."
    )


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


def queue_overlap_error(connection, start_dt, end_dt, ignored_video_ids=None):
    ignored_ids = [int(video_id) for video_id in (ignored_video_ids or [])]
    ignored_filter = ""
    parameters = [to_iso(end_dt), to_iso(start_dt)]
    if ignored_ids:
        ignored_filter = f"AND id NOT IN ({','.join('?' for _ in ignored_ids)})"
        parameters.extend(ignored_ids)

    row = connection.execute(
        f"""
        SELECT id, name, start_time, end_time
        FROM videos
        WHERE start_time IS NOT NULL
          AND end_time IS NOT NULL
          AND start_time < ?
          AND end_time > ?
          {ignored_filter}
          AND (
              status = 'analyzing'
              OR EXISTS (
                  SELECT 1
                  FROM motion_samples
                  WHERE motion_samples.video_id = videos.id
                  LIMIT 1
              )
              OR EXISTS (
                  SELECT 1
                  FROM video_artifacts
                  WHERE video_artifacts.video_id = videos.id
                  LIMIT 1
              )
          )
        ORDER BY start_time
        LIMIT 1
        """,
        parameters,
    ).fetchone()

    if not row:
        return None

    return (
        "The selected time range overlaps video data that has already been processed. "
        f"Conflict: {row['name']} from {row['start_time']} to {row['end_time']}."
    )


def add_location(location, recursive=True):
    paths = list_video_paths(location, recursive=recursive)
    added = []
    skipped = []

    with get_connection() as connection:
        for path in paths:
            name = os.path.basename(path)
            try:
                metadata = read_video_metadata(path)
                duration_seconds = metadata["duration_seconds"]
                cursor = connection.execute(
                    """
                    INSERT INTO videos
                      (path, name, duration_seconds, fps, total_frames)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (
                        path,
                        name,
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
                        "duration_seconds": duration_seconds,
                    }
                )
            except Exception:
                skipped.append(path)

    return {"added": added, "skipped": skipped}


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
                    start_time = NULL,
                    end_time = NULL,
                    analysis_sample_interval = 0.5,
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


def save_analysis(video_id, summary):
    with get_connection() as connection:
        video = connection.execute("SELECT start_time, end_time, duration_seconds FROM videos WHERE id = ?", (video_id,)).fetchone()
        video_start = datetime.fromisoformat(video["start_time"]) if video and video["start_time"] else None
        video_end = datetime.fromisoformat(video["end_time"]) if video and video["end_time"] else None
        assigned_duration = (video_end - video_start).total_seconds() if video_start and video_end else 0
        time_scale = assigned_duration / summary.duration_seconds if assigned_duration > 0 and summary.duration_seconds > 0 else 1
        wall_sample_interval = assigned_duration / len(summary.samples) if assigned_duration > 0 and summary.samples else summary.sample_interval
        motion_seconds = round(sum(sample["has_motion"] for sample in summary.samples) * wall_sample_interval, 3)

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
                    to_iso(video_start + timedelta(seconds=sample["timestamp_sec"] * time_scale)) if video_start else None,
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
                wall_sample_interval,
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
        save_analysis(video_id, summary)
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


def assign_queue_times(video_ids, start_time, end_time):
    if not video_ids:
        raise ValueError("video_ids is required.")

    start_dt = parse_datetime(start_time, "start_time")
    end_dt = parse_datetime(end_time, "end_time")
    if end_dt <= start_dt:
        raise ValueError("end_time must be after start_time.")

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
        total_video_seconds = sum(max(float(by_id[video_id].get("duration_seconds") or 0), 0) for video_id in ordered_ids)
        total_range_seconds = (end_dt - start_dt).total_seconds()
        duration_error = queue_duration_error(total_video_seconds, total_range_seconds)
        if duration_error:
            raise ValueError(duration_error)

        overlap_error = queue_overlap_error(connection, start_dt, end_dt, ignored_video_ids=ordered_ids)
        if overlap_error:
            raise ValueError(overlap_error)

        fallback_seconds = total_range_seconds / len(ordered_ids)
        current_start = start_dt
        assignments = []

        for index, video_id in enumerate(ordered_ids):
            if index == len(ordered_ids) - 1:
                current_end = end_dt
            elif total_video_seconds > 0:
                ratio = max(float(by_id[video_id].get("duration_seconds") or 0), 0) / total_video_seconds
                current_end = current_start + timedelta(seconds=total_range_seconds * ratio)
            else:
                current_end = current_start + timedelta(seconds=fallback_seconds)

            connection.execute(
                """
                UPDATE videos
                SET start_time = ?,
                    end_time = ?,
                    status = 'pending',
                    error = NULL,
                    processed_frames = 0,
                    progress_percent = 0,
                    progress_message = ''
                WHERE id = ?
                """,
                (to_iso(current_start), to_iso(current_end), video_id),
            )
            assignments.append(
                {
                    "id": video_id,
                    "start_time": to_iso(current_start),
                    "end_time": to_iso(current_end),
                }
            )
            current_start = current_end

    return assignments


def process_queue(payload):
    settings = validate_analysis_settings(payload or {})
    assignments = assign_queue_times(
        payload.get("video_ids") or [],
        payload.get("start_time"),
        payload.get("end_time"),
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

    return {
        "video": row_to_dict(video),
        "samples": [row_to_dict(row) for row in samples],
        "frequency": [row_to_dict(row) for row in frequency],
        "artifact": row_to_dict(artifact),
    }


def range_results(start_time, end_time):
    start_dt = parse_datetime(start_time, "start")
    end_dt = parse_datetime(end_time, "end")
    if end_dt <= start_dt:
        raise ValueError("end must be after start.")

    start_iso = to_iso(start_dt)
    end_iso = to_iso(end_dt)

    with get_connection() as connection:
        samples = connection.execute(
            """
            SELECT ms.video_id,
                   v.name AS video_name,
                   v.path AS video_path,
                   v.start_time AS video_start_time,
                   v.analysis_sample_interval,
                   ms.timestamp_sec,
                   ms.absolute_time,
                   ms.score,
                   ms.motion_area,
                   ms.has_motion
            FROM motion_samples ms
            JOIN videos v ON v.id = ms.video_id
            WHERE ms.absolute_time IS NOT NULL
              AND ms.absolute_time >= ?
              AND ms.absolute_time <= ?
            ORDER BY ms.absolute_time
            """,
            (start_iso, end_iso),
        ).fetchall()

        videos = connection.execute(
            """
            SELECT id, path, name, start_time, end_time, duration_seconds, analysis_sample_interval
            FROM videos
            WHERE start_time IS NOT NULL
              AND end_time IS NOT NULL
              AND start_time <= ?
              AND end_time >= ?
            ORDER BY start_time
            """,
            (end_iso, start_iso),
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
        video_start = datetime.fromisoformat(row["start_time"])
        video_end = datetime.fromisoformat(row["end_time"])
        segment_start = max(start_dt, video_start)
        segment_end = min(end_dt, video_end)
        if segment_end <= segment_start:
            continue
        segments.append(
            {
                "path": row["path"],
                "start_offset": (segment_start - video_start).total_seconds(),
                "end_offset": (segment_end - video_start).total_seconds(),
            }
        )

    artifact = build_range_heatmap(segments) if segments else None

    return {
        "range": {
            "start_time": start_iso,
            "end_time": end_iso,
            "duration_seconds": round((end_dt - start_dt).total_seconds(), 3),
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
                    range_results(
                        query.get("start", [None])[0],
                        query.get("end", [None])[0],
                    ),
                )
            elif re.fullmatch(r"/videos/\d+/results", path):
                video_id = int(path.split("/")[2])
                json_response(self, 200, result_for_video(video_id))
            else:
                json_response(self, 404, {"error": "Not found"})
        except Exception as exc:
            json_response(self, 400, {"error": str(exc)})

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
                    add_location(location, payload.get("recursive", True)),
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
            json_response(self, 400, {"error": str(exc)})

    def do_DELETE(self):
        try:
            path = urlparse(self.path).path
            if re.fullmatch(r"/videos/\d+", path):
                delete_video(int(path.split("/")[2]))
                json_response(self, 200, {"deleted": True})
            else:
                json_response(self, 404, {"error": "Not found"})
        except Exception as exc:
            json_response(self, 400, {"error": str(exc)})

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
